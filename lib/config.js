/**
 * Конфигурация строки `strata` со значениями по умолчанию и свободной
 * валидацией. `Config`-схему через schemastery не экспортируем сознательно:
 * профиль-установка не даёт третьему плагину официальный пакет, поэтому
 * значения валидируются свободно (как в dsh-stepflow), а не схемой.
 */
export const DEFAULT_CONFIG = {
  /** Имя профиля Strata из `strata profile list`; пусто — автоопределение. */
  profile: '',
  /** Путь к исполняемому файлу strata; пусто — поиск (PATH, LOCALAPPDATA). */
  cliPath: '',
  /** Явный базовый URL сервера Strata; пусто — берётся из `runtime status`. */
  statusUrl: '',
  /** Период опроса телеметрии, мс. */
  pollMs: 3000,
  /** Потолок ожидания готовности сервера после `runtime start`, с. */
  startTimeoutSeconds: 300,
  /** Потолок ожидания остановки сервера после `runtime stop`, с. */
  stopTimeoutSeconds: 120,
  /** Запускать сервер при активации плагина, если он не запущен. */
  autoStart: false,
}

/** Поля, которые меню настроек имеет право менять через configEditor. */
export const EDITABLE_CONFIG_FIELDS = [
  'profile',
  'cliPath',
  'statusUrl',
  'pollMs',
  'startTimeoutSeconds',
  'stopTimeoutSeconds',
  'autoStart',
]

const clampInt = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const int = Math.trunc(n)
  if (int < min || int > max) return fallback
  return int
}

const boolOf = (value, fallback) => {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return !(value === 'false' || value === '0' || value === '')
  return Boolean(value)
}

const stringOf = (value, fallback) => (typeof value === 'string' ? value.trim() : fallback)

/**
 * Свободная валидация конфига строки ряда: известное имя и тип, значения вне
 * диапазона возвращаются к дефолту с предупреждением (не роняем активацию).
 * @param {unknown} raw конфиг строки ряда
 * @returns {{ config: object, warnings: string[] }}
 */
export function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const warnings = []
  const config = { ...DEFAULT_CONFIG }
  const warn = (text) => { if (!warnings.includes(text)) warnings.push(text) }

  /** Числовое поле: в диапазоне — берётся, иначе дефолт + предупреждение. */
  const numField = (key, min, max) => {
    const present = input[key] !== undefined
    if (!present) return DEFAULT_CONFIG[key]
    const parsed = Number(input[key])
    const int = Number.isFinite(parsed) ? Math.trunc(parsed) : NaN
    if (Number.isFinite(int) && int >= min && int <= max) return int
    warn(`${key} ${String(input[key])} вне ${min}..${max} — ${DEFAULT_CONFIG[key]}`)
    return DEFAULT_CONFIG[key]
  }

  config.profile = stringOf(input.profile, DEFAULT_CONFIG.profile)
  config.cliPath = stringOf(input.cliPath, DEFAULT_CONFIG.cliPath)
  config.statusUrl = stringOf(input.statusUrl, DEFAULT_CONFIG.statusUrl)
  config.pollMs = numField('pollMs', 1000, 60000)
  config.startTimeoutSeconds = numField('startTimeoutSeconds', 10, 3600)
  config.stopTimeoutSeconds = numField('stopTimeoutSeconds', 5, 600)
  config.autoStart = boolOf(input.autoStart, DEFAULT_CONFIG.autoStart)

  if (input.profile !== undefined && typeof input.profile !== 'string') warn('profile не строка — пусто')
  return { config, warnings }
}