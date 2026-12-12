import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerStrataRoutes, readJsonBody, BUILD } from '../lib/http.js'

function mockWebServer() {
  const routes = []
  return {
    routes,
    register(def) {
      routes.push(def)
      return () => { def.disposed = true }
    },
  }
}

/** Псевдо-IncomingMessage для handler-роутов: async-итерируемое тело + заголовки. */
function fakeReq({ method = 'POST', headers = {}, body = '{}' } = {}) {
  const chunks = [Buffer.from(body, 'utf8')]
  const req = {
    method,
    headers,
    [Symbol.asyncIterator]: async function* () {
      for (const chunk of chunks) yield chunk
    },
  }
  return req
}

function fakeRes() {
  const res = {
    statusCode: null,
    headers: null,
    body: null,
    writeHead(status, headers) { res.statusCode = status; res.headers = headers },
    end(body) { res.body = body === undefined ? null : Buffer.isBuffer(body) ? body.toString('utf8') : String(body) },
  }
  return res
}

const stubController = {
  snapshot: () => ({ phase: 'running', tok_s: 12 }),
  command: async (action) => {
    if (action === 'start') return { ok: true, action, phase: 'starting' }
    if (action === 'nope') return { ok: false, error: 'unknown action: nope' }
    return { ok: true, action }
  },
}

test('registerStrataRoutes: три роута с точными путями', () => {
  const webServer = mockWebServer()
  const dispose = registerStrataRoutes({ webServer }, stubController)
  assert.deepEqual(webServer.routes.map((r) => `${r.kind} ${r.path}`).sort(), [
    'exact /strata-state/command',
    'exact /strata-state/config',
    'exact /strata-state/state',
  ])
  dispose()
  assert.ok(webServer.routes.every((r) => r.disposed === true), 'dispose снимает все роуты')
})

test('GET /strata-state/state отдаёт снимок', async () => {
  const webServer = mockWebServer()
  registerStrataRoutes({ webServer }, stubController, { now: () => 'T' })
  const route = webServer.routes.find((r) => r.path === '/strata-state/state')
  const request = new Request('http://localhost/strata-state/state')
  const response = await route.resource(request)
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.plugin, 'strata')
  assert.equal(payload.version, BUILD)
  assert.equal(payload.state.phase, 'running')
  assert.equal(payload.serverTime, 'T')
})

test('POST /strata-state/command диспатчит команду', async () => {
  const webServer = mockWebServer()
  registerStrataRoutes({ webServer }, stubController)
  const route = webServer.routes.find((r) => r.path === '/strata-state/command')
  const res = fakeRes()
  await route.handler(fakeReq({ body: JSON.stringify({ action: 'start' }) }), res)
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.phase, 'starting')
})

test('POST /strata-state/command: неизвестное действие — ошибка в теле', async () => {
  const webServer = mockWebServer()
  registerStrataRoutes({ webServer }, stubController)
  const route = webServer.routes.find((r) => r.path === '/strata-state/command')
  const res = fakeRes()
  await route.handler(fakeReq({ body: JSON.stringify({ action: 'nope' }) }), res)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.match(payload.error, /unknown action/)
})

test('POST-роуты отклоняют cross-site (CSRF)', async () => {
  const webServer = mockWebServer()
  registerStrataRoutes({ webServer }, stubController)
  for (const path of ['/strata-state/command', '/strata-state/config']) {
    const route = webServer.routes.find((r) => r.path === path)
    const res = fakeRes()
    await route.handler(fakeReq({ headers: { 'sec-fetch-site': 'cross-site' }, body: '{}' }), res)
    assert.equal(res.statusCode, 403, `${path} должен отклонять cross-site`)
  }
  // same-origin и absence проходят
  const route = webServer.routes.find((r) => r.path === '/strata-state/command')
  const res = fakeRes()
  await route.handler(fakeReq({ headers: { 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ action: 'refresh' }) }), res)
  assert.equal(res.statusCode, 200)
})

test('POST-роуты требуют POST', async () => {
  const webServer = mockWebServer()
  registerStrataRoutes({ webServer }, stubController)
  const route = webServer.routes.find((r) => r.path === '/strata-state/command')
  const res = fakeRes()
  await route.handler(fakeReq({ method: 'GET', body: '' }), res)
  assert.equal(res.statusCode, 405)
})

test('битый JSON → 400', async () => {
  const webServer = mockWebServer()
  registerStrataRoutes({ webServer }, stubController)
  const route = webServer.routes.find((r) => r.path === '/strata-state/command')
  const res = fakeRes()
  await route.handler(fakeReq({ body: '{not json' }), res)
  assert.equal(res.statusCode, 400)
})

test('пустое тело → {} без падения', async () => {
  const body = await readJsonBody(fakeReq({ body: '' }))
  assert.deepEqual(body, { ok: true, body: {} })
})

test('POST /strata-state/config: белый список полей и saveConfig', async () => {
  const saved = []
  const webServer = mockWebServer()
  registerStrataRoutes({ webServer }, stubController, {
    saveConfig: async (field, value) => { saved.push([field, value]) },
  })
  const route = webServer.routes.find((r) => r.path === '/strata-state/config')

  const okRes = fakeRes()
  await route.handler(fakeReq({ body: JSON.stringify({ field: 'profile', value: 'p1' }) }), okRes)
  assert.equal(okRes.statusCode, 200)
  assert.deepEqual(saved, [['profile', 'p1']])

  const badRes = fakeRes()
  await route.handler(fakeReq({ body: JSON.stringify({ field: 'evil', value: 1 }) }), badRes)
  assert.equal(badRes.statusCode, 400)
  assert.equal(saved.length, 1)
})

test('POST /strata-state/config: отказ редактора → 500 с текстом', async () => {
  const webServer = mockWebServer()
  registerStrataRoutes({ webServer }, stubController, {
    saveConfig: async () => { throw new Error('Configuration cannot be saved') },
  })
  const route = webServer.routes.find((r) => r.path === '/strata-state/config')
  const res = fakeRes()
  await route.handler(fakeReq({ body: JSON.stringify({ field: 'autoStart', value: true }) }), res)
  assert.equal(res.statusCode, 500)
  assert.match(JSON.parse(res.body).error, /Configuration cannot be saved/)
})