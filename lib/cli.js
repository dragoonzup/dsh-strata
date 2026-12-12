/**
 * Поиск исполняемого файла Strata и запуск CLI с разбором JSON-вывода.
 *
 * На Windows `strata` — это `.cmd`-обёртка: Node с 18.20/20.12 (защита от
 * bat/cmd-инъекций, CVE-2024-27980) отказывается запускать её без shell.
 * Командная строка собирается вручную и передаётся через `cmd.exe /d /s /c`
 * с `windowsVerbatimArguments: true`, чтобы Node не экранировала кавычки
 * заново: `/s` заставляет cmd снять парные внешние кавычки строки команды.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

const MAX_CAPTURE = 1_000_000

/**
 * Найти исполняемый файл strata: явный путь, затем PATH, затем типичное
 * место установки Terminal-приложения.
 * @param {object} opts { cliPath, env, platform, exists }
 * @returns {{ exe: string | null, source: 'config' | 'PATH' | 'LOCALAPPDATA' | 'none' }}
 */
export function findStrataCli(opts = {}) {
  const cliPath = typeof opts.cliPath === 'string' ? opts.cliPath.trim() : ''
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const exists = opts.exists ?? existsSync
  if (cliPath !== '' && exists(cliPath)) return { exe: cliPath, source: 'config' }
  const pathVar = env.PATH ?? env.Path ?? ''
  const separator = platform === 'win32' ? ';' : ':'
  const names = platform === 'win32' ? ['strata.cmd', 'strata.exe', 'strata'] : ['strata']
  // Соединение каталога и имени вручную: path.join на Windows превратил бы
  // POSIX-тестовые пути в обратные слэши и тест (и любой кросс-платформенный
  // вызов с чужим разделителем) перестал бы находить файл.
  const dirSeparator = platform === 'win32' ? '\\' : '/'
  const joinCandidate = (dir, name) => (dir.endsWith('/') || dir.endsWith('\\') ? `${dir}${name}` : `${dir}${dirSeparator}${name}`)
  for (const dir of pathVar.split(separator)) {
    if (dir === '') continue
    for (const name of names) {
      const candidate = joinCandidate(dir, name)
      if (exists(candidate)) return { exe: candidate, source: 'PATH' }
    }
  }
  const localAppData = env.LOCALAPPDATA
  if (typeof localAppData === 'string' && localAppData !== '') {
    const segments = [localAppData, 'Strata', 'terminal', 'current', 'bin', platform === 'win32' ? 'strata.cmd' : 'strata']
    const candidate = segments.reduce((acc, seg) => {
      if (acc === '' || acc.endsWith('/') || acc.endsWith('\\')) return `${acc}${seg}`
      return `${acc}${dirSeparator}${seg}`
    }, '')
    if (exists(candidate)) return { exe: candidate, source: 'LOCALAPPDATA' }
  }
  return { exe: null, source: 'none' }
}

/**
 * Собрать команду запуска. На win32 — через cmd.exe с ручной экранировкой;
 * на POSIX — бинарник напрямую.
 * @param {{ exe: string }} cli найденный исполняемый файл
 * @param {string[]} args аргументы
 * @param {object} opts { platform, comSpec }
 */
export function buildStrataCommand(cli, args, opts = {}) {
  const platform = opts.platform ?? process.platform
  if (platform !== 'win32') return { exe: cli.exe, args: [...args], verbatim: false }
  const quote = (value) => `"${String(value)}"`
  const line = [quote(cli.exe), ...args.map(quote)].join(' ')
  const comSpec = opts.comSpec ?? process.env.ComSpec ?? 'cmd.exe'
  return { exe: comSpec, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}

/**
 * Запустить strata CLI и дождаться завершения.
 * @param {{ exe: string }} cli исполняемый файл
 * @param {string[]} args аргументы
 * @param {object} opts { timeoutMs, spawnImpl, platform, comSpec }
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, timedOut: boolean, spawnError: boolean }>}
 */
export function spawnStrata(cli, args, opts = {}) {
  const spawnImpl = opts.spawnImpl ?? spawn
  const platform = opts.platform ?? process.platform
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 30000
  const built = buildStrataCommand(cli, args, { platform, comSpec: opts.comSpec })
  return new Promise((resolve) => {
    let child
    try {
      child = spawnImpl(built.exe, built.args, {
        windowsVerbatimArguments: built.verbatim,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      })
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: String(error?.message ?? error), timedOut: false, spawnError: true })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let graceTimer = null
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (graceTimer !== null) clearTimeout(graceTimer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* процесс уже мёртв */ }
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
      if (stdout.length > MAX_CAPTURE) stdout = stdout.slice(-MAX_CAPTURE)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
      if (stderr.length > MAX_CAPTURE) stderr = stderr.slice(-MAX_CAPTURE)
    })
    child.on('error', (error) => {
      finish({ code: null, stdout, stderr: `${stderr}${String(error?.message ?? error)}`, timedOut, spawnError: true })
    })
    // `runtime start` отдаёт сервер фоновому хосту, который наследует stdout/stderr
    // CLI: событие `close` (все pipe-потоки закрыты) не наступит, пока сервер жив.
    // Разрешаемся по `exit` с короткой отсрочкой на хвостовые данные; `close`,
    // пришедший раньше, разрешает немедленно.
    child.on('exit', (code) => {
      graceTimer = setTimeout(() => {
        finish({ code, stdout, stderr, timedOut, spawnError: false })
      }, 150)
    })
    child.on('close', (code) => {
      finish({ code, stdout, stderr, timedOut, spawnError: false })
    })
  })
}

/**
 * Разобрать JSON-вывод CLI: последняя строка-объект, распарсившаяся как JSON.
 * CLI может печатать информационные строки до JSON.
 * @param {string} stdout
 * @returns {object | null}
 */
export function parseCliJson(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (line === '' || !line.startsWith('{')) continue
    try {
      const value = JSON.parse(line)
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
    } catch { /* не JSON — предыдущая строка */ }
  }
  return null
}