import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Config, integer, snapshot } from '../lib/config.js'

const source = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

test('the settings form, shipped page and reference cover every live option exactly once', () => {
  const client = source('client.js')
  const manifest = JSON.parse(source('package.json'))
  assert.equal(manifest.exports['./client'], './client.js')
  assert.ok(manifest.files.includes('client.js'))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.ok(client.includes(`id: '${manifest.name}'`))
  assert.match(client, /name: 'settings\.section', id: ns/)
  assert.match(client, /name: 'settings\.section\.icon', id: ns/)
  assert.deepEqual(Array.from(client.matchAll(/\brequire\('([^']+)'\)/g), item => item[1]), ['react'])
  const keys = Object.keys(Config.dict).sort()
  const fields = Array.from(client.matchAll(/^\s+\['(\w+)', '(\w*)', '([^']+)', '([^']+)'/gm), match => match[1])
  assert.deepEqual(fields.sort(), keys)
  const documented = Array.from(source('README.md').matchAll(/^\| `(\w+)` \|/gm), match => match[1])
  assert.deepEqual(documented.sort(), keys)
  for (const field of Object.values(Config.dict)) assert.equal(field.meta.volatile, true)
})

test('the schema supplies valid integer bounds for every numeric option, including zero', () => {
  const defaults = snapshot(Config({}))
  for (const [key, field] of Object.entries(Config.dict)) {
    if (typeof field.meta.default !== 'number') continue
    const { min, max } = field.meta
    assert.ok(Number.isSafeInteger(min) && Number.isSafeInteger(max) && min <= defaults[key] && defaults[key] <= max)
    for (const value of [min, max]) {
      const config = snapshot(Config({ [key]: value }))
      assert.equal(config[key], value)
      assert.equal(integer(config, key), value)
    }
    for (const value of [min - 1, max + 1, min + 0.5]) {
      assert.throws(() => Config({ [key]: value }))
      assert.equal(integer({ [key]: value }, key), defaults[key])
    }
  }
})
