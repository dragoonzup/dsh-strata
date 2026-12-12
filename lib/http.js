/**
 * HTTP-роуты плагина: состояние для кнопки, команды и правка конфига.
 *
 * Состояние — ресурсный роут (только GET/HEAD, как у dsh-stepflow). Команды и
 * конфиг — роуты-обработчики (WebRoute.handler): по HTTP ресурсные роуты
 * получают лишь GET/HEAD (POST answered 405), поэтому мутации живут в
 * handler-роутах поверх node:http. Политики аутентификации у веб-сервера нет
 * по дизайну (владельцы роутов guard themselves), поэтому мутационные роуты
 * отклоняют запросы с `Sec-Fetch-Site: cross-site` — это CSRF-вектор из чужой
 * страницы; свои же запросы GUI (same-origin) и локальные вызовы проходят.
 */
import { EDITABLE_CONFIG_FIELDS } from './config.js'

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

const MAX_BODY_BYTES = 8192

/** Маркер поколения кода в снимке состояния: позволяет проверить после рестарта
 *  хоста, что загружена свежая сборка (старый процесс держит старый модуль). */
export const BUILD = '0.1.1-fix1'

const jsonBytes = (payload, status = 200) => Buffer.from(JSON.stringify(payload), 'utf8')

const jsonResponse = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS })

function headerValue(req, name) {
  const value = req.headers?.[name]
  if (Array.isArray(value)) return value[0]
  return typeof value === 'string' ? value : undefined
}

function isCrossSite(req) {
  const site = headerValue(req, 'sec-fetch-site')
  return typeof site === 'string' && site.toLowerCase() === 'cross-site'
}

/**
 * Прочитать тело POST-запроса node:http с ограничением размера.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<{ ok: true, body: unknown } | { ok: false, status: number, error: string }>}
 */
export async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return { ok: false, status: 413, error: 'body too large' }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return { ok: true, body: {} }
  try {
    return { ok: true, body: JSON.parse(text) }
  } catch {
    return { ok: false, status: 400, error: 'invalid JSON body' }
  }
}

/**
 * Зарегистрировать роуты плагина.
 * @param {object} ctx контекст с webServer (child ctx из ctx.inject)
 * @param {object} controller контроллер Strata
 * @param {object} io { saveConfig, now }
 * @returns {() => void} снятие всех регистраций
 */
export function registerStrataRoutes(ctx, controller, io = {}) {
  const saveConfig = io.saveConfig ?? (async () => { throw new Error('config editor unavailable') })
  const now = io.now ?? (() => new Date().toISOString())
  const disposers = []

  const sendJson = (res, payload, status = 200) => {
    const body = jsonBytes(payload, status)
    res.writeHead(status, { ...JSON_HEADERS, 'content-length': String(body.length) })
    res.end(body)
  }

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/strata-state/state',
    resource: (request) => jsonResponse({ ok: true, plugin: 'strata', version: BUILD, state: controller.snapshot(), serverTime: now() }),
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/strata-state/command',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, { ok: false, error: 'method not allowed' }, 405)
        return
      }
      if (isCrossSite(req)) {
        sendJson(res, { ok: false, error: 'cross-site requests are refused' }, 403)
        return
      }
      const body = await readJsonBody(req)
      if (body.ok === false) {
        sendJson(res, { ok: false, error: body.error }, body.status)
        return
      }
      const result = await controller.command(body.body?.action)
      sendJson(res, result, result.ok === false ? 200 : 200)
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/strata-state/config',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, { ok: false, error: 'method not allowed' }, 405)
        return
      }
      if (isCrossSite(req)) {
        sendJson(res, { ok: false, error: 'cross-site requests are refused' }, 403)
        return
      }
      const body = await readJsonBody(req)
      if (body.ok === false) {
        sendJson(res, { ok: false, error: body.error }, body.status)
        return
      }
      const field = body.body?.field
      if (!EDITABLE_CONFIG_FIELDS.includes(field)) {
        sendJson(res, { ok: false, error: `field not editable: ${String(field)}` }, 400)
        return
      }
      try {
        await saveConfig(field, body.body?.value)
        sendJson(res, { ok: true, field, value: body.body?.value })
      } catch (error) {
        sendJson(res, { ok: false, error: String(error?.message ?? error) }, 500)
      }
    },
  }))

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* уже снято */ }
    }
  }
}