import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStrataController } from '../lib/strata.js'
import { resolveConfig } from '../lib/config.js'

/** Виртуальные часы: таймеры срабатывают по advance(), не по реальному времени. */
function createFakeClock() {
  let t = 0
  let seq = 0
  const timers = new Map()
  return {
    now: () => t,
    timers: {
      setTimeout(fn, ms) { seq += 1; timers.set(seq, { fn, at: t + (Number(ms) || 0) }); return seq },
      clearTimeout(id) { timers.delete(id) },
      setInterval(fn, ms) { seq += 1; timers.set(seq, { fn, at: t + (Number(ms) || 0), every: Math.max(1, Number(ms) || 0) }); return seq },
      clearInterval(id) { timers.delete(id) },
    },
    async advance(ms) {
      const end = t + ms
      for (;;) {
        let next = null
        for (const [id, rec] of timers) {
          if (rec.at > end) continue
          if (next === null || rec.at < next.rec.at) next = { id, rec }
        }
        if (next === null) break
        t = next.rec.at
        if (next.rec.every !== undefined) next.rec.at = t + next.rec.every
        else timers.delete(next.id)
        await next.rec.fn()
        // continuations after each timer fire are microtask chains (await sleep →
        // predicate → next sleep); drain them so the next timer is already queued.
        await new Promise((resolve) => setImmediate(resolve))
      }
      t = end
    },
    pending: () => timers.size,
  }
}

/** Псевдо-spawn: сценарий по аргументам CLI. */
function makeSpawn(script) {
  const calls = []
  const fn = (cli, args) => {
    calls.push({ cli, args: [...args] })
    return Promise.resolve(script(args, calls.length))
  }
  return { fn, calls }
}

/** Псевдо-fetch: маршруты по pathname; отсутствующий маршрут — отказ сети. */
function makeFetch(routes) {
  const calls = []
  const fn = async (url) => {
    calls.push(String(url))
    const path = new URL(String(url)).pathname
    const handler = Object.hasOwn(routes, path) ? routes[path] : undefined
    if (handler === undefined) throw new Error('ENOTFOUND')
    if (typeof handler === 'function') return handler(String(url))
    return { ok: true, status: 200, json: async () => handler }
  }
  return { fn, calls }
}

const okResponse = (value) => ({ ok: true, status: 200, json: async () => value })
const CLI_OK = (stdout) => ({ code: 0, stdout, stderr: '', timedOut: false, spawnError: false })
const profilesStdout = (ids) => JSON.stringify({ schema_version: 1, ok: true, profiles: ids.map((id) => ({ id, revision: 'r', source_config: 'x.json' })) })

const METRICS = { live: { state: 'generating', tok_s: 42.5, tok_s_mean: 40, queued: 1 } }
const STATUS = {
  model: 'qwen4-35b', engine: '0.1.77', uptime_s: 3600,
  last_timings: { predicted_per_second: 80.2 }, activity: { in_flight: 1 },
  machine: { gpu: { name: 'RTX 4070', util_pct: 50, temp_c: 60, used_mib: 1024, total_mib: 2048 }, ram: { used_gib: 1.5, total_gib: 64 } },
}
const HEALTH_OK = { status: 'ok' }

function setup({ config = {}, spawnScript, fetchRoutes } = {}) {
  const clock = createFakeClock()
  const spawn = makeSpawn(spawnScript ?? (() => CLI_OK('{}')))
  const fetcher = makeFetch(fetchRoutes ?? {})
  const controller = createStrataController({
    config: resolveConfig(config).config,
    cli: { exe: 'C:\\strata.cmd', source: 'LOCALAPPDATA' },
    log: () => {},
    spawnImpl: spawn.fn,
    fetchImpl: fetcher.fn,
    timers: clock.timers,
    now: clock.now,
  })
  return { controller, clock, spawn, fetcher }
}

test('init: CLI не найден → фаза error, CLI не дёргается', async () => {
  const clock = createFakeClock()
  const spawn = makeSpawn(() => CLI_OK('{}'))
  const controller = createStrataController({
    config: resolveConfig({}).config,
    cli: { exe: null, source: 'none' },
    log: () => {},
    spawnImpl: spawn.fn,
    fetchImpl: makeFetch({}).fn,
    timers: clock.timers,
    now: clock.now,
  })
  await controller.init()
  const snap = controller.snapshot()
  assert.equal(snap.phase, 'error')
  assert.match(snap.error, /CLI not found/)
  assert.equal(spawn.calls.length, 0)
  controller.dispose()
})

test('init: автовыбор запущенного профиля, телеметрия заполняется', async () => {
  const { controller, spawn, clock } = setup({
    spawnScript: (args) => {
      if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1', 'p2']))
      if (args[1] === 'status' && args[2] === '--profile' && args[3] === 'p1') return CLI_OK(JSON.stringify({ ok: true, state: 'ready', api_url: 'http://s1:8080' }))
      return CLI_OK(JSON.stringify({ ok: false, error: { message: 'stopped' } }))
    },
    fetchRoutes: { '/metrics': METRICS, '/v1/status': STATUS },
  })
  await controller.init()
  const snap = controller.snapshot()
  assert.equal(snap.phase, 'running')
  assert.equal(snap.profile, 'p1')
  assert.equal(snap.profileSource, 'auto-running')
  assert.equal(snap.api_url, 'http://s1:8080')
  assert.equal(snap.tok_s, 42.5)
  assert.equal(snap.prefill_tok_s, 80.2)
  assert.equal(snap.model, 'qwen4-35b')
  assert.equal(snap.gpu.name, 'RTX 4070')
  assert.equal(snap.ram.total_gib, 64)
  assert.equal(snap.in_flight, 1)
  assert.deepEqual(snap.profiles, ['p1', 'p2'])
  controller.dispose()
  assert.equal(clock.pending(), 0)
})

test('init: профиль из конфига приоритетнее авто', async () => {
  const { controller } = setup({
    config: { profile: 'p2' },
    spawnScript: (args) => {
      if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1', 'p2']))
      if (args[3] === 'p2') return CLI_OK(JSON.stringify({ ok: true, state: 'ready', api_url: 'http://s2:8085' }))
      return CLI_OK(JSON.stringify({ ok: true, state: 'ready', api_url: 'http://s1:8080' }))
    },
    fetchRoutes: { '/metrics': METRICS, '/v1/status': STATUS },
  })
  await controller.init()
  const snap = controller.snapshot()
  assert.equal(snap.profile, 'p2')
  assert.equal(snap.profileSource, 'config')
  assert.equal(snap.api_url, 'http://s2:8085')
  controller.dispose()
})

test('init: никто не запущен → off, первым берётся первый профиль', async () => {
  const { controller } = setup({
    spawnScript: (args) => {
      if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1', 'p2']))
      if (args[2] === 'p1') return CLI_OK(JSON.stringify({ ok: true, state: 'stopped' }))
      return CLI_OK(JSON.stringify({ ok: false, error: { message: 'not owned' } }))
    },
    fetchRoutes: {},
  })
  await controller.init()
  const snap = controller.snapshot()
  assert.equal(snap.phase, 'off')
  assert.equal(snap.profile, 'p1')
  assert.equal(snap.profileSource, 'auto')
  controller.dispose()
})

test('command start: CLI ок + health готов → running', async () => {
  // Состояние сервера общее для spawn и fetch: до start все запросы отказывают.
  let started = false
  const { controller, spawn } = setup({
    spawnScript: (args) => {
      if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1']))
      if (args[1] === 'status') return CLI_OK(JSON.stringify(started
        ? { ok: true, state: 'ready', api_url: 'http://s1:8080' }
        : { ok: true, state: 'stopped' }))
      if (args[1] === 'start') { started = true; return CLI_OK(JSON.stringify({ ok: true })) }
      return CLI_OK('{}')
    },
    fetchRoutes: {
      '/health': () => {
        if (!started) throw new Error('ECONNREFUSED')
        return okResponse(HEALTH_OK)
      },
      '/metrics': () => {
        if (!started) throw new Error('ECONNREFUSED')
        return okResponse(METRICS)
      },
      '/v1/status': () => {
        if (!started) throw new Error('ECONNREFUSED')
        return okResponse(STATUS)
      },
    },
  })
  await controller.init()
  assert.equal(controller.snapshot().phase, 'off')
  const result = await controller.command('start')
  assert.equal(result.ok, true)
  assert.equal(result.phase, 'running')
  assert.equal(controller.snapshot().phase, 'running')
  const startCall = spawn.calls.find((c) => c.args[1] === 'start')
  assert.ok(startCall !== undefined)
  assert.deepEqual(startCall.args.slice(0, 4), ['runtime', 'start', '--profile', 'p1'])
  controller.dispose()
})

test('command start: сервер не готов → error после таймаута', async () => {
  const { controller, clock } = setup({
    config: { startTimeoutSeconds: 10 },
    spawnScript: (args) => {
      if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1']))
      if (args[1] === 'status') return CLI_OK(JSON.stringify({ ok: true, state: 'stopped' }))
      if (args[1] === 'start') return CLI_OK(JSON.stringify({ ok: true }))
      return CLI_OK('{}')
    },
    fetchRoutes: { '/health': () => { throw new Error('ECONNREFUSED') } },
  })
  await controller.init()
  const pending = controller.command('start')
  // Даём контроллеру дойти до первого опроса готовности (иначе дедлайн
  // посчитается от момента первого срабатывания таймера, а не от команды).
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(controller.snapshot().phase, 'starting')
  // Ровно до таймаута готовности: опрос после ошибки (resync в off) сюда не попадает.
  await clock.advance(11000)
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(controller.snapshot().error, /did not become ready/)
  assert.equal(controller.snapshot().phase, 'error')
  controller.dispose()
})

test('command start: CLI отказал → error с текстом CLI', async () => {
  const { controller } = setup({
    spawnScript: (args) => {
      if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1']))
      if (args[1] === 'status') return CLI_OK(JSON.stringify({ ok: true, state: 'stopped' }))
      if (args[1] === 'start') return CLI_OK(JSON.stringify({ ok: false, error: { code: 3, message: 'profile missing files' } }))
      return CLI_OK('{}')
    },
    fetchRoutes: {},
  })
  await controller.init()
  const result = await controller.command('start')
  assert.equal(result.ok, false)
  assert.match(controller.snapshot().error, /profile missing files/)
  controller.dispose()
})

test('command stop с пропавшим health → off', async () => {
  let healthAlive = true
  const fetcher = makeFetch({
    '/health': () => {
      if (!healthAlive) throw new Error('ECONNREFUSED')
      return okResponse(HEALTH_OK)
    },
    '/metrics': () => {
      if (!healthAlive) throw new Error('ECONNREFUSED')
      return okResponse(METRICS)
    },
    '/v1/status': () => {
      if (!healthAlive) throw new Error('ECONNREFUSED')
      return okResponse(STATUS)
    },
  })
  const clock = createFakeClock()
  const spawn = makeSpawn((args) => {
    if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1']))
    if (args[1] === 'status') return CLI_OK(JSON.stringify({ ok: true, state: 'ready', api_url: 'http://s1:8080' }))
    if (args[1] === 'stop') return CLI_OK(JSON.stringify({ ok: true }))
    return CLI_OK('{}')
  })
  const controller = createStrataController({
    config: resolveConfig({ stopTimeoutSeconds: 30 }).config,
    cli: { exe: 'C:\\strata.cmd', source: 'LOCALAPPDATA' },
    log: () => {},
    spawnImpl: spawn.fn,
    fetchImpl: fetcher.fn,
    timers: clock.timers,
    now: clock.now,
  })
  await controller.init()
  assert.equal(controller.snapshot().phase, 'running')
  healthAlive = false
  const pending = controller.command('stop')
  assert.equal(controller.snapshot().phase, 'stopping')
  await clock.advance(5000)
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(controller.snapshot().phase, 'off')
  controller.dispose()
})

test('command restart: сначала stop, затем start', async () => {
  const order = []
  let serverUp = true
  const fetcher = makeFetch({
    '/health': () => {
      if (!serverUp) throw new Error('ECONNREFUSED')
      return okResponse(HEALTH_OK)
    },
    '/metrics': () => {
      if (!serverUp) throw new Error('ECONNREFUSED')
      return okResponse(METRICS)
    },
    '/v1/status': () => {
      if (!serverUp) throw new Error('ECONNREFUSED')
      return okResponse(STATUS)
    },
  })
  const clock = createFakeClock()
  const spawn = makeSpawn((args) => {
    if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1']))
    if (args[1] === 'status') return CLI_OK(JSON.stringify(serverUp
      ? { ok: true, state: 'ready', api_url: 'http://s1:8080' }
      : { ok: true, state: 'stopped' }))
    if (args[1] === 'stop') { order.push('stop'); serverUp = false; return CLI_OK(JSON.stringify({ ok: true })) }
    if (args[1] === 'start') { order.push('start'); serverUp = true; return CLI_OK(JSON.stringify({ ok: true })) }
    return CLI_OK('{}')
  })
  const controller = createStrataController({
    config: resolveConfig({}).config,
    cli: { exe: 'C:\\strata.cmd', source: 'LOCALAPPDATA' },
    log: () => {},
    spawnImpl: spawn.fn,
    fetchImpl: fetcher.fn,
    timers: clock.timers,
    now: clock.now,
  })
  await controller.init()
  const result = await controller.command('restart')
  assert.equal(result.ok, true)
  assert.deepEqual(order, ['stop', 'start'])
  assert.equal(controller.snapshot().phase, 'running')
  controller.dispose()
})

test('опрос: три отказа HTTP подряд → off + resync через CLI', async () => {
  let serverUp = true
  const fetcher = makeFetch({
    '/health': () => {
      if (!serverUp) throw new Error('ECONNREFUSED')
      return okResponse(HEALTH_OK)
    },
    '/metrics': () => {
      if (!serverUp) throw new Error('ECONNREFUSED')
      return okResponse(METRICS)
    },
    '/v1/status': () => {
      if (!serverUp) throw new Error('ECONNREFUSED')
      return okResponse(STATUS)
    },
  })
  const clock = createFakeClock()
  const spawn = makeSpawn((args) => {
    if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1']))
    if (args[1] === 'status') return CLI_OK(JSON.stringify({ ok: true, state: serverUp ? 'ready' : 'stopped', api_url: 'http://s1:8080' }))
    return CLI_OK('{}')
  })
  const controller = createStrataController({
    config: resolveConfig({ pollMs: 1000 }).config,
    cli: { exe: 'C:\\strata.cmd', source: 'LOCALAPPDATA' },
    log: () => {},
    spawnImpl: spawn.fn,
    fetchImpl: fetcher.fn,
    timers: clock.timers,
    now: clock.now,
  })
  await controller.init()
  assert.equal(controller.snapshot().phase, 'running')
  serverUp = false
  await clock.advance(1000)
  assert.equal(controller.snapshot().phase, 'running')
  await clock.advance(1000)
  assert.equal(controller.snapshot().phase, 'running')
  await clock.advance(1000)
  assert.equal(controller.snapshot().phase, 'off')
  controller.dispose()
})

test('команда во время другой команды → отказ busy', async () => {
  const fetcher = makeFetch({
    '/health': () => { throw new Error('ECONNREFUSED') },
    '/metrics': () => { throw new Error('ECONNREFUSED') },
    '/v1/status': () => { throw new Error('ECONNREFUSED') },
  })
  const clock = createFakeClock()
  const spawn = makeSpawn((args) => {
    if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1']))
    if (args[1] === 'status') return CLI_OK(JSON.stringify({ ok: true, state: 'stopped' }))
    if (args[1] === 'start') return CLI_OK(JSON.stringify({ ok: true }))
    return CLI_OK('{}')
  })
  const controller = createStrataController({
    config: resolveConfig({ startTimeoutSeconds: 60 }).config,
    cli: { exe: 'C:\\strata.cmd', source: 'LOCALAPPDATA' },
    log: () => {},
    spawnImpl: spawn.fn,
    fetchImpl: fetcher.fn,
    timers: clock.timers,
    now: clock.now,
  })
  await controller.init()
  const first = controller.command('start')
  const second = await controller.command('start')
  assert.equal(second.ok, false)
  assert.match(second.error, /in flight/)
  await clock.advance(70000)
  await first
  controller.dispose()
})

test('опрос: сервер достижим при фазе error/off → running', async () => {
  let alive = false
  const fetcher = makeFetch({
    '/health': () => {
      if (!alive) throw new Error('ECONNREFUSED')
      return okResponse(HEALTH_OK)
    },
    '/metrics': () => {
      if (!alive) throw new Error('ECONNREFUSED')
      return okResponse(METRICS)
    },
    '/v1/status': () => {
      if (!alive) throw new Error('ECONNREFUSED')
      return okResponse(STATUS)
    },
  })
  const clock = createFakeClock()
  const spawn = makeSpawn((args) => {
    if (args[0] === 'profile') return CLI_OK(profilesStdout(['p1']))
    if (args[1] === 'status') return CLI_OK(JSON.stringify(alive
      ? { ok: true, state: 'ready', api_url: 'http://s1:8080' }
      : { ok: true, state: 'stopped' }))
    if (args[1] === 'start') return CLI_OK(JSON.stringify({ ok: false, error: { code: 1, message: 'boom' } }))
    return CLI_OK('{}')
  })
  const controller = createStrataController({
    config: resolveConfig({ pollMs: 1000 }).config,
    cli: { exe: 'C:\\strata.cmd', source: 'LOCALAPPDATA' },
    log: () => {},
    spawnImpl: spawn.fn,
    fetchImpl: fetcher.fn,
    timers: clock.timers,
    now: clock.now,
  })
  await controller.init()
  assert.equal(controller.snapshot().phase, 'off')
  // Команда падает в error (CLI отказал)...
  const result = await controller.command('start')
  assert.equal(result.ok, false)
  assert.equal(controller.snapshot().phase, 'error')
  // ...но сервер всё-таки поднялся внешним процессом: resync через CLI находит
  // его адрес и поднимает фазу в running.
  alive = true
  await clock.advance(1000)
  assert.equal(controller.snapshot().phase, 'running')
  assert.equal(controller.snapshot().api_url, 'http://s1:8080')
  controller.dispose()
})

test('неизвестное действие → отказ', async () => {
  const { controller } = setup()
  await controller.init()
  const result = await controller.command('explode')
  assert.equal(result.ok, false)
  assert.match(result.error, /unknown action/)
  controller.dispose()
})

