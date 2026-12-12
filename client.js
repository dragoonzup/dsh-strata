/**
 * dsh-strata — клиентская половина: кнопка-статус Strata в строке выбора
 * workspace/mode главной страницы (слот `conversation.hero.options`, правый
 * конец ряда после workspace-чипа и чипа пресета) и меню настроек.
 *
 * Правила, которые здесь держатся:
 *  - React из таблицы модулей браузера (`require('react')`), второго React нет;
 *  - регистрируемое принадлежит `ctx.effect`, очистка на выгрузку;
 *  - никаких DOM-вставок вне слотов; стили — элемент внутри дерева компонентов;
 *  - цвета из токенов темы `--dsw-alias-*` (наследуются, включая тёмную тему);
 *  - текст интерфейса через клиентскую локаль, со словарём-страховкой;
 *  - состояние читается одним GET /strata-state/state через общий кэш;
 *    команды и правки конфига — POST-роуты плагина (base ищется перебором,
 *    как у dsh-stepflow: GUI может стоять за прокси с префиксом).
 */
/* global window */
window.__ModuleLoader__.load({
  id: '@local/dsh-strata',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const DICTIONARY = {
      en: {
        'pill.off': 'Off',
        'pill.starting': 'Starting…',
        'pill.stopping': 'Stopping…',
        'pill.running': 'running',
        'pill.error': 'Error',
        'pill.unknown': 'Strata',
        'tokUnit': 'tok/s',
        'menu.title': 'Strata',
        'menu.model': 'Model',
        'menu.profile': 'Profile',
        'menu.server': 'Server',
        'menu.speed': 'Speed',
        'menu.prefill': 'prefill',
        'menu.gpu': 'GPU',
        'menu.ram': 'RAM',
        'menu.uptime': 'up',
        'menu.start': 'Start',
        'menu.stop': 'Stop',
        'menu.restart': 'Restart',
        'menu.refresh': 'Refresh',
        'menu.open': 'Open Strata',
        'menu.settings': 'Settings',
        'menu.autoStart': 'Start with DSH',
        'menu.poll': 'Poll interval',
        'menu.cliPath': 'strata CLI path',
        'menu.statusUrl': 'Server URL override',
        'menu.save': 'Save',
        'menu.saved': 'saved',
        'menu.saveFailed': 'not saved',
        'menu.noProfiles': 'no saved Strata profiles',
        'menu.cliMissing': 'strata CLI not found — set the path below',
        'menu.errorPrefix': 'error',
        'menu.notRunning': 'not running',
        'aria.pill': 'Strata server',
        'aria.menu': 'Strata settings menu',
        'aria.gear': 'Strata settings',
      },
      ru: {
        'pill.off': 'Отключено',
        'pill.starting': 'Запуск…',
        'pill.stopping': 'Остановка…',
        'pill.running': 'включена',
        'pill.error': 'Ошибка',
        'pill.unknown': 'Strata',
        'tokUnit': 'ток/с',
        'menu.title': 'Strata',
        'menu.model': 'Модель',
        'menu.profile': 'Профиль',
        'menu.server': 'Сервер',
        'menu.speed': 'Скорость',
        'menu.prefill': 'prefill',
        'menu.gpu': 'GPU',
        'menu.ram': 'RAM',
        'menu.uptime': 'аптайм',
        'menu.start': 'Запустить',
        'menu.stop': 'Остановить',
        'menu.restart': 'Перезапуск',
        'menu.refresh': 'Обновить',
        'menu.open': 'Открыть Strata',
        'menu.settings': 'Настройки',
        'menu.autoStart': 'Запускать вместе с DSH',
        'menu.poll': 'Интервал опроса',
        'menu.cliPath': 'Путь к strata CLI',
        'menu.statusUrl': 'URL сервера (переопределение)',
        'menu.save': 'Сохранить',
        'menu.saved': 'сохранено',
        'menu.saveFailed': 'не сохранено',
        'menu.noProfiles': 'нет сохранённых профилей Strata',
        'menu.cliMissing': 'strata CLI не найден — укажите путь ниже',
        'menu.errorPrefix': 'ошибка',
        'menu.notRunning': 'не запущен',
        'aria.pill': 'Сервер Strata',
        'aria.menu': 'Меню настроек Strata',
        'aria.gear': 'Настройки Strata',
      },
    }

    const STYLES = `
.dsh-strata-seat { position: relative; display: inline-flex; align-items: center; gap: 2px; }
.dsh-strata-pill { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border: none; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary, inherit); font-size: 13px; line-height: 1; cursor: pointer; font-family: inherit; }
.dsh-strata-pill:hover { background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.1)); }
.dsh-strata-pill:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, currentColor); outline-offset: 1px; }
.dsh-strata-pill[disabled] { cursor: default; opacity: 0.75; }
.dsh-strata-pill[disabled]:hover { background: transparent; }
.dsh-strata-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-idle-primary, #8a8f98); }
.dsh-strata-dot--warn { background: var(--dsw-alias-state-warn-primary, #d29922); }
.dsh-strata-dot--ok { background: var(--dsw-alias-state-success-primary, #3fb950); }
.dsh-strata-dot--bad { background: var(--dsw-alias-state-error-primary, #f85149); }
.dsh-strata-dot--pulse { animation: dsh-strata-pulse 1.2s ease-in-out infinite; }
@keyframes dsh-strata-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.dsh-strata-gear { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 0; border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary, inherit); cursor: pointer; }
.dsh-strata-gear:hover { background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.1)); color: var(--dsw-alias-label-primary, inherit); }
.dsh-strata-gear:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, currentColor); outline-offset: 1px; }
.dsh-strata-menu { position: absolute; top: calc(100% + 6px); right: 0; z-index: 60; width: 300px; max-height: min(60vh, 480px); overflow-y: auto; display: flex; flex-direction: column; gap: 8px; padding: 10px; border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.25)); border-radius: 10px; background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #ffffff)); color: var(--dsw-alias-label-primary, inherit); font-size: 12px; text-align: left; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18); }
.dsh-strata-menu__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-weight: 600; font-size: 13px; }
.dsh-strata-menu__phase { display: inline-flex; align-items: center; gap: 6px; font-weight: 400; font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-strata-menu__rows { display: flex; flex-direction: column; gap: 3px; }
.dsh-strata-row { display: grid; grid-template-columns: 74px 1fr; gap: 8px; align-items: baseline; }
.dsh-strata-row__k { color: var(--dsw-alias-label-secondary, inherit); }
.dsh-strata-row__v { min-width: 0; overflow-wrap: anywhere; }
.dsh-strata-sep { border: none; border-top: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.25)); margin: 2px 0; }
.dsh-strata-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.dsh-strata-btn { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.3)); border-radius: 7px; background: transparent; color: var(--dsw-alias-label-primary, inherit); font-size: 12px; font-family: inherit; cursor: pointer; }
.dsh-strata-btn:hover { background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.1)); }
.dsh-strata-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, currentColor); outline-offset: 1px; }
.dsh-strata-btn[disabled] { opacity: 0.5; cursor: default; }
.dsh-strata-btn--primary { border-color: var(--dsw-alias-brand-primary, currentColor); }
.dsh-strata-field { display: flex; flex-direction: column; gap: 3px; }
.dsh-strata-field__label { color: var(--dsw-alias-label-secondary, inherit); }
.dsh-strata-input, .dsh-strata-select { height: 26px; min-width: 0; width: 100%; padding: 0 6px; border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.3)); border-radius: 7px; background: transparent; color: var(--dsw-alias-label-primary, inherit); font-size: 12px; font-family: inherit; }
.dsh-strata-input:focus-visible, .dsh-strata-select:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, currentColor); outline-offset: 1px; }
.dsh-strata-inline { display: flex; gap: 6px; align-items: center; }
.dsh-strata-switch { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; background: none; border: none; padding: 0; color: var(--dsw-alias-label-primary, inherit); font: inherit; }
.dsh-strata-switch__track { width: 30px; height: 17px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.3)); position: relative; flex: none; transition: background 0.15s; }
.dsh-strata-switch__track[aria-checked="true"] { background: var(--dsw-alias-state-success-primary, #3fb950); }
.dsh-strata-switch__thumb { position: absolute; top: 2px; left: 2px; width: 13px; height: 13px; border-radius: 50%; background: #ffffff; transition: left 0.15s; }
.dsh-strata-switch__track[aria-checked="true"] .dsh-strata-switch__thumb { left: 15px; }
.dsh-strata-note { font-size: 11px; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-strata-note--bad { color: var(--dsw-alias-state-error-primary, #f85149); }
`

    /** Форматирование токенов в секунду: >=10 — целые, иначе один знак. */
    const fmtRate = (value) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null
      return value >= 10 ? String(Math.round(value)) : value.toFixed(1)
    }

    /** Человеческий аптайм в секундах. */
    const fmtUptime = (seconds) => {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null
      const s = Math.floor(seconds)
      const d = Math.floor(s / 86400)
      const hours = Math.floor((s % 86400) / 3600)
      const m = Math.floor((s % 3600) / 60)
      if (d > 0) return `${d}d ${hours}h`
      if (hours > 0) return `${hours}h ${m}m`
      if (m > 0) return `${m}m`
      return `${s}s`
    }

    const fmtGiB = (value) => (typeof value === 'number' && Number.isFinite(value) ? value.toFixed(1) : null)

    /**
     * Хранилище состояния: один опрос GET-роута на всех подписчиков, команды —
     * POST-роуты плагина. База запроса находится перебором (префикс-прокси).
     * @param {object} [io] { fetchImpl, pollMs, document }
     */
    function createStore(io = {}) {
      const doFetch = io.fetchImpl ?? ((url, init) => fetch(url, init))
      const pollMs = Number.isFinite(io.pollMs) && io.pollMs > 0 ? io.pollMs : 2500
      const doc = io.document ?? (typeof document !== 'undefined' ? document : null)
      const pageBase = doc !== null && typeof doc.baseURI === 'string' && doc.baseURI !== '' ? doc.baseURI : '/'
      let winningBase = null
      let snapshot = { state: null, error: null, loaded: false }
      const listeners = new Set()
      let timer = null
      let disposed = false

      const notify = () => {
        for (const fn of [...listeners]) {
          try { fn() } catch { /* подписчик не роняет остальных */ }
        }
      }

      const candidates = (rel) => {
        const list = []
        if (winningBase !== null) list.push(new URL(rel, winningBase).href)
        list.push(new URL(rel, pageBase).href)
        list.push(new URL(`/${rel}`, pageBase).href)
        return [...new Set(list)]
      }

      async function request(rel, init) {
        let lastError = null
        for (const url of candidates(rel)) {
          try {
            const response = await doFetch(url, init)
            if (response.ok !== true) {
              lastError = new Error(`HTTP ${response.status}`)
              continue
            }
            winningBase = url.slice(0, url.length - rel.length)
            return response
          } catch (error) {
            lastError = error
          }
        }
        throw lastError ?? new Error('strata: route unavailable')
      }

      async function refresh() {
        if (disposed) return
        try {
          const response = await request('strata-state/state', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          const payload = await response.json()
          if (disposed) return
          const state = payload !== null && typeof payload === 'object' && payload.state !== null && typeof payload.state === 'object' ? payload.state : null
          snapshot = { state, error: null, loaded: true }
        } catch (error) {
          if (disposed) return
          snapshot = { ...snapshot, error: String(error?.message ?? error) }
        }
        notify()
      }

      async function post(rel, body) {
        const response = await request(rel, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        })
        let parsed = null
        try { parsed = await response.json() } catch { /* тело не JSON */ }
        await refresh()
        if (parsed !== null && typeof parsed === 'object' && parsed.ok === false) {
          return { ok: false, error: typeof parsed.error === 'string' ? parsed.error : 'request failed' }
        }
        return { ok: true }
      }

      const command = (action) => post('strata-state/command', { action })
      const saveConfig = (field, value) => post('strata-state/config', { field, value })

      const subscribe = (listener) => {
        listeners.add(listener)
        if (timer === null && !disposed) {
          timer = setInterval(() => {
            if (doc !== null && doc.hidden === true) return
            void refresh()
          }, pollMs)
        }
        return () => {
          listeners.delete(listener)
          if (listeners.size > 0) return
          if (timer !== null) { clearInterval(timer); timer = null }
        }
      }

      const getSnapshot = () => snapshot

      const dispose = () => {
        disposed = true
        if (timer !== null) { clearInterval(timer); timer = null }
        listeners.clear()
      }

      void refresh()
      return { subscribe, getSnapshot, refresh, command, saveConfig, dispose }
    }

    const Dot = ({ tone, pulse }) => h('span', {
      className: `dsh-strata-dot${tone === null ? '' : ` dsh-strata-dot--${tone}`}${pulse ? ' dsh-strata-dot--pulse' : ''}`,
      'aria-hidden': true,
    })

    const GearIcon = () => h('svg', {
      viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true, fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    }, h('path', { d: 'M4 6l4 4 4-4' }))

    /**
     * Кнопка-статус и меню настроек в слоте `conversation.hero.options`.
     * @param {object} props { store, t }
     */
    function StrataSeat({ store, t }) {
      const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot)
      const [menuOpen, setMenuOpen] = React.useState(false)
      const [note, setNote] = React.useState(null)
      const seatRef = React.useRef(null)
      const gearRef = React.useRef(null)
      const cliRef = React.useRef(null)
      const urlRef = React.useRef(null)

      const state = snapshot?.state ?? null
      const phase = state?.phase ?? 'off'
      const busy = phase === 'starting' || phase === 'stopping'
      const tone = phase === 'running' ? 'ok' : phase === 'error' ? 'bad' : busy ? 'warn' : null
      const rate = fmtRate(state?.tok_s)
      const pillLabel = phase === 'running'
        ? (rate !== null ? `${rate} ${t('tokUnit')}` : t('pill.running'))
        : phase === 'starting' ? t('pill.starting')
          : phase === 'stopping' ? t('pill.stopping')
            : phase === 'error' ? t('pill.error')
              : snapshot?.loaded === false ? t('pill.unknown') : t('pill.off')

      React.useEffect(() => {
        if (!menuOpen) return undefined
        const onPointer = (event) => {
          const node = seatRef.current
          if (node !== null && !node.contains(event.target)) setMenuOpen(false)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') setMenuOpen(false)
        }
        document.addEventListener('mousedown', onPointer)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onPointer)
          document.removeEventListener('keydown', onKey)
        }
      }, [menuOpen])

      const run = async (action) => {
        setNote(null)
        const result = await store.command(action)
        if (result.ok === false) setNote({ bad: true, text: result.error })
      }

      const saveField = async (field, ref) => {
        const value = ref !== null && ref.current !== null ? ref.current.value : undefined
        setNote(null)
        const result = await store.saveConfig(field, value)
        setNote(result.ok === false ? { bad: true, text: `${t('menu.saveFailed')}: ${result.error}` } : { bad: false, text: t('menu.saved') })
      }

      const onPillClick = () => {
        if (busy) return
        void run(phase === 'running' ? 'stop' : 'start')
      }

      const profiles = Array.isArray(state?.profiles) ? state.profiles : []
      const config = state?.config ?? {}
      const gpu = state?.gpu ?? null
      const ram = state?.ram ?? null

      const menu = menuOpen
        ? h('div', { className: 'dsh-strata-menu', role: 'menu', 'aria-label': t('aria.menu') },
            h('div', { className: 'dsh-strata-menu__head' },
              h('span', null, t('menu.title')),
              h('span', { className: 'dsh-strata-menu__phase' }, h(Dot, { tone, pulse: busy }), pillLabel)),
            state === null || state?.cliSource === 'none'
              ? h('div', { className: 'dsh-strata-note dsh-strata-note--bad' }, t('menu.cliMissing'))
              : null,
            h('div', { className: 'dsh-strata-menu__rows' },
              h('div', { className: 'dsh-strata-row' }, h('span', { className: 'dsh-strata-row__k' }, t('menu.model')), h('span', { className: 'dsh-strata-row__v' }, state?.model ?? t('menu.notRunning'))),
              h('div', { className: 'dsh-strata-row' }, h('span', { className: 'dsh-strata-row__k' }, t('menu.server')), h('span', { className: 'dsh-strata-row__v' }, state?.api_url ?? '—')),
              h('div', { className: 'dsh-strata-row' }, h('span', { className: 'dsh-strata-row__k' }, t('menu.speed')), h('span', { className: 'dsh-strata-row__v' },
                rate !== null ? `${rate} ${t('tokUnit')}` : '—',
                state?.prefill_tok_s !== null && state?.prefill_tok_s !== undefined ? ` · ${t('menu.prefill')} ${fmtRate(state.prefill_tok_s)}` : '')),
              gpu !== null
                ? h('div', { className: 'dsh-strata-row' }, h('span', { className: 'dsh-strata-row__k' }, t('menu.gpu')), h('span', { className: 'dsh-strata-row__v' },
                    [gpu.name, gpu.util_pct !== null ? `${gpu.util_pct}%` : null, gpu.temp_c !== null ? `${gpu.temp_c}°C` : null,
                      gpu.used_mib !== null && gpu.total_mib !== null ? `${(gpu.used_mib / 1024).toFixed(1)}/${(gpu.total_mib / 1024).toFixed(1)} GiB` : null].filter(Boolean).join(' · ')))
                : null,
              ram !== null
                ? h('div', { className: 'dsh-strata-row' }, h('span', { className: 'dsh-strata-row__k' }, t('menu.ram')), h('span', { className: 'dsh-strata-row__v' },
                    fmtGiB(ram.used_gib) !== null && fmtGiB(ram.total_gib) !== null ? `${fmtGiB(ram.used_gib)}/${fmtGiB(ram.total_gib)} GiB` : '—'))
                : null,
              h('div', { className: 'dsh-strata-row' }, h('span', { className: 'dsh-strata-row__k' }, t('menu.uptime')), h('span', { className: 'dsh-strata-row__v' }, fmtUptime(state?.uptime_s) ?? '—')),
              state?.error ? h('div', { className: 'dsh-strata-row' }, h('span', { className: 'dsh-strata-row__k' }, t('menu.errorPrefix')), h('span', { className: 'dsh-strata-row__v dsh-strata-note--bad' }, state.error)) : null),
            h('hr', { className: 'dsh-strata-sep' }),
            h('div', { className: 'dsh-strata-actions' },
              h('button', { type: 'button', className: 'dsh-strata-btn dsh-strata-btn--primary', disabled: busy, onClick: onPillClick }, phase === 'running' ? t('menu.stop') : t('menu.start')),
              h('button', { type: 'button', className: 'dsh-strata-btn', disabled: busy, onClick: () => void run('restart') }, t('menu.restart')),
              h('button', { type: 'button', className: 'dsh-strata-btn', onClick: () => void run('refresh') }, t('menu.refresh')),
              state?.api_url
                ? h('button', { type: 'button', className: 'dsh-strata-btn', onClick: () => { window.open(state.api_url, '_blank', 'noopener') } }, t('menu.open'))
                : null),
            h('hr', { className: 'dsh-strata-sep' }),
            h('div', { className: 'dsh-strata-field' },
              h('span', { className: 'dsh-strata-field__label' }, t('menu.profile')),
              profiles.length > 0
                ? h('select', {
                    className: 'dsh-strata-select',
                    value: state?.profile ?? '',
                    onChange: (event) => void store.saveConfig('profile', event.target.value),
                  }, profiles.map((id) => h('option', { key: id, value: id }, id)))
                : h('span', { className: 'dsh-strata-note' }, t('menu.noProfiles'))),
            h('button', {
              type: 'button',
              className: 'dsh-strata-switch',
              role: 'switch',
              'aria-checked': config.autoStart === true,
              onClick: () => void store.saveConfig('autoStart', config.autoStart !== true),
            },
            h('span', { className: 'dsh-strata-switch__track', 'aria-checked': config.autoStart === true }, h('span', { className: 'dsh-strata-switch__thumb' })),
            h('span', null, t('menu.autoStart'))),
            h('div', { className: 'dsh-strata-field' },
              h('span', { className: 'dsh-strata-field__label' }, t('menu.poll')),
              h('select', {
                className: 'dsh-strata-select',
                value: String(config.pollMs ?? 3000),
                onChange: (event) => void store.saveConfig('pollMs', Number(event.target.value)),
              }, [2000, 3000, 5000, 10000].map((ms) => h('option', { key: ms, value: String(ms) }, `${ms / 1000}s`)))),
            h('div', { className: 'dsh-strata-field' },
              h('span', { className: 'dsh-strata-field__label' }, t('menu.cliPath')),
              h('div', { className: 'dsh-strata-inline' },
                h('input', { className: 'dsh-strata-input', ref: cliRef, defaultValue: config.cliPath ?? '', placeholder: state?.cliPath ?? 'strata', spellCheck: false }),
                h('button', { type: 'button', className: 'dsh-strata-btn', onClick: () => void saveField('cliPath', cliRef) }, t('menu.save')))),
            h('div', { className: 'dsh-strata-field' },
              h('span', { className: 'dsh-strata-field__label' }, t('menu.statusUrl')),
              h('div', { className: 'dsh-strata-inline' },
                h('input', { className: 'dsh-strata-input', ref: urlRef, defaultValue: config.statusUrl ?? '', placeholder: state?.api_url ?? 'http://127.0.0.1:8080', spellCheck: false }),
                h('button', { type: 'button', className: 'dsh-strata-btn', onClick: () => void saveField('statusUrl', urlRef) }, t('menu.save')))),
            note !== null
              ? h('div', { className: note.bad ? 'dsh-strata-note dsh-strata-note--bad' : 'dsh-strata-note' }, note.text)
              : null)
        : null

      const titleParts = [
        t('menu.title'),
        state?.model ?? null,
        state?.profile ?? null,
        rate !== null ? `${rate} ${t('tokUnit')}` : null,
        state?.error ?? null,
        snapshot?.error ?? null,
      ].filter(Boolean)

      return h('div', { className: 'dsh-strata-seat', ref: seatRef },
        h('style', null, STYLES),
        h('button', {
          type: 'button',
          className: 'dsh-strata-pill',
          disabled: busy,
          'aria-busy': busy,
          'aria-label': `${t('aria.pill')}: ${pillLabel}`,
          title: titleParts.join(' · '),
          onClick: onPillClick,
        }, h(Dot, { tone, pulse: busy }), h('span', null, pillLabel)),
        h('button', {
          type: 'button',
          className: 'dsh-strata-gear',
          ref: gearRef,
          'aria-haspopup': 'menu',
          'aria-expanded': menuOpen,
          'aria-label': t('aria.gear'),
          title: t('aria.gear'),
          onClick: () => setMenuOpen((open) => !open),
        }, h(GearIcon)),
        menu)
    }

    const api = {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale
        const lang = (() => {
          const code = String(locale?.code ?? locale?.locale ?? (typeof navigator === 'object' ? navigator.language : 'en') ?? 'en').toLowerCase()
          return code.startsWith('ru') ? 'ru' : 'en'
        })()
        const t = (key) => {
          for (const fn of [locale?.tr, locale?.t, locale?.translate, locale?.get, typeof locale === 'function' ? locale : null]) {
            if (typeof fn !== 'function') continue
            try {
              const value = fn.call(locale, key)
              if (typeof value === 'string' && value !== '' && value !== key) return value
            } catch { /* сервис не ответил — берём словарь */ }
          }
          return DICTIONARY[lang][key] ?? DICTIONARY.en[key] ?? key
        }

        const store = createStore()
        ctx.effect(() => () => store.dispose(), 'strata client: state store')

        // Слот `conversation.hero.options` — добавляемый (list) слот правого
        // конца ряда workspace/mode главной страницы (dsh-client-ui-conversation,
        // ConversationContent.tsx: heroWorkspaceRow). Регистрация через
        // ctx.slots.inject — так делают официальные клиент-плагины.
        ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
          name: 'conversation.hero.options',
          id: '@local/dsh-strata',
          order: 10,
        }, (props) => h(StrataSeat, { store, t })))
      },
    }
    // Внутренности — для юнит-теста клиентской половины (stores/компонент/
    // форматтеры) без браузера; рантайм DSH читает только inject/apply.
    api.internals = { createStore, StrataSeat, fmtRate, fmtUptime, fmtGiB, DICTIONARY, STYLES }
    return api
  },
})