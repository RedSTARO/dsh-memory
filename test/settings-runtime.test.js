import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { reminders, runtimeTest, turn } from './runtime.test.js'

// Replace the harness's direct mount with the real profile-owned Loader entry.
async function mountProfile(ctx, memory, firstRun) {
  await memory.dispose()
  const installAnchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
  const require = createRequire(installAnchor)
  const { mountRootInclude, loadOverlayPatches, readProfilePatches } = require('@deepseek-ai/dsh-app-boot')
  const home = process.cwd()
  const profile = ctx.get('profileContext')
  const dir = join(home, 'profiles', profile.name)
  const root = join(dir, 'cordis.yml')
  Object.assign(profile, { home, dir, installAnchor, patchPath: join(dir, 'cordis.patch.yml'), overlayPaths: [] })
  if (firstRun) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{}')
    writeFileSync(root, '[]')
    const [{ insert: [row] }] = loadOverlayPatches('dsh', join(import.meta.dirname, '..', 'cordis.patch.yml'))
    row.name = import.meta.resolve(row.name)
    row.config.defaultMode = 'manual' // inherited, deliberately different from the schema default
    writeFileSync(profile.patchPath, JSON.stringify([{ insert: [row] }]))
  }
  await ctx.plugin(require('@deepseek-ai/cordis-plugin-loader').default)
  await ctx.plugin(require('@deepseek-ai/dsh-config-editor').default)
  await ctx.plugin(require('@deepseek-ai/dsh-settings').SettingsForms)
  await mountRootInclude(ctx, root, readProfilePatches('dsh', profile))
  await ctx.get('loader').await()
}

await runtimeTest(import.meta.filename, 'settings: live edits → conflict rejection → restart → inherit',
  ['edit', 'restart'], async ({ phase, ctx, memory, create, command, model, requests }) => {
    await mountProfile(ctx, memory, phase === 'edit')
    const { Config } = await import('../index.js')
    const settings = ctx.get('settings')
    const describe = () => settings.describe({ redactSecrets: true }).find(row => row.ns === 'dsh-memory')
    const initial = describe()
    assert.ok(initial, 'the form namespace must be dsh-memory, not the full Loader id')
    assert.equal(initial.applies, 'live')
    assert.equal(initial.autoGenerate, false)
    assert.deepEqual(Object.keys(initial.value).sort(), Object.keys(Config.dict).sort())
    assert.equal(initial.base.defaultMode, 'manual')
    const entry = ctx.get('loader').resolve('include:dsh-memory')
    const mode = entry.fiber.effectiveConfig.defaultMode
    const agent = await create(phase)
    const tool = () => ctx.get('tools').get('memory', agent)

    // Exercise every field without duplicating the schema's ranges in this test.
    const changes = { defaultMode: 'off', embeddingModel: 'fixture', embeddingUrl: 'http://127.0.0.1:1/v1/embeddings' }
    for (const [key, { meta }] of Object.entries(Config.dict)) {
      const base = initial.base[key]
      if (typeof base === 'boolean') changes[key] = !base
      if (typeof base === 'number') changes[key] = base === meta.min ? meta.max : meta.min
      assert.notEqual(changes[key], base, key)
    }
    const reset = Object.keys(changes).map(key => ({ op: 'unset', path: [key] }))
    const mutate = (ops, revision) => settings.mutate(initial.ns, ops, revision)

    if (phase === 'edit') {
      assert.deepEqual(initial.value, initial.base)
      assert.ok(tool())
      await mutate(Object.entries(changes).map(([key, value]) => ({ op: 'set', path: [key], value })), initial.revision)
      const saved = describe()
      assert.ok(saved.revision > initial.revision)
      await assert.rejects(mutate(reset, initial.revision), { code: 'SETTINGS_CONFLICT' })
      await assert.rejects(mutate([{ op: 'set', path: ['maxRecall'], value: 0 }], saved.revision), { name: 'ValidationError' })
      assert.equal(describe().revision, saved.revision)
    }
    const current = describe()
    assert.deepEqual(current.user, changes)
    assert.deepEqual(current.value, changes)
    assert.equal(mode.get(), 'off')
    assert.equal(tool(), undefined)
    if (phase === 'restart') {
      await mutate(reset, current.revision)
      const restored = describe()
      assert.deepEqual(restored.user, {})
      assert.deepEqual(restored.value, initial.base)
      assert.equal(mode.get(), 'manual')
      assert.ok(tool())
      // Same active plugin, repeatedly reconfigured through the same form.
      const patch = values => mutate(Object.entries(values).map(([key, value]) => ({ op: 'set', path: [key], value })), describe().revision)
      const note = 'Run tests with pnpm test.'
      await command(agent, `add ${note}`)
      model(function* (request) {
        yield { type: 'text-delta', index: 0, text: request.purpose ? '{"proposals":[]}' : 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
      await patch({ defaultMode: 'auto', autoLearn: false, autoRecall: false, semanticRecall: false })
      await turn(agent, 'pnpm test?')
      await command(agent, 'wait')
      assert.equal(requests.length, 1)
      assert.equal(reminders(requests[0].messages).length, 0)
      await patch({ autoLearn: true, autoRecall: true, includeAssistant: false })
      await turn(agent, 'pnpm test?')
      await command(agent, 'wait')
      assert.equal(requests.length, 3)
      assert.equal(reminders(requests[1].messages).length, 1)
      assert.equal(requests[2].purpose, 'dsh-memory-extract')
      assert.deepEqual(JSON.parse(requests[2].messages[0].content[0].text).messages.map(m => m.role), ['user'])
      assert.equal(entry.fiber.effectiveConfig.defaultMode, mode, 'must not replace the plugin')
      await command(agent, 'off')
      await patch({ defaultMode: 'readonly' })
      assert.equal(tool(), undefined, 'explicit workspace preference wins')
      assert.match(await command(agent, 'inherit'), /readonly/)
      assert.ok(!tool().parameters.properties.action.enum.includes('save'))
    }
  })
