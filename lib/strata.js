/**
 * Контроллер жизненного цикла Strata: машина состояний, телеметрия и команды.
 *
 * Управление — через CLI (`strata profile list`, `strata runtime
 * status/start/stop`), телеметрия — напрямую с HTTP API сервера (`/metrics`,
 * `/v1/status`), чтобы опрос не дёргал Python-процесс каждые несколько секунд.
 * CLI дёргается на активации, после каждой команды и после серии отказов
 * HTTP (внешняя остановка/смена профиля).
 *
 * Всё side-effect-значение (spawn, fetch, таймеры, часы) внедряется — тесты
 * гоняют контроллер целиком без Strata и без сети.
 */
import { spawnStrata, parseCliJson } from './cli.js'

const HTTP_TIMEOUT_MS = 2500
const READY_POLL_MS = 2000
const HTTP_FAILURES_BEFORE_RESYNC = 3
const MAX_PROFILE_PROBES = 6

/** Фазы кнопки: off | starting | running | stopping | error. */
export const PHASES = ['off', 'starting', 'running', 'stopping', 'error']

/**
 * Создать контроллер.
 * @param {object} io { config, cli, log, spawnImpl, fetchImpl, timers, now }
 * @returns объект контроллера
 */
export function createStrataController(io) {
  const config = io.config
  const log = io.log ?? (() => {})
  const doSpawn = io.spawnImpl ?? ((cli, args, opts) => spawnStrata(cli, args, opts))
  const doFetch = io.fetchImpl ?? ((url, init) => fetch(url, init))
  const now = io.now ?? (() => Date.now())
  const timers = io.timers ?? {}
  const setIntervalImpl = timers.setInterval ?? ((fn, ms) => setInterval(fn, ms))
  const clearIntervalImpl = timers.clearInterval ?? ((id) => clearInterval(id))
  const setTimeoutImpl = timers.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimeoutImpl = timers.clearTimeout ?? ((id) => clearTimeout(id))

  let state = freshState()
  let pollTimer = null
  let waitTimer = null
  let sleepResolve = null
  let commandInFlight = null
  let disposed = false
  let httpFailures = 0

  function freshState() {
    return {
      phase: 'off',
      error: null,
      profile: config.profile !== '' ? config.profile : null,
      profileSource: config.profile !== '' ? 'config' : 'none',
      profiles: [],
      api_url: config.statusUrl !== '' ? config.statusUrl : null,
      model: null,
      engine: null,
      uptime_s: null,
      tok_s: null,
      tok_s_mean: null,
      prefill_tok_s: null,
      queued: 0,
      in_flight: 0,
      gen_state: null,
      gpu: null,
      ram: null,
      cliPath: io.cli?.exe ?? null,
      cliSource: io.cli?.source ?? 'none',
      updatedAt: 0,
    }
  }

  /** Публичный снимок состояния для HTTP-роута и клиента. */
  function snapshot() {
    return {
      ...state,
      profiles: [...state.profiles],
      config: publicConfig(),
      pollMs: config.pollMs,
    }
  }

  /** Текущий конфиг в публичной форме (для формы настроек меню). */
  function publicConfig() {
    return {
      profile: config.profile,
      cliPath: config.cliPath,
      statusUrl: config.statusUrl,
      pollMs: config.pollMs,
      startTimeoutSeconds: config.startTimeoutSeconds,
      stopTimeoutSeconds: config.stopTimeoutSeconds,
      autoStart: config.autoStart,
    }
  }

  function setError(message) {
    state.error = message
    state.phase = 'error'
    log(`ошибка: ${message}`)
  }

  async function runCli(args, timeoutMs) {
    const result = await doSpawn({ exe: state.cliPath }, args, { timeoutMs })
    const data = parseCliJson(result.stdout)
    return { result, data }
  }

  /** Список сохранённых профилей Strata. */
  async function listProfiles() {
    const { data } = await runCli(['profile', 'list', '--json', '--quiet'], 20000)
    if (data === null || data.ok !== true || !Array.isArray(data.profiles)) return []
    return data.profiles.map((row) => (row !== null && typeof row === 'object' && typeof row.id === 'string' ? row.id : null)).filter((id) => id !== null)
  }

  /** `runtime status` одного профиля: { ok, running, api_url } или null. */
  async function profileRuntimeStatus(profile) {
    const { data } = await runCli(['runtime', 'status', '--profile', profile, '--json', '--quiet'], 20000)
    if (data === null || typeof data !== 'object') return null
    if (data.ok !== true) return { ok: false, running: false, api_url: null }
    const api = typeof data.api_url === 'string' && data.api_url !== '' ? data.api_url : null
    const running = data.state === 'ready' || data.readiness_state === 'generation_ready' || data.generation_ready === true
    return { ok: true, running, api_url: api, raw: data }
  }

  /** Выбрать профиль: из конфига, иначе запущенный, иначе первый. */
  async function selectProfile(ids) {
    if (config.profile !== '') {
      if (ids.includes(config.profile)) return { profile: config.profile, source: 'config' }
      log(`профиль из конфига "${config.profile}" отсутствует в списке — автоопределение`)
    }
    for (const id of ids.slice(0, MAX_PROFILE_PROBES)) {
      const status = await profileRuntimeStatus(id)
      if (status !== null && status.ok && status.running && status.api_url !== null) {
        return { profile: id, source: 'auto-running' }
      }
    }
    if (ids.length > 0) return { profile: ids[0], source: 'auto' }
    return { profile: null, source: 'none' }
  }

  /** Один HTTP-опрос телеметрии; true — сервер ответил. */
  async function probeHttp() {
    const base = state.api_url
    if (base === null || base === '') return false
    const root = base.replace(/\/+$/, '')
    const signal = AbortSignal?.timeout?.(HTTP_TIMEOUT_MS)
    const [metrics, status] = await Promise.all([
      doFetch(`${root}/metrics`, signal === undefined ? {} : { signal }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      doFetch(`${root}/v1/status`, signal === undefined ? {} : { signal }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ])
    if (metrics === null && status === null) return false
    httpFailures = 0
    state.updatedAt = now()
    const live = metrics !== null && typeof metrics === 'object' && typeof metrics.live === 'object' ? metrics.live : null
    if (live !== null) {
      state.gen_state = typeof live.state === 'string' ? live.state : null
      state.tok_s = numberOrNull(live.tok_s)
      state.tok_s_mean = numberOrNull(live.tok_s_mean)
      state.queued = numberOrNull(live.queued) ?? 0
    }
    if (status !== null && typeof status === 'object') {
      if (typeof status.model === 'string') state.model = status.model
      if (typeof status.engine === 'string') state.engine = status.engine
      state.uptime_s = numberOrNull(status.uptime_s)
      const timings = typeof status.last_timings === 'object' && status.last_timings !== null ? status.last_timings : null
      if (timings !== null) state.prefill_tok_s = numberOrNull(timings.predicted_per_second)
      const activity = typeof status.activity === 'object' && status.activity !== null ? status.activity : null
      if (activity !== null) state.in_flight = numberOrNull(activity.in_flight) ?? 0
      const machine = typeof status.machine === 'object' && status.machine !== null ? status.machine : null
      if (machine !== null) {
        const gpu = typeof machine.gpu === 'object' && machine.gpu !== null ? machine.gpu : null
        state.gpu = gpu === null ? null : {
          name: typeof gpu.name === 'string' ? gpu.name : null,
          util_pct: numberOrNull(gpu.util_pct),
          temp_c: numberOrNull(gpu.temp_c),
          used_mib: numberOrNull(gpu.used_mib),
          total_mib: numberOrNull(gpu.total_mib),
        }
        const ram = typeof machine.ram === 'object' && machine.ram !== null ? machine.ram : null
        state.ram = ram === null ? null : { used_gib: numberOrNull(ram.used_gib), total_gib: numberOrNull(ram.total_gib) }
      }
    }
    // Текущая скорость: живая генерация, иначе среднее окна, иначе последний запрос.
    if (state.tok_s === null && state.tok_s_mean !== null) state.tok_s = state.tok_s_mean
    return true
  }

  function numberOrNull(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }

  /** Синхронизация через CLI после серии отказов HTTP: сервер жив? профиль сменился? */
  async function resyncViaCli() {
    httpFailures = 0
    if (state.cliPath === null) return
    const ids = state.profiles.length > 0 ? state.profiles : await listProfiles().catch(() => [])
    if (ids.length === 0) {
      if (state.phase === 'running') state.phase = 'off'
      return
    }
    if (state.profile !== null && ids.includes(state.profile)) {
      const status = await profileRuntimeStatus(state.profile).catch(() => null)
      if (status !== null && status.ok && status.running && status.api_url !== null) {
        if (status.api_url !== state.api_url) state.api_url = status.api_url
        state.phase = 'running'
        state.error = null
        return
      }
    }
    for (const id of ids.slice(0, MAX_PROFILE_PROBES)) {
      const status = await profileRuntimeStatus(id).catch(() => null)
      if (status !== null && status.ok && status.running && status.api_url !== null) {
        state.profile = id
        state.profileSource = 'auto-running'
        state.api_url = status.api_url
        state.phase = 'running'
        state.error = null
        log(`обнаружен запущенный профиль ${id} (${status.api_url})`)
        return
      }
    }
    state.phase = 'off'
    state.api_url = config.statusUrl !== '' ? config.statusUrl : null
  }

  /** Ожидание условия с опросом раз в READY_POLL_MS; false при disposed/таймауте. */
  async function waitForPoll(predicate, timeoutMs) {
    const deadline = now() + timeoutMs
    for (;;) {
      if (disposed) return false
      if (await predicate()) return true
      if (now() >= deadline) return false
      await sleep(READY_POLL_MS)
    }
  }

  /** Пауза на виртуальном/реальном таймере; dispose разблокирует ожидающую. */
  function sleep(ms) {
    return new Promise((resolve) => {
      sleepResolve = resolve
      waitTimer = setTimeoutImpl(() => {
        sleepResolve = null
        waitTimer = null
        resolve()
      }, ms)
    })
  }

  /** Адрес сервера из `runtime status`, пока он ещё не известен (после start). */
  async function refreshApiUrlFromRuntime() {
    if (state.api_url !== null && state.api_url !== '') return
    const status = await profileRuntimeStatus(state.profile).catch(() => null)
    if (status !== null && status.ok && typeof status.api_url === 'string' && status.api_url !== '') {
      state.api_url = status.api_url
    }
  }

  async function healthOk() {
    const base = state.api_url
    if (base === null || base === '') return false
    const root = base.replace(/\/+$/, '')
    try {
      const signal = AbortSignal?.timeout?.(HTTP_TIMEOUT_MS)
      const response = await doFetch(`${root}/health`, signal === undefined ? {} : { signal })
      if (!response.ok) return false
      const data = await response.json()
      return data !== null && typeof data === 'object' && data.status === 'ok'
    } catch {
      return false
    }
  }

  async function healthGone() {
    return !(await healthOk())
  }

  /** Команды: start | stop | restart | refresh. Одна за раз. */
  async function command(action) {
    if (commandInFlight !== null) return { ok: false, error: 'command already in flight' }
    if (state.cliPath === null) return { ok: false, error: 'strata CLI not found — set cliPath in the plugin config' }
    if (action !== 'start' && action !== 'stop' && action !== 'restart' && action !== 'refresh') {
      return { ok: false, error: `unknown action: ${String(action)}` }
    }
    if (action === 'refresh') {
      await probeHttp()
      return { ok: true, action, phase: state.phase }
    }
    const task = (async () => {
      try {
        if (action === 'restart') {
          // Сначала дренаж и остановка, затем запуск: иначе «перезапуск»
          // при работающем сервере вернул бы уже остановленный инстанс.
          if (state.phase !== 'off') {
            state.phase = 'stopping'
            state.error = null
            const stopped = await runStop()
            if (!stopped.ok) return stopped
          }
          state.phase = 'starting'
          state.error = null
          const started = await runStart()
          if (!started.ok) return started
        } else if (action === 'start') {
          if (state.phase === 'running') return { ok: true, action, phase: 'running', note: 'already running' }
          state.phase = 'starting'
          state.error = null
          const started = await runStart()
          if (!started.ok) return started
        } else if (action === 'stop') {
          if (state.phase === 'off') return { ok: true, action, phase: 'off', note: 'already stopped' }
          state.phase = 'stopping'
          state.error = null
          const stopped = await runStop()
          if (!stopped.ok) return stopped
        }
        await probeHttp()
        return { ok: true, action, phase: state.phase }
      } finally {
        commandInFlight = null
      }
    })()
    commandInFlight = task
    return task
  }

  async function runStart() {
    if (state.profile === null) {
      const ids = await listProfiles().catch(() => [])
      state.profiles = ids
      if (ids.length === 0) {
        setError('no Strata profiles found (`strata profile list` empty)')
        return { ok: false, error: state.error }
      }
      state.profile = ids[0]
      state.profileSource = 'auto'
    }
    const { result, data } = await runCli(['runtime', 'start', '--profile', state.profile, '--json', '--quiet'], config.startTimeoutSeconds * 1000 + 30000)
    if (result.spawnError || result.timedOut || (result.code !== 0 && result.code !== null)) {
      setError(`runtime start failed (code ${String(result.code)}): ${tail(result.stderr) || tail(result.stdout) || 'no output'}`)
      return { ok: false, error: state.error }
    }
    if (data !== null && data.ok === false) {
      const message = data.error !== null && typeof data.error === 'object' ? data.error.message : JSON.stringify(data.error ?? data)
      setError(`runtime start refused: ${message}`)
      return { ok: false, error: state.error }
    }
    const ready = await waitForPoll(async () => {
      await refreshApiUrlFromRuntime()
      return healthOk()
    }, config.startTimeoutSeconds * 1000)
    if (!ready) {
      setError(`server did not become ready within ${config.startTimeoutSeconds}s`)
      return { ok: false, error: state.error }
    }
    state.phase = 'running'
    state.error = null
    log(`страта запущена: профиль ${state.profile}, ${state.api_url ?? 'url неизвестен'}`)
    return { ok: true }
  }

  async function runStop() {
    if (state.profile === null) return { ok: true }
    const { result, data } = await runCli(['runtime', 'stop', '--profile', state.profile, '--json', '--quiet'], config.stopTimeoutSeconds * 1000 + 30000)
    if (result.spawnError || result.timedOut) {
      setError(`runtime stop failed: ${tail(result.stderr) || 'no output'}`)
      return { ok: false, error: state.error }
    }
    if (data !== null && data.ok === false) {
      const message = data.error !== null && typeof data.error === 'object' ? data.error.message : JSON.stringify(data.error ?? data)
      // Instance не принадлежит runtime (запущен вручную) — честим как off, но скажем правду.
      log(`runtime stop не сработал (${message})`)
    }
    const gone = await waitForPoll(healthGone, config.stopTimeoutSeconds * 1000)
    state.phase = 'off'
    state.error = null
    if (!gone) log(`сервер не ответил на остановку за ${config.stopTimeoutSeconds}s — фаза off по решению CLI`)
    log(`страта остановлена: профиль ${state.profile}`)
    return { ok: true }
  }

  function tail(text) {
    const value = String(text ?? '').trim()
    if (value === '') return ''
    return value.length > 300 ? `…${value.slice(-300)}` : value
  }

  /** Активация: CLI, профили, фаза, автозапуск, опрос. */
  async function init() {
    if (io.cli?.exe !== undefined && io.cli?.exe !== null) state.cliPath = io.cli.exe
    if (io.cli?.source !== undefined) state.cliSource = io.cli.source
    if (state.cliPath === null) {
      state.phase = 'error'
      state.error = 'strata CLI not found (PATH / LOCALAPPDATA\\Strata) — set cliPath in the plugin config'
      log(state.error)
      return
    }
    const ids = await listProfiles().catch(() => [])
    state.profiles = ids
    const chosen = await selectProfile(ids)
    state.profile = chosen.profile
    state.profileSource = chosen.source
    if (chosen.profile !== null) {
      const status = config.statusUrl !== '' ? null : await profileRuntimeStatus(chosen.profile).catch(() => null)
      if (status !== null && status.ok && status.running && status.api_url !== null) state.api_url = status.api_url
    }
    const alive = await probeHttp()
    if (alive) {
      state.phase = 'running'
      state.error = null
    } else if (state.phase !== 'error') {
      state.phase = 'off'
    }
    pollTimer = setIntervalImpl(() => {
      if (disposed) return
      void (async () => {
        const known = state.api_url !== null && state.api_url !== ''
        const aliveNow = known ? await probeHttp() : false
        if (aliveNow) {
          // Сервер достижим, но фаза устарела (внешний старт, ошибка команды,
          // не закрывшаяся после восстановления) — поднимаем в running.
          if (state.phase === 'error' || state.phase === 'off') {
            state.phase = 'running'
            state.error = null
            httpFailures = 0
          }
          return
        }
        if (state.phase === 'error') {
          // Адрес неизвестен или сервер недоступен после ошибки: перепроверяем
          // через CLI — внешний старт меняет и адрес, и состояние.
          await resyncViaCli().catch(() => {})
          return
        }
        if (state.phase === 'running' || state.phase === 'off') {
          httpFailures += 1
          if (httpFailures >= HTTP_FAILURES_BEFORE_RESYNC && state.phase === 'running') {
            state.phase = 'off'
            await resyncViaCli().catch(() => {})
          }
        }
      })()
    }, config.pollMs)
    if (config.autoStart && state.phase === 'off') {
      void command('start').catch((error) => log(`autoStart: ${String(error?.message ?? error)}`))
    }
  }

  /** Выгрузка: снять таймеры и разблокировать ожидающую паузу. */
  function dispose() {
    disposed = true
    if (pollTimer !== null) { clearIntervalImpl(pollTimer); pollTimer = null }
    if (waitTimer !== null) { clearTimeoutImpl(waitTimer); waitTimer = null }
    if (sleepResolve !== null) {
      const resolve = sleepResolve
      sleepResolve = null
      resolve()
    }
  }

  return { snapshot, publicConfig, init, dispose, command, probeHttp, resyncViaCli }
}

