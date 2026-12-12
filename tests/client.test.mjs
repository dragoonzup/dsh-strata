import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * Клиентская половина грузится как в браузере: mock window.__ModuleLoader__,
 * mock document/navigator; React — минимальный stub с хук-рантаймом (useState/
 * useRef/useEffect/useSyncExternalStore/useCallback), достаточный для рендера
 * компонента и проверок дерева элементов.
 */
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function createMockDocument() {
  return {
    baseURI: 'http://localhost:3000/',
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  }
}

function loadClientFactory() {
  const loaded = []
  const mockWindow = {
    __ModuleLoader__: { load: (def) => loaded.push(def) },
    open() {},
  }
  const run = new Function('window', 'document', 'navigator', 'setInterval', 'clearInterval', 'fetch', source)
  run(mockWindow, createMockDocument(), { language: 'en-US' }, setInterval, clearInterval, async () => { throw new Error('no network in tests') })
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, '@local/dsh-strata')
  return loaded[0]
}

/** Минимальный React: элемент = {type, props, children}; хуки по слотам на рендер. */
function createReactStub() {
  let current = null
  const React = {
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== undefined && c !== null && c !== false && c !== true)
      // Функциональные компоненты вызываются здесь же: в дереве остаются
      // только host-элементы, как после настоящего React.
      if (typeof type === 'function') return type(props ?? {})
      return { type, props: props ?? {}, children: flat }
    },
    useState(initial) {
      const hooks = current.hooks
      const i = hooks.index++
      if (!(i in hooks.slots)) hooks.slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = hooks.slots[i]
      return [slot.value, (value) => {
        slot.value = typeof value === 'function' ? value(slot.value) : value
        hooks.dirty = true
      }]
    },
    useRef(initial) {
      const hooks = current.hooks
      const i = hooks.index++
      if (!(i in hooks.slots)) hooks.slots[i] = { current: initial }
      return hooks.slots[i]
    },
    useCallback(fn) { return fn },
    useEffect(fn, deps) {
      const hooks = current.hooks
      const i = hooks.index++
      const prev = hooks.slots[i]
      const changed = prev === undefined || deps === undefined
        || prev.deps === undefined || deps.length !== prev.deps.length || deps.some((d, k) => d !== prev.deps[k])
      if (!changed) return
      hooks.slots[i] = { deps }
      hooks.pendingEffects.push(() => {
        if (typeof prev?.cleanup === 'function') prev.cleanup()
        const cleanup = fn()
        hooks.slots[i].cleanup = typeof cleanup === 'function' ? cleanup : undefined
      })
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const hooks = current.hooks
      const i = hooks.index++
      if (!(i in hooks.slots)) hooks.slots[i] = { unsubscribe: subscribe(() => { hooks.dirty = true }) }
      return getSnapshot()
    },
  }
  // Хуки живут в замыкании: render() отсоединён от объекта и `this` не имеет.
  let persistentHooks = null
  return {
    React,
    render(component, props) {
      // Хуки переживают повторные render() одного и того же компонента:
      // состояние (menuOpen и т.п.) должно доживать до следующего прохода.
      if (persistentHooks === null) persistentHooks = { slots: [], pendingEffects: [], dirty: false, index: 0 }
      const hooks = persistentHooks
      let tree = null
      for (let passes = 1; passes <= 12; passes += 1) {
        hooks.dirty = false
        hooks.index = 0
        current = { hooks, index: 0 }
        tree = component(props)
        const effects = hooks.pendingEffects
        hooks.pendingEffects = []
        for (const run of effects) run()
        if (!hooks.dirty) break
      }
      return tree
    },
  }
}

/** Обход дерева: все элементы, удовлетворяющие предикату. */
function findAll(tree, predicate, out = []) {
  if (tree === null || tree === undefined || typeof tree !== 'object' || !('type' in tree)) return out
  if (predicate(tree)) out.push(tree)
  for (const child of tree.children) findAll(child, predicate, out)
  return out
}

function textOf(tree) {
  if (tree === null || tree === undefined) return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (typeof tree !== 'object' || !('children' in tree)) return ''
  return tree.children.map(textOf).join('')
}

function classOf(node) {
  return String(node.props?.className ?? '')
}

const RUNNING_STATE = {
  phase: 'running',
  tok_s: 87.4,
  model: 'qwen4-35b',
  profile: 'p1',
  profiles: ['p1', 'p2'],
  api_url: 'http://127.0.0.1:8080',
  config: { profile: 'p1', autoStart: false, pollMs: 3000, cliPath: '', statusUrl: '' },
  cliSource: 'LOCALAPPDATA',
}

function stateResponse(state) {
  return { ok: true, status: 200, json: async () => ({ ok: true, plugin: 'strata', state }) }
}

test('client.js регистрирует фабрику с ожидаемым id', () => {
  const def = loadClientFactory()
  assert.equal(def.id, '@local/dsh-strata')
  assert.equal(typeof def.factory, 'function')
})

test('internals: createStore опрашивает state-роут и шлёт команды POST', async (t) => {
  const def = loadClientFactory()
  const { React } = createReactStub()
  const api = def.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected module: ${name}`)
  })
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body })
    if (String(url).endsWith('/strata-state/state')) return stateResponse(RUNNING_STATE)
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const store = api.internals.createStore({ fetchImpl, document: createMockDocument(), pollMs: 100000 })
  t.after(() => store.dispose())
  await store.refresh()
  const snap = store.getSnapshot()
  assert.equal(snap.state.phase, 'running')
  assert.equal(snap.state.tok_s, 87.4)

  const commandResult = await store.command('stop')
  assert.equal(commandResult.ok, true)
  const commandCall = calls.find((c) => c.url.endsWith('/strata-state/command'))
  assert.ok(commandCall !== undefined, 'POST на command-роут')
  assert.equal(commandCall.method, 'POST')
  assert.deepEqual(JSON.parse(commandCall.body), { action: 'stop' })

  await store.saveConfig('profile', 'p2')
  const configCall = calls.find((c) => c.url.endsWith('/strata-state/config'))
  assert.ok(configCall !== undefined)
  assert.deepEqual(JSON.parse(configCall.body), { field: 'profile', value: 'p2' })

  // База — от baseURI страницы (префикс-прокси не нужен в этом mock).
  assert.ok(commandCall.url.startsWith('http://localhost:3000/'), commandCall.url)
})

test('StrataSeat: running — зелёный кружок и токены в секунду', async (t) => {
  const def = loadClientFactory()
  const { React, render } = createReactStub()
  const api = def.factory((name) => (name === 'react' ? React : (() => { throw new Error(name) })))
  const fetchImpl = async () => stateResponse(RUNNING_STATE)
  const store = api.internals.createStore({ fetchImpl, document: createMockDocument(), pollMs: 100000 })
  t.after(() => store.dispose())
  const tr = (key) => api.internals.DICTIONARY.en[key] ?? key
  await store.refresh()
  const tree = render(api.internals.StrataSeat, { store, t: tr })
  const pills = findAll(tree, (n) => classOf(n).includes('dsh-strata-pill') && n.type === 'button')
  assert.equal(pills.length, 1)
  const pillText = textOf(pills[0])
  assert.match(pillText, /87 tok\/s/)
  const dots = findAll(pills[0], (n) => classOf(n).includes('dsh-strata-dot'))
  assert.ok(dots.some((d) => classOf(d).includes('dsh-strata-dot--ok')))
})

test('StrataSeat: off — серый кружок и надпись Off', async (t) => {
  const def = loadClientFactory()
  const { React, render } = createReactStub()
  const api = def.factory((name) => (name === 'react' ? React : (() => { throw new Error(name) })))
  const store = api.internals.createStore({
    fetchImpl: async () => stateResponse({ phase: 'off', tok_s: null, profiles: [], config: {}, cliSource: 'PATH' }),
    document: createMockDocument(),
    pollMs: 100000,
  })
  t.after(() => store.dispose())
  const tr = (key) => api.internals.DICTIONARY.en[key] ?? key
  await store.refresh()
  const tree = render(api.internals.StrataSeat, { store, t: tr })
  const pills = findAll(tree, (n) => classOf(n).includes('dsh-strata-pill') && n.type === 'button')
  assert.match(textOf(pills[0]), /Off/)
  const dots = findAll(pills[0], (n) => classOf(n).includes('dsh-strata-dot'))
  assert.ok(dots.every((d) => !classOf(d).includes('--ok') && !classOf(d).includes('--warn') && !classOf(d).includes('--bad')))
})

test('StrataSeat: клик по шеврону открывает меню с профилем и настройками', async (t) => {
  const def = loadClientFactory()
  const { React, render } = createReactStub()
  const api = def.factory((name) => (name === 'react' ? React : (() => { throw new Error(name) })))
  const store = api.internals.createStore({ fetchImpl: async () => stateResponse(RUNNING_STATE), document: createMockDocument(), pollMs: 100000 })
  t.after(() => store.dispose())
  const tr = (key) => api.internals.DICTIONARY.en[key] ?? key

  await store.refresh()
  let tree = render(api.internals.StrataSeat, { store, t: tr })
  const gears = findAll(tree, (n) => classOf(n).includes('dsh-strata-gear') && n.type === 'button')
  assert.equal(gears.length, 1)
  const isMenu = (n) => classOf(n).split(/\s+/).includes('dsh-strata-menu')
  assert.equal(findAll(tree, isMenu).length, 0)

  gears[0].props.onClick()
  tree = render(api.internals.StrataSeat, { store, t: tr })
  const menus = findAll(tree, isMenu)
  assert.equal(menus.length, 1)
  const selects = findAll(menus[0], (n) => n.type === 'select')
  assert.ok(selects.length >= 2, 'select профиля и select интервала')
  const switches = findAll(menus[0], (n) => n.props?.role === 'switch')
  assert.equal(switches.length, 1)
  const buttons = findAll(menus[0], (n) => n.type === 'button')
  const labels = buttons.map(textOf).join('|')
  assert.match(labels, /Restart|Перезапуск/)
})

test('StrataSeat: клик по пилюле при running шлёт stop', async (t) => {
  const def = loadClientFactory()
  const { React, render } = createReactStub()
  const api = def.factory((name) => (name === 'react' ? React : (() => { throw new Error(name) })))
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body })
    if (String(url).endsWith('/strata-state/state')) return stateResponse(RUNNING_STATE)
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const store = api.internals.createStore({ fetchImpl, document: createMockDocument(), pollMs: 100000 })
  t.after(() => store.dispose())
  const tr = (key) => api.internals.DICTIONARY.en[key] ?? key
  await store.refresh()
  const tree = render(api.internals.StrataSeat, { store, t: tr })
  const pills = findAll(tree, (n) => classOf(n).includes('dsh-strata-pill') && n.type === 'button')
  pills[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))
  const commandCall = calls.find((c) => c.url.endsWith('/strata-state/command') && c.method === 'POST')
  assert.ok(commandCall !== undefined)
  assert.deepEqual(JSON.parse(commandCall.body), { action: 'stop' })
})

test('форматтеры: токены, аптайм, GiB', () => {
  const def = loadClientFactory()
  const { React } = createReactStub()
  const api = def.factory((name) => (name === 'react' ? React : (() => { throw new Error(name) })))
  const { fmtRate, fmtUptime, fmtGiB } = api.internals
  assert.equal(fmtRate(87.4), '87')
  assert.equal(fmtRate(4.25), '4.3')
  assert.equal(fmtRate(null), null)
  assert.equal(fmtUptime(3600), '1h 0m')
  assert.equal(fmtUptime(90), '1m')
  assert.equal(fmtUptime(3600 * 25), '1d 1h')
  assert.equal(fmtUptime(-1), null)
  assert.equal(fmtGiB(63.94), '63.9')
  assert.equal(fmtGiB(undefined), null)
})

test('apply: регистрация в слот conversation.hero.options', () => {
  const def = loadClientFactory()
  const { React } = createReactStub()
  const api = def.factory((name) => (name === 'react' ? React : (() => { throw new Error(name) })))
  const registrations = []
  const injects = []
  const effects = []
  const ctx = {
    locale: { code: 'ru' },
    slots: {
      inject(name, cb) { injects.push(name); return cb() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
    effect(fn) { const dispose = fn(); effects.push(dispose); return () => {} },
  }
  api.apply(ctx)
  assert.deepEqual(injects, ['conversation.hero.options'])
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].options.name, 'conversation.hero.options')
  assert.equal(registrations[0].options.id, '@local/dsh-strata')
  for (const dispose of effects) dispose()
})


