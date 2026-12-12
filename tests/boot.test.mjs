import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

/**
 * Mock контекста Cordis ровно в том объёме, что использует index.js:
 * effect/on/get/inject + webServer. Хост без веб-сервера моделируется
 * удалением webServer из контекста (семантика ctx.inject из cordis).
 */
function makeCtx({ withWebServer = true } = {}) {
  const calls = { routes: [], effects: [], injects: [], routeDisposed: 0 }
  const ctx = {
    fiber: { entry: undefined },
    on() { return () => {} },
    effect(fn, label) {
      const dispose = fn()
      calls.effects.push({ label, dispose: typeof dispose === 'function' ? dispose : null })
    },
    get() {
      return undefined
    },
    inject(names, callback) {
      const record = { names: [...names], ran: false }
      calls.injects.push(record)
      if (names.some((name) => ctx[name] === undefined)) return () => {}
      record.ran = true
      const child = {
        get: (name) => ctx.get(name),
        effect(fn, label) {
          const dispose = fn()
          calls.effects.push({ label, fromInject: true, dispose: typeof dispose === 'function' ? dispose : null })
        },
      }
      for (const name of names) child[name] = ctx[name]
      callback(child)
      return () => {}
    },
  }
  if (withWebServer) {
    ctx.webServer = {
      register(def) {
        calls.routes.push(def)
        return () => { calls.routeDisposed += 1; def.disposed = true }
      },
    }
  }
  return { ctx, calls }
}

/**
 * apply() на время инициализации не должен трогать настоящий Strata:
 * обнуляем PATH/LOCALAPPDATA, даём init() отработать (CLI не найден →
 * фаза error, без вызовов CLI и таймеров), восстанавливаем окружение.
 */
async function applyIsolated(ctx, config) {
  const savedPath = process.env.PATH
  const savedLocal = process.env.LOCALAPPDATA
  process.env.PATH = ''
  process.env.LOCALAPPDATA = ''
  try {
    apply(ctx, config)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  } finally {
    process.env.PATH = savedPath
    process.env.LOCALAPPDATA = savedLocal
  }
}

function disposeAll(calls) {
  for (const effect of calls.effects) {
    if (typeof effect.dispose === 'function') effect.dispose()
  }
}

test('apply: роуты регистрируются, выгрузка снимает их', async () => {
  const { ctx, calls } = makeCtx()
  await applyIsolated(ctx, {})
  assert.equal(calls.routes.length, 3)
  assert.deepEqual(calls.routes.map((r) => r.path).sort(), ['/strata-state/command', '/strata-state/config', '/strata-state/state'])
  disposeAll(calls)
  assert.ok(calls.routeDisposed >= 3, 'все роуты сняты')
})

test('apply: headless без webServer — контроллер жив, роутов нет', async () => {
  const { ctx, calls } = makeCtx({ withWebServer: false })
  await applyIsolated(ctx, {})
  assert.equal(calls.routes.length, 0)
  const injectRecord = calls.injects.find((r) => r.names.includes('webServer'))
  assert.ok(injectRecord !== undefined)
  assert.equal(injectRecord.ran, false)
  disposeAll(calls)
})

test('apply: кривой конфиг не роняет активацию', async () => {
  const { ctx, calls } = makeCtx()
  await assert.doesNotReject(applyIsolated(ctx, { pollMs: 'abc', autoStart: 'maybe', profile: 7 }))
  disposeAll(calls)
})

test('apply: состояние без CLI — фаза error через роут state', async () => {
  const { ctx, calls } = makeCtx()
  await applyIsolated(ctx, {})
  const route = calls.routes.find((r) => r.path === '/strata-state/state')
  const response = await route.resource(new Request('http://localhost/strata-state/state'))
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.state.phase, 'error')
  assert.match(payload.state.error, /CLI not found/)
  disposeAll(calls)
})