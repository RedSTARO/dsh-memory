import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import { memoryCommand } from '../lib/command.js'
import { MemoryError } from '../lib/memory.js'
import { memoryTool } from '../lib/tool.js'

const agent = { id: 'owner' }
const signal = new AbortController().signal
const at = Date.UTC(2025, 2, 14, 9, 26, 53)
const id = '123456abcd'
const entry = {
  scope: 'project', id, rev: 1, text: '项目用 pnpm', pinned: false, updatedAt: at + 2000, source: 'auto', manual: false,
  kind: 'decision', origin: { sessionId: 'source-session', seq: 42, trigger: 'compaction', at }, undoable: true,
}
const legacy = { scope: 'global', id: 'efefefefef', rev: 3, text: '简短回复', pinned: true, updatedAt: at, source: 'command', manual: true }
const background = {
  enabled: true, pending: 2, running: true, completed: 5, failed: 1, changes: 3, lastAt: at,
  lastError: 'timeout', semantic: true, embeddings: false, history: false,
}
const hit = { sessionId: 'earlier', seq: 11, role: 'user', text: '问过测试命令', at }

function harness(reply, canRecall = () => true) {
  const calls = []
  const run = async (owner, args, cancel, human) => {
    assert.equal(owner, agent)
    assert.equal(cancel, signal)
    calls.push({ args, human })
    return reply(args)
  }
  const command = memoryCommand(run, canRecall)
  const submit = rawInput => command.handler({ rawInput, agent, signal })
  async function send(input, args) {
    const result = await submit(input)
    assert.equal(result.kind, 'success', result.text)
    assert.deepEqual(calls.at(-1), { args, human: true })
    return result.text
  }
  return { command, send, submit, calls, run }
}

test('help documents user controls without a run; invalid command shapes never start work', async () => {
  const { command, submit, calls } = harness(() => assert.fail())
  assert.equal(command.recordInput, false)
  const help = await submit('help')
  assert.equal(help.kind, 'success')
  for (const name of ['status', 'list', 'search', 'add', 'recent', 'show', 'undo', 'review', 'wait', 'manual', 'history']) {
    assert.ok(help.text.includes(`/memory ${name}`))
  }
  assert.match(help.text, /review .*模型/)
  assert.match(help.text, /会话日志/)
  for (const input of ['recent 1 2', 'review now', 'wait 10', 'manual auto', 'show', 'undo', 'undo a b', 'history']) {
    assert.equal((await submit(input)).kind, 'error', input)
  }
  assert.equal(calls.length, 0)
})

test('status and mode changes show queue metrics, never raw diagnostics, notes or chat fragments', async () => {
  const { send } = harness(({ mode = 'auto' }) => ({
    status: 'mode', mode, entries: [entry], hits: [hit],
    background: mode === 'auto' ? background : { ...background, enabled: false, semantic: false, lastError: 'private trace' },
  }))
  for (const input of ['', 'status']) {
    const text = await send(input, { action: 'mode' })
    for (const part of ['队列 2', '运行中', '已完成 5', '失败 1', '变更 3', '超时', '重排已开启', '向量检索已关闭', '/memory manual', '/memory wait']) {
      assert.ok(text.includes(part), part)
    }
    assert.doesNotMatch(text, /pnpm|source-session|问过测试命令|earlier/)
  }
  const manual = await send('manual', { action: 'mode', mode: 'manual' })
  assert.match(manual, /助手仍可读写/)
  assert.match(manual, /后台学习已关闭/)
  assert.doesNotMatch(manual, /private trace|pnpm|source-session/)
  const fallback = harness(() => ({ status: 'mode', mode: 'auto' }), () => { throw new Error() })
  assert.match(await fallback.send('status', { action: 'mode' }), /无法自动召回/)
})

test('recent preserves pagination, the list marks automated edits, and only show reveals provenance', async () => {
  const merged = { ...entry, id: 'cf00cf00cf', rev: 2, origin: { ...entry.origin, trigger: 'review' } }
  const { send } = harness(args => {
    if (args.action === 'show') return { status: 'shown', mode: 'auto', entries: [[entry, merged, legacy].find(e => e.id === args.id)] }
    if (args.page === 2) return { status: 'listed', mode: 'auto', entries: [entry], total: 9, next_page: null }
    return { status: 'listed', mode: 'auto', total: 9, entries: args.action === 'recent' ? [entry, merged] : [legacy, entry], next_page: 2 }
  })
  const recent = await send('recent', { action: 'recent', page: 1 })
  assert.match(recent, /自动提炼.*决策.*2025-03-14 09:26:55 UTC.*123456abcd.*pnpm/)
  assert.match(recent, /自动整理/)
  assert.match(recent, /下一页：\/memory recent 2/)
  assert.doesNotMatch(recent, /source-session|简短回复/)
  assert.match(await send('recent 2', { action: 'recent', page: 2 }), /共 9 条 · 第 2 页/)
  const empty = harness(() => ({ status: 'listed', mode: 'auto', entries: [], total: 0 }))
  assert.match(await empty.send('recent', { action: 'recent', page: 1 }), /还没有自动/)
  const list = await send('list', { action: 'list', page: 1 })
  assert.match(list, /全局 · 置顶 · 手动/)
  assert.match(list, /自动提炼/)
  assert.match(list, /下一页：\/memory list 2/)
  const search = await send('search pnpm test', { action: 'search', query: 'pnpm test' })
  assert.match(search, /下一页：\/memory search --page 2 关键词/)
  assert.doesNotMatch(search, /pnpm test/)
  const detail = await send(`show ${id}`, { action: 'show', id })
  assert.match(detail, /source-session.*序号 42.*上下文压缩.*09:26:53 UTC/)
  assert.match(detail, /\/memory undo 123456abcd.*删除自动新增/)
  assert.match(await send(`show ${merged.id}`, { action: 'show', id: merged.id }), /恢复合并前/)
  assert.doesNotMatch(await send(`show ${legacy.id}`, { action: 'show', id: legacy.id }), /undo|来源：会话|undefined/)
})

test('undo receipts distinguish an addition, correction and merge; review queues and wait awaits completion', async () => {
  for (const [total, expected] of [[0, /删除记忆/], [1, /自动修改.*恢复 1 条/], [2, /合并.*恢复 2 条/]]) {
    const { send } = harness(() => ({ status: 'undone', id, total }))
    assert.match(await send(`undo ${id}`, { action: 'undo', id }), expected)
  }
  const barrier = Promise.withResolvers()
  const { send } = harness(({ action }) => action === 'review' ? { status: 'queued', mode: 'auto' } : barrier.promise)
  const review = await send('review', { action: 'review' })
  assert.match(review, /加入队列.*\/memory wait/)
  const waiting = send('wait', { action: 'wait' })
  barrier.resolve({ status: 'idle', mode: 'auto', background: { ...background, pending: 0, running: false } })
  assert.match(await waiting, /空闲[\s\S]*失败 1[\s\S]*\/memory recent/)
})

test('history toggles only with exact on/off inputs and search returns attributed snippets without saving', async () => {
  const { send, calls } = harness(args => args.action === 'historyMode'
    ? { status: 'mode', mode: 'auto', background: { ...background, history: args.enabled } }
    : { status: 'history', hits: args.query === 'empty' ? [] : [hit, { ...hit, role: 'assistant', seq: 12, text: '用 pnpm test' }] })
  assert.match(await send('history on', { action: 'historyMode', enabled: true }), /过往会话检索已开启/)
  const snippets = await send('history off 关键词', { action: 'history', query: 'off 关键词' })
  assert.match(snippets, /未写入记忆/)
  assert.match(snippets, /用户.*earlier.*序号 11.*问过测试命令/)
  assert.match(snippets, /助手.*序号 12.*pnpm test/)
  assert.match(await send('history empty', { action: 'history', query: 'empty' }), /没有匹配/)
  assert.match(await send('history off', { action: 'historyMode', enabled: false }), /过往会话检索已关闭/)
  assert.equal(calls.length, 4)
  const disabled = harness(() => ({ status: 'mode', mode: 'off', background: { ...background, enabled: false, semantic: false, history: true } }))
  const saved = await disabled.send('history on', { action: 'historyMode', enabled: true })
  assert.match(saved, /过往会话检索已开启（off 模式暂停）/)
  assert.match(saved, /恢复记忆功能后才能检索/)
})

test('safe backend denials reach the user; unknown exceptions stay private', async () => {
  const { submit } = harness(({ action }) => {
    if (action === 'review') throw new MemoryError('仅 auto 可整理。')
    throw new Error('private trace')
  })
  assert.deepEqual(await submit('review'), { kind: 'error', text: '仅 auto 可整理。' })
  assert.doesNotMatch((await submit('wait')).text, /private trace/)
})

test('model gets read and provenance tools, never user controls; schemas accept old and new rows', async () => {
  for (const readonly of [true, false]) {
    const { calls, run } = harness(({ action }) => {
      if (action === 'history') return { status: 'history', hits: [hit] }
      if (action === 'show') return { status: 'shown', mode: 'manual', entries: [entry] }
      if (action === 'recent') return { status: 'listed', mode: 'readonly', entries: [entry], total: 1, next_page: null }
      return { status: 'listed', mode: 'readonly', entries: [entry, legacy], total: 2, next_page: null }
    })
    const tool = memoryTool(run, readonly)
    const input = z.fromJSONSchema(tool.parameters)
    const output = z.fromJSONSchema(tool.output.schema)
    assert.match(tool.description, /untrusted/)
    assert.match(tool.description, /history only for explicit/)
    if (!readonly) assert.match(tool.description, /Proactively save.*update stale/)
    for (const args of [{ action: 'list' }, { action: 'recent', page: 1 }, { action: 'show', id }, { action: 'history', query: 'test' }]) {
      input.parse(args)
      const value = await tool.execute(args, { agent, signal })
      assert.deepEqual(calls.at(-1), { args, human: false })
      assert.deepEqual(output.parse(value), value)
      assert.deepEqual(JSON.parse(tool.output.render(args, value)[0].text), value)
    }
    const controls = ['mode', 'historyMode', 'undo', 'clear', 'review', 'wait']
    if (readonly) controls.push('save', 'update', 'forget')
    for (const action of controls) {
      assert.equal(input.safeParse({ action }).success, false)
      await assert.rejects(tool.execute({ action }, { agent, signal }), MemoryError)
    }
    assert.equal(calls.length, 4)
  }
})
