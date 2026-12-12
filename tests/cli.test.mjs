import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { findStrataCli, buildStrataCommand, spawnStrata, parseCliJson } from '../lib/cli.js'

test('findStrataCli: явный путь существует → config', () => {
  const found = findStrataCli({
    cliPath: 'C:\\opt\\strata.cmd',
    env: { PATH: '' },
    platform: 'win32',
    exists: (p) => p === 'C:\\opt\\strata.cmd',
  })
  assert.deepEqual(found, { exe: 'C:\\opt\\strata.cmd', source: 'config' })
})

test('findStrataCli: явный путь отсутствует → PATH', () => {
  const found = findStrataCli({
    cliPath: 'C:\\nope\\strata.cmd',
    env: { PATH: 'C:\\a;C:\\b' },
    platform: 'win32',
    exists: (p) => p === 'C:\\b\\strata.cmd',
  })
  assert.deepEqual(found, { exe: 'C:\\b\\strata.cmd', source: 'PATH' })
})

test('findStrataCli: POSIX PATH без расширения', () => {
  const found = findStrataCli({
    cliPath: '',
    env: { PATH: '/usr/local/bin:/bin' },
    platform: 'linux',
    exists: (p) => p === '/usr/local/bin/strata',
  })
  assert.deepEqual(found, { exe: '/usr/local/bin/strata', source: 'PATH' })
})

test('findStrataCli: ничего нет → LOCALAPPDATA-запасной путь', () => {
  const found = findStrataCli({
    cliPath: '',
    env: { PATH: '', LOCALAPPDATA: 'C:\\Users\\ss\\AppData\\Local' },
    platform: 'win32',
    exists: (p) => p === 'C:\\Users\\ss\\AppData\\Local\\Strata\\terminal\\current\\bin\\strata.cmd',
  })
  assert.deepEqual(found, { exe: 'C:\\Users\\ss\\AppData\\Local\\Strata\\terminal\\current\\bin\\strata.cmd', source: 'LOCALAPPDATA' })
})

test('findStrataCli: ничего нет → none', () => {
  const found = findStrataCli({ cliPath: '', env: { PATH: '' }, platform: 'win32', exists: () => false })
  assert.deepEqual(found, { exe: null, source: 'none' })
})

test('buildStrataCommand: win32 — cmd.exe /d /s /c с кавычками и verbatim', () => {
  const built = buildStrataCommand({ exe: 'C:\\Users\\ss\\AppData\\Local\\Strata\\terminal\\current\\bin\\strata.cmd' },
    ['runtime', 'status', '--profile', 'launch-x', '--json'],
    { platform: 'win32', comSpec: 'cmd.exe' })
  assert.equal(built.exe, 'cmd.exe')
  assert.equal(built.verbatim, true)
  assert.deepEqual(built.args.slice(0, 3), ['/d', '/s', '/c'])
  const line = built.args[3]
  assert.ok(line.startsWith('"'), 'командная строка обёрнута в парные кавычки для /s')
  assert.ok(line.endsWith('"'))
  assert.ok(line.includes('"C:\\Users\\ss\\AppData\\Local\\Strata\\terminal\\current\\bin\\strata.cmd"'), 'exe в кавычках')
  assert.ok(line.includes('"--profile" "launch-x"'), 'аргументы в кавычках')
})

test('buildStrataCommand: win32 — путь с пробелами экранируется', () => {
  const built = buildStrataCommand({ exe: 'C:\\Program Files\\Strata\\strata.cmd' }, ['--version'],
    { platform: 'win32', comSpec: 'cmd.exe' })
  assert.ok(built.args[3].includes('"C:\\Program Files\\Strata\\strata.cmd"'))
})

test('buildStrataCommand: POSIX — бинарник напрямую', () => {
  const built = buildStrataCommand({ exe: '/usr/local/bin/strata' }, ['status', '--json'], { platform: 'linux' })
  assert.equal(built.exe, '/usr/local/bin/strata')
  assert.deepEqual(built.args, ['status', '--json'])
  assert.equal(built.verbatim, false)
})

test('parseCliJson: последняя JSON-строка, инфо-строки сверху', () => {
  const stdout = 'info line\n{"schema_version": 1, "ok": true}\n'
  assert.deepEqual(parseCliJson(stdout), { schema_version: 1, ok: true })
})

test('parseCliJson: несколько JSON-строк — берётся последняя', () => {
  const stdout = '{"a": 1}\nnoise\n{"b": 2}\n'
  assert.deepEqual(parseCliJson(stdout), { b: 2 })
})

test('parseCliJson: битый вывод → null', () => {
  assert.equal(parseCliJson('not json at all\n{broken'), null)
  assert.equal(parseCliJson(''), null)
  assert.equal(parseCliJson(null), null)
})

test('parseCliJson: массив не считается объектом', () => {
  assert.equal(parseCliJson('[1, 2, 3]'), null)
})

/** Псевдо-процесс для spawnStrata: эмитит close с заданным кодом. */
function fakeChild(code, stdout = '', stderr = '', { hang = false } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killed = false
  child.kill = () => { child.killed = true }
  if (!hang) {
    queueMicrotask(() => {
      if (stdout !== '') child.stdout.emit('data', stdout)
      if (stderr !== '') child.stderr.emit('data', stderr)
      child.emit('close', code)
    })
  }
  return child
}

test('spawnStrata: stdout/code/stderr доходят до результата', async () => {
  const seen = []
  const spawnImpl = (exe, args, opts) => {
    seen.push({ exe, args, opts })
    return fakeChild(0, '{"ok": true}', '')
  }
  const result = await spawnStrata({ exe: '/bin/strata' }, ['status', '--json'], { spawnImpl, platform: 'linux' })
  assert.equal(result.code, 0)
  assert.equal(result.stdout, '{"ok": true}')
  assert.equal(result.spawnError, false)
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].args, ['status', '--json'])
})

test('spawnStrata: ошибка spawn → spawnError без падения', async () => {
  const spawnImpl = () => { throw new Error('ENOENT') }
  const result = await spawnStrata({ exe: '/nope/strata' }, ['status'], { spawnImpl, platform: 'linux' })
  assert.equal(result.spawnError, true)
  assert.ok(result.stderr.includes('ENOENT'))
})

test('spawnStrata: таймаут убивает процесс и помечает timedOut', async () => {
  let childRef = null
  const spawnImpl = () => {
    childRef = fakeChild(0, '', '', { hang: true })
    return childRef
  }
  const pending = spawnStrata({ exe: '/bin/strata' }, ['status'], { spawnImpl, platform: 'linux', timeoutMs: 30 })
  await new Promise((resolve) => setTimeout(resolve, 80))
  childRef.emit('close', null)
  const result = await pending
  assert.equal(result.timedOut, true)
  assert.equal(childRef.killed, true)
})

test('spawnStrata: resolves по exit, пока stdio держит фоновый демон (нет close)', async () => {
  // `runtime start` наследует pipe-потоки фоновым хостом Strata: close не
  // наступает, пока сервер жив — регрессия на «start вечере в starting».
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killed = false
  child.kill = () => { child.killed = true }
  queueMicrotask(() => {
    child.stdout.emit('data', '{"ok": true, "instance_id": "x"}')
    child.emit('exit', 0)
    // намеренно без 'close'
  })
  const result = await spawnStrata({ exe: '/bin/strata' }, ['runtime', 'start'], { spawnImpl: () => child, platform: 'linux', timeoutMs: 5000 })
  assert.equal(result.code, 0)
  assert.equal(result.spawnError, false)
  assert.equal(result.timedOut, false)
  assert.match(result.stdout, /instance_id/)
})
