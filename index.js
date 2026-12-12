/**
 * dsh-strata — хост-половина плагина.
 *
 * Контроллер жизненного цикла Strata (lib/strata.js): запуск/остановка через
 * `strata runtime start/stop`, телеметрия с HTTP API сервера, опрос состояния.
 * Роуты (lib/http.js): GET /strata-state/state для кнопки-статуса, POST
 * /strata-state/command и POST /strata-state/config для меню настроек.
 *
 * Официальные пакеты в рантайме не импортируются (правило портативного
 * бандла): работаем на Service-интерфейсах Cordis. Регистрируемое принадлежит
 * `ctx.effect`; таймеры опроса снимаются на выгрузку.
 */
import { resolveConfig } from './lib/config.js'
import { findStrataCli } from './lib/cli.js'
import { createStrataController } from './lib/strata.js'
import { registerStrataRoutes } from './lib/http.js'

export const name = 'strata'

/**
 * Точка входа плагина.
 * @param {object} ctx контекст Cordis
 * @param {object} [rawConfig] конфиг строки ряда
 */
export function apply(ctx, rawConfig = {}) {
  const { config, warnings } = resolveConfig(rawConfig)
  for (const warning of warnings) console.warn(`strata: ${warning}`)

  const cli = findStrataCli({ cliPath: config.cliPath })
  const controller = createStrataController({
    config,
    cli,
    log: (message) => console.log(`strata: ${message}`),
  })

  /**
   * Сохранить одно поле конфига через configEditor (профильный патч, валидация,
   * сериализация с другими правками — см. references/configuration.md).
   * @param {string} field имя поля
   * @param {unknown} value новое значение
   */
  const saveConfig = async (field, value) => {
    const entry = ctx.fiber?.entry
    const editor = ctx.get('configEditor')
    if (entry === undefined || editor === undefined) throw new Error('Configuration cannot be saved in this profile')
    await editor.edit(entry, (current) => ({ ...current, [field]: value }))
  }

  ctx.effect(() => {
    void controller.init().catch((error) => console.warn(`strata: init failed: ${String(error?.message ?? error)}`))
    return () => controller.dispose()
  }, 'strata: controller lifecycle')

  // Роуты — только там, где есть веб-сервер; на headless-хосте контроллер
  // живёт без интерфейса ( fiber остаётся активным, роуты не регистрируются).
  ctx.inject(['webServer'], (child) => {
    const disposeRoutes = registerStrataRoutes(child, controller, { saveConfig })
    child.effect(() => disposeRoutes, 'strata: http routes')
  })
}