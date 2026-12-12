import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig, DEFAULT_CONFIG, EDITABLE_CONFIG_FIELDS } from '../lib/config.js'

test('resolveConfig: пустой объект — дефолты', () => {
  const { config, warnings } = resolveConfig({})
  assert.deepEqual(config, DEFAULT_CONFIG)
  assert.deepEqual(warnings, [])
})

test('resolveConfig: не-объект на входе — дефолты без падения', () => {
  for (const raw of [null, undefined, 42, 'str', [], true]) {
    const { config } = resolveConfig(raw)
    assert.deepEqual(config, DEFAULT_CONFIG)
  }
})

test('resolveConfig: клампы чисел с предупреждением', () => {
  const { config, warnings } = resolveConfig({ pollMs: 10, startTimeoutSeconds: -5, stopTimeoutSeconds: 1e9 })
  assert.equal(config.pollMs, DEFAULT_CONFIG.pollMs)
  assert.equal(config.startTimeoutSeconds, DEFAULT_CONFIG.startTimeoutSeconds)
  assert.equal(config.stopTimeoutSeconds, DEFAULT_CONFIG.stopTimeoutSeconds)
  assert.ok(warnings.length >= 1)
})

test('resolveConfig: вRange-числа проходят', () => {
  const { config, warnings } = resolveConfig({ pollMs: 5000, startTimeoutSeconds: 60, stopTimeoutSeconds: 30 })
  assert.equal(config.pollMs, 5000)
  assert.equal(config.startTimeoutSeconds, 60)
  assert.equal(config.stopTimeoutSeconds, 30)
  assert.deepEqual(warnings, [])
})

test('resolveConfig: строки и булевы приводятся', () => {
  const { config } = resolveConfig({ profile: '  my-profile  ', autoStart: 'true', pollMs: '7000' })
  assert.equal(config.profile, 'my-profile')
  assert.equal(config.autoStart, true)
  assert.equal(config.pollMs, 7000)
  const off = resolveConfig({ autoStart: 'false' })
  assert.equal(off.config.autoStart, false)
})

test('resolveConfig: profile не-строка — предупреждение и пусто', () => {
  const { config, warnings } = resolveConfig({ profile: 42 })
  assert.equal(config.profile, '')
  assert.ok(warnings.some((w) => w.includes('profile')))
})

test('EDITABLE_CONFIG_FIELDS покрывает все поля конфига', () => {
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    assert.ok(EDITABLE_CONFIG_FIELDS.includes(key), `поле ${key} не в списке редактируемых`)
  }
})