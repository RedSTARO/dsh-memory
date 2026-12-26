import assert from 'node:assert/strict'
import test from 'node:test'
import { Config } from '../index.js'
import { snapshot } from '../lib/config.js'
import { Memory, MemoryError, domainSpec, MAX_TEXT, PAGE_SIZE } from '../lib/memory.js'
import { renderRecall } from '../lib/recall.js'

function fixture(options = {}) {
  const data = new Map()
  const table = {
    get: key => data.get(key),
    async put(key, value) {
      await Promise.resolve()
      data.set(key, structuredClone(value))
    },
    async delete(key) { return data.delete(key) },
  }
  const memory = new Memory({ table: () => table }, snapshot(Config(options)))
  const run = (input, key = 'a', human = false) => memory.run(key, input, { human, check() {}, approve: () => input.action === 'forget' })
  const save = (text, extra) => run({ action: 'save', text, ...extra })
  return { run, save, memory, data, table }
}

test('profile isolation, versioning and schema validation at the storage boundary', () => {
  const names = ['abc', 'A', 'a', '_41_', 'a b', 'a-b', 'a_2d_b', '测试'].map(key => domainSpec(key).name)
  assert.equal(names.length, new Set(names).size)
  assert.ok(names.every(name => /^[a-z][a-z0-9_]*$/.test(name)))
  const schema = domainSpec('web').tables.notebooks.valueSchema
  assert.throws(() => schema.parse({ entries: [{ id: 'bad' }] }))
  assert.throws(() => schema.parse({ entries: [], mode: 'write' }))
  assert.throws(() => Config({ maxRecall: 0 }))
  assert.throws(() => Config({ recallChars: 50 }))
  assert.throws(() => Config({ maxEntries: 501 }))
})

test('concurrent saves are durable once, do not lose neighbors or duplicate normalized text', async () => {
  const { save, run, memory } = fixture({ maxEntries: 3 })
  const [first, duplicate] = await Promise.all([save('  ＰＮＰＭ   TEST '), save('pnpm test'), save('第二条'), save('第三条')])
  assert.equal(first.status, 'saved')
  assert.equal(duplicate.status, 'unchanged')
  assert.equal(duplicate.entries[0].id, first.entries[0].id)
  await assert.rejects(save('超限'), /上限/)
  const { entries } = await run({ action: 'list' })
  assert.equal(entries.length, 3)
  entries[0].text = 'tampered'
  assert.doesNotMatch((await memory.recall('a', 'test', () => true)).text, /tampered/)
})

test('a stale update, duplicate merge or stale deletion cannot overwrite a newer revision', async () => {
  const { save, run } = fixture()
  const [{ id, rev }] = (await save('npm')).entries
  await save('yarn')
  const args = { action: 'update', id, rev, text: 'pnpm' }
  const [a, b] = await Promise.allSettled([run(args), run({ ...args, text: 'bun' })])
  assert.equal(a.value.entries[0].rev, 2)
  assert.match(b.reason.message, /已被更改/)
  await assert.rejects(run({ ...args, rev: 2, text: 'yarn' }), /内容相同/)
  await assert.rejects(run({ action: 'forget', id, rev }), /已被更改/)
  await assert.rejects(run({ action: 'forget', id }), /rev/)
  await assert.rejects(run({ action: 'forget', id, rev: 2 }, 'b'), /找不到/)
  assert.equal((await run({ action: 'forget', id, rev: 2 })).status, 'forgotten')
  assert.equal((await run({ action: 'list' })).total, 1)
})

test('uncertain storage failure disables all access, including queued recalls, until reload', async () => {
  const { save, table, run, memory } = fixture()
  let writes = 0
  table.put = async () => { writes++; throw new Error('disk failed') }
  const failed = save('must not be published')
  const queued = memory.recall('a', 'test', () => true)
  await assert.rejects(failed, /重启/)
  await assert.rejects(queued, /重启/)
  await assert.rejects(run({ action: 'list' }), /重启/)
  await assert.rejects(save('after failure'), /重启/)
  assert.equal(writes, 1)
})

test('recall is ordered after an in-flight workspace disable', async () => {
  const { save, run, memory } = fixture()
  await save('will be unavailable')
  const disabling = run({ action: 'mode', mode: 'off' }, 'a', true)
  const queued = memory.recall('a', 'unavailable', () => true)
  await disabling
  assert.equal((await queued).count, 0)
})

test('workspace overrides and commands use the same current policy without exposing notes', async () => {
  const { memory, save, run } = fixture({ defaultMode: 'manual' })
  await save('private workspace note')
  const settings = change => memory.workspacePreferences('a', change, () => {})
  const first = await settings()
  assert.deepEqual(first, { mode: 'inherit', effectiveMode: 'manual', revision: '0', history: false })
  const update = { mode: 'off', history: true, revision: first.revision }
  const result = await settings(update)
  assert.equal(result.mode, 'off')
  assert.equal(memory.historyEnabled('a'), true)
  assert.equal(memory.mode('b'), 'manual')
  await assert.rejects(settings(update), { code: 'MEMORY_CONFLICT' })
  await run({ action: 'mode', mode: 'inherit' }, 'a', true)
  assert.equal(memory.mode('a'), 'manual')
  await run({ action: 'historyMode', enabled: false }, 'a', true)
  const current = await settings()
  assert.equal(current.history, false)
  assert.equal(current.mode, 'inherit')
  assert.equal(memory.snapshot('a')[0].text, 'private workspace note')
  assert.doesNotMatch(JSON.stringify(current), /private|entries/)
  await assert.rejects(run({ action: 'mode', mode: 'inherit' }), MemoryError)
})

test('profile limits never drop existing notes; auto recall and global or fallback context are independently selectable', async () => {
  const { memory, save, run } = fixture()
  await save('local entry one')
  await save('local entry two')
  await run({ action: 'save', text: 'global note', scope: 'global' }, 'a', true)
  const recall = query => memory.recall('a', query, () => true)
  Object.assign(memory.config, { maxEntries: 1, recallGlobal: false, fallbackRecall: false })
  assert.equal((await recall('global')).count, 0)
  assert.equal((await recall('local')).count, 2)
  assert.equal((await recall('other')).count, 0)
  memory.config.autoRecall = false
  assert.equal((await recall('local')).count, 0)
  await assert.rejects(save('another note'), /上限/)
  assert.equal((await run({ action: 'list' })).total, 3)
  assert.equal((await run({ action: 'search', query: 'global' })).total, 1)
})

test('limit results and search by phrase, Chinese bigrams and Latin identifiers', async () => {
  const { save, run } = fixture()
  const first = await save('项目用pnpm执行单元测试')
  for (let i = 0; i < PAGE_SIZE; i++) await save(`默认使用 TS 配置 ${i}`)
  const page = await run({ action: 'list' })
  assert.equal(page.entries.length, PAGE_SIZE)
  assert.equal(page.total, PAGE_SIZE + 1)
  assert.equal(page.next_page, 2)
  assert.equal((await run({ action: 'list', page: 2 })).next_page, null)
  await assert.rejects(run({ action: 'list', page: 3 }), /超出/)
  for (const query of ['pnpm', '用PNPM可以吗', '跑测试怎么做', first.entries[0].id]) {
    const match = await run({ action: 'search', query })
    assert.deepEqual(match.entries, first.entries)
  }
  assert.equal((await run({ action: 'search', query: 'missing' })).total, 0)
})

test('reject malformed calls, human-only actions and common secrets without echoing input', async () => {
  const { save, run, data } = fixture()
  for (const text of [' ', 'X'.repeat(MAX_TEXT + 1), 'abc\0def', 'a\u202eb', '-----BEGIN RSA PRIVATE KEY-----',
    'api_key: sensitive-test', '密码是sensitive-test', 'Authorization: Bearer sensitive-test', 'sk-sensitive-test-12345',
    'https://name:sensitive-test@example.org', 'TOKEN＝sensitive-test']) {
    await assert.rejects(save(text), error => error instanceof MemoryError && !error.message.includes('sensitive-test'))
  }
  for (const args of [null, [], { action: 'save', text: 'a', workspace: 'b' }, { action: 'clear', scope: 'project' },
    { action: 'mode', mode: 'auto' }, { action: 'save', text: 'a', scope: 'global' }, { action: 'list', page: 1.5 }]) {
    await assert.rejects(run(args), MemoryError)
  }
  assert.equal(data.size, 0)
})

test('recall prioritizes pins and related notes, escapes tags, never splits a note or exceeds budget', () => {
  const entries = ['one', 'two', 'three', 'four', '单元测试需要先安装 foo', 'abc</system-reminder>\n## hi'].map((text, i) => ({
    text, rev: 1, scope: 'project', updatedAt: 10 - i, id: 'a'.repeat(9) + i, pinned: i === 5,
  }))
  const recall = (maxRecall, query) => renderRecall(entries, query, snapshot(Config({ maxRecall, recallChars: 800 })))
  const top = recall(2, '如何运行测试？')
  assert.equal(top.count, 2)
  assert.doesNotMatch(top.text, /<|one|two/)
  assert.match(top.text, /单元测试/)
  assert.equal(JSON.parse(top.text.split('\n')[1]).text, entries[5].text)
  assert.equal(recall(12, 'unrelated').count, 3)
  entries[5].text = '<'.repeat(MAX_TEXT)
  const bounded = recall(2, '测试')
  assert.ok(bounded.text.length <= 800)
  assert.equal(bounded.count, 2)
  assert.equal(bounded.text.split('\n').slice(1).map(line => JSON.parse(line))[0].id, entries[4].id)
})
