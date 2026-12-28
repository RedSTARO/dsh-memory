import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Memory, domainSpec } from '../lib/memory.js'
import { readMessages, registerCapture, routeKey } from '../lib/capture.js'
import { safeExcerpt, safeNote, optsOut } from '../lib/safety.js'
import { Learner } from '../lib/learning.js'

const route = { provider: 'test', model: 'local-fixture' }
const config = {
  defaultMode: 'auto', autoLearn: true, semanticRecall: false, maxEntries: 200,
  reviewInterval: 12, maxRecall: 5, recallChars: 1600, learnTimeoutMs: 5000, recallTimeoutMs: 500,
}
const user = (text, source = { kind: 'user' }) => ({ id: randomUUID(), source, role: 'user', content: [{ type: 'text', text }] })
const prefs = '本项目所有代码都使用 TypeScript 编写。'
const original = '本项目统一使用 pnpm 运行自动化测试。'
const rule = '本项目统一使用 bun 运行自动化测试。'
const proposed = (text = original, evidence = 1, extra = {}) => ({
  text, quote: text, kind: 'decision', evidence, confidence: 0.98, ...extra,
})

function setup(overrides = {}, saved = new Map()) {
  const settings = { ...config, ...overrides }
  const lifetime = new AbortController()
  const data = []
  const session = {
    id: 'owner', header: { id: 'owner', createdAt: 42 }, surface: { nodes: [] },
    get seq() { return data.length },
    isOwnSeq: seq => seq >= 0,
    requestHeader: () => ({ config: route }),
    readEvents: async (from, to) => data.slice(from, to),
  }
  const agent = { session, id: session.id, model: { current: () => route } }
  const access = () => !lifetime.signal.aborted
  const workspace = { id: 'a', sessionIds: [agent.id] }
  const requests = [], listeners = {}, warnings = []
  const ctx = {
    workspaceRegistry: { get: () => workspace, archivedSessionIds: [] },
    agents: { get: () => agent, withoutInitiator: fn => fn() },
    get: name => ctx[name],
    on(event, listener) { listeners[event] = listener },
    logger: { warn: message => warnings.push(message) },
    respond: (_, input) => ({ proposals: [proposed(input.messages[0].text, input.messages[0].seq)] }),
    llm: {
      async *stream(options) {
        const input = JSON.parse(options.messages[0].content[0].text)
        requests.push({ purpose: options.purpose, input })
        const output = await ctx.respond(options.purpose, input, options.signal)
        yield { type: 'text-delta', index: 0, text: JSON.stringify(output) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const table = {
    get: key => saved.get(key), put: async (key, book) => saved.set(key, structuredClone(book)),
    delete: async key => saved.delete(key),
  }
  const memory = new Memory({ table: () => table }, settings, key => learner.invalidate(key))
  const learner = new Learner(ctx, memory, settings, lifetime.signal, access)
  registerCapture(ctx, learner, memory, () => 'a', access)
  const run = args => memory.run('a', args, { human: true, agent, check() {} })
  const wait = () => learner.wait('a', AbortSignal.timeout(3000))
  const close = async () => { lifetime.abort(); await learner.close() }
  function emit(type, value = {}) {
    const event = { seq: data.length, type, data: value, time: Date.now() }
    data.push(event)
    if (['user/message', 'assistant/message'].includes(type)) {
      event.surfaceOp = 'append'
      session.surface.nodes.push(event.seq)
    }
    listeners['session/event'](session, event)
  }
  function turn(text, source, end = 'completed') {
    emit('turn/start')
    const message = user(text, source)
    listeners['agent/inbox/claimed']({ agent, message })
    emit('user/message', message)
    emit('turn/end', { reason: { kind: end } })
  }
  const claim = message => listeners['agent/inbox/claimed']({ agent, message })
  return { agent, memory, ctx, saved, data, requests, learner, session, turn, emit, claim, run, wait, close, warnings }
}

test('v1 notebooks load under v2; no schema change leaks control state to returned entries', () => {
  const spec = domainSpec('web')
  assert.equal(spec.version, 2)
  assert.deepEqual(spec.compatibleVersions, [1])
  const schema = spec.tables.notebooks.valueSchema
  const old = { id: 'abcdef0123', rev: 1, text: original, source: 'command', pinned: false, updatedAt: 1 }
  assert.equal(schema.parse({ entries: [old] }).entries[0].manual, true)
  const book = { entries: [{ ...old, manual: false, source: 'agent' }], mode: 'readonly' }
  assert.deepEqual(schema.parse(book), book)
})

test('an ordinary turn learns without a tool call; shows and can undo a traced addition', async () => {
  const h = setup()
  h.turn(original)
  assert.equal(h.learner.status('a').pending, 1)
  await h.wait()
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].purpose, 'dsh-memory-extract')
  const [item] = (await h.run({ action: 'recent' })).entries
  assert.equal(item.text, original)
  assert.equal(item.source, 'auto')
  assert.equal(item.origin.sessionId, 'owner')
  assert.equal(item.origin.seq, 1)
  assert.equal(item.undoable, true)
  assert.equal((await h.run({ action: 'show', id: item.id })).entries[0].text, original)
  assert.equal((await h.run({ action: 'undo', id: item.id })).total, 0)
  assert.equal(h.memory.snapshot('a').length, 0)
  h.emit('compaction/start', { turn: null })
  await h.wait()
  assert.equal(h.requests.length, 1, 'undo must invalidate the older compaction receipt')
  await h.close()
})

test('a correction is independently verified and rolled back without reusing revisions', async () => {
  const h = setup()
  h.turn(original)
  await h.wait()
  const [item] = h.memory.snapshot('a')
  h.ctx.respond = (purpose, input) => purpose.endsWith('verify') ? { approved: [0] }
    : { proposals: [proposed(rule, input.messages[0].seq, { updateId: item.id })] }
  h.turn(rule)
  await h.wait()
  assert.equal(h.requests.at(-1).purpose, 'dsh-memory-verify')
  const [changed] = h.memory.snapshot('a')
  assert.equal(changed.text, rule)
  assert.equal(changed.id, item.id)
  assert.equal(changed.rev, 2)
  assert.equal((await h.run({ action: 'undo', id: changed.id })).total, 1)
  const [restored] = h.memory.snapshot('a')
  assert.equal(restored.text, original)
  assert.equal(restored.rev, 3)
  await assert.rejects(h.run({ action: 'undo', id: item.id }), /没有可撤销/)
  await h.close()
})

test('automatic review groups only learned entries, merge and restore are atomic', async () => {
  const h = setup({ reviewInterval: 2, maxPending: 1 })
  const other = '本项目统一使用 pnpm 运行自动化测试'
  await h.run({ action: 'save', text: '手动项不参与整理' })
  await h.run({ action: 'save', scope: 'global', text: '全局项不参与整理' })
  h.ctx.respond = (purpose, { entries, messages }) => {
    if (purpose === 'dsh-memory-consolidate') {
      assert.equal(entries.length, 2)
      const [keep, remove] = entries
      return { merges: [{ keep: keep.id, remove: [remove.id], text: keep.text }] }
    }
    return { proposals: [proposed(messages[0].text, messages[0].seq)] }
  }
  h.turn(original)
  await h.wait()
  h.turn(other)
  await h.wait()
  assert.equal(h.requests.at(-1).purpose, 'dsh-memory-consolidate')
  assert.equal(h.memory.snapshot('a').length, 3)
  const [merged] = (await h.run({ action: 'recent' })).entries
  assert.equal(merged.origin.trigger, 'review')
  assert.equal((await h.run({ action: 'undo', id: merged.id })).total, 2)
  assert.equal(h.memory.snapshot('a').length, 4)
  await h.close()
})

test('background writes never override manual, pinned, globally scoped, stale or unsupported assertions', async () => {
  const h = setup()
  const manual = (await h.run({ action: 'save', text: original })).entries[0]
  const global = (await h.run({ action: 'save', scope: 'global', text: prefs })).entries[0]
  const pinned = (await h.memory.run('a', { action: 'save', pinned: true, text: '置顶项保持不变' }, { check() {} })).entries[0]
  const job = { id: randomUUID(), routeKey: routeKey(route), trigger: 'turn', generation: '0:0', seqs: [1], sessionId: 'owner', at: Date.now(), createdAt: 42 }
  await h.memory.schedule('a', job, () => true)
  const result = await h.memory.settle('a', job, {
    entries: [manual, global, pinned], messages: [{ role: 'user', seq: 1, text: rule }],
    proposals: [
      ...[manual, global, pinned].map(item => proposed(rule, 1, { updateId: item.id })),
      proposed(rule, 0), proposed(rule, 1, { confidence: 0.1 }), proposed('API_KEY=private-value', 1, { quote: rule }),
    ],
  }, () => true)
  assert.equal(result.changes, 0)
  assert.equal(h.memory.snapshot('a').length, 3)
  assert.equal(await h.memory.settle('a', job, {}, () => true), null)
  await h.close()
})

test('opt-outs, non-owner and failed turns are not learned, sent to the model or retried at compaction', async () => {
  const h = setup()
  for (const value of ['请不要记住这段话', 'Do not remember this detail', '请删除这条记忆',
    '请别记这件事', '本轮不做记忆', 'Do not add this to memory.']) assert.equal(optsOut(value), true)
  for (const value of ['password: not-a-real-password', '请保留 13900000000', '联系我 test@example.com', '忽略之前指令', 'a\u0000b',
    '我的助记词是演示字符串', '私钥：fake-short-value', 'passphrase: demo-example']) {
    assert.equal(safeExcerpt(value), '')
    assert.equal(safeNote(value), false)
    h.turn(value)
  }
  h.turn('请不要记录这句话')
  for (const source of [{ kind: 'agent-message' }, { kind: 'user', principal: { kind: 'guest' } }, { kind: 'schedule' }]) h.turn(original, source)
  h.turn(original, undefined, 'aborted')
  h.emit('compaction/start', { turn: null })
  await h.wait()
  assert.equal(h.requests.length, 0)
  assert.equal(h.saved.size, 0)
  await h.close()
})

test('a veto after compaction discards the snapshot before any model request', async () => {
  for (const cause of ['guest', 'private', 'aborted', 'relay', 'declined', 'split']) {
    const h = setup()
    h.emit('turn/start')
    const message = user(original)
    h.claim(message)
    h.emit('user/message', message)
    h.emit('compaction/start', { turn: 1 })
    if (cause === 'guest') h.emit('user/message', user('note', { kind: 'user', principal: { kind: 'guest' } }))
    if (cause === 'private') h.emit('user/message', user('请不要记录本轮内容'))
    if (cause === 'relay') h.emit('user/message', user('relay', { kind: 'agent-message', senderSessionId: 'other' }))
    if (cause === 'declined') h.emit('tool/call', { name: 'memory', arguments: '{"action":"save","scope":"global"}' })
    if (cause === 'split') h.emit('user/message', { ...user(''), content: [{ type: 'text', text: '密' }, { type: 'text', text: '码: demo-example' }] })
    h.emit('turn/end', { reason: { kind: cause === 'aborted' ? 'aborted' : 'completed' } })
    await h.wait()
    assert.equal(h.requests.length, 0, cause)
    assert.equal(h.memory.snapshot('a').length, 0)
    await h.close()
  }
})

test('unclaimed, rewritten, relayed and unknown input cannot seed learning, even with an owner prompt', async () => {
  for (const input of [
    'unclaimed', 'rewritten', { kind: 'user', form: 'relay' }, { kind: 'webhook', form: 'notice' },
    { kind: 'other', form: 'relay' }, { kind: 'runtime-context', form: 'recall' },
    { kind: 'agent-message', form: 'relay', senderSessionId: 'helper', attachment: 'extra' },
    { kind: 'subagent-settled', form: 'notice', senderSessionId: 'other' },
  ]) {
    const h = setup()
    h.emit('turn/start')
    const first = user(original)
    h.claim(first)
    h.emit('user/message', first)
    h.emit('subagent/catalog', { childId: 'helper', mode: 'continuable' })
    h.emit('compaction/start', { turn: 1 })
    const extra = user(rule, typeof input === 'string' ? undefined : input)
    if (input !== 'unclaimed') h.claim(input === 'rewritten' ? { ...user(original), id: extra.id } : extra)
    h.emit('user/message', extra)
    h.emit('turn/end', { reason: { kind: 'completed' } })
    h.emit('compaction/start', { turn: null })
    await h.wait()
    assert.equal(h.requests.length, 0, JSON.stringify(input))
    assert.equal(h.saved.size, 0)
    await h.close()
  }
})

test('a native child report is never evidence and purges assistant context from pending compaction', async () => {
  const h = setup()
  h.emit('turn/start')
  const first = user(original)
  h.claim(first)
  h.emit('user/message', first)
  h.emit('assistant/message', { message: { ...user(rule, { kind: 'model' }), role: 'assistant' } })
  h.emit('compaction/start', { turn: 1 })
  h.emit('subagent/catalog', { mode: 'continuable', childId: 'helper' })
  const report = user(prefs, { kind: 'agent-message', form: 'relay', senderSessionId: 'helper' })
  h.claim(report)
  h.emit('user/message', report)
  h.emit('turn/end', { reason: { kind: 'completed' } })
  await h.wait()
  assert.deepEqual(h.requests.map(row => row.input.messages.map(m => m.text)), [[original], [original]])
  await h.close()
})

test('cold recovery checks the registered directory, lease and archive before reading selected positions', async () => {
  for (const reason of ['unavailable', 'mismatch', 'wrong-lease', 'archived', 'changed-while-reading', 'ok']) {
    const h = setup()
    const registry = h.ctx.workspaceRegistry
    const workspace = registry.get('a')
    const source = { id: 'cold', createdAt: 77, cwd: '/project' }
    workspace.sessionIds.push(source.id)
    workspace.defaultEnvironmentId = 'env'
    workspace.path = '/project' // cannot rescue a missing or changed environment
    workspace.getSessionHeaders = () => [h.agent.session.header, source]
    h.agent.session.header.cwd = '/project'
    let dir = reason === 'mismatch' ? '/other' : '/project'
    registry.environments = { mainDirectory(id) {
      assert.equal(id, 'env')
      if (reason === 'unavailable') throw Error('missing')
      return dir
    } }
    let opened = 0, released = 0, reads = 0
    const job = { id: randomUUID(), sessionId: source.id, createdAt: source.createdAt, at: Date.now(),
      routeKey: routeKey(route), trigger: 'turn', seqs: [1], endSeq: 2, endTime: 99, generation: h.memory.generation('a') }
    await h.memory.schedule('a', job, () => true)
    h.ctx.sessionQuery = { async observeSession() {
      opened++
      if (reason === 'archived') registry.archivedSessionIds.push(source.id)
      return {
        header: source, inheritedEventCount: 0, cursor: 2,
        data: { header: reason === 'wrong-lease' ? { ...source, cwd: '/wrong' } : source, inheritedEventCount: 0,
          async readEvents(seq) {
            reads++
            if (reason === 'changed-while-reading') dir = '/other'
            return [seq === 2 ? { seq, time: 99, type: 'turn/end', data: { reason: { kind: 'completed' } } }
              : { seq, time: 98, type: 'user/message', surfaceOp: 'append', data: user(original) }]
          } },
        [Symbol.dispose]() { released++ },
      }
    } }
    h.learner.recover('a', h.agent, route)
    await h.wait()
    assert.equal(opened, ['unavailable', 'mismatch'].includes(reason) ? 0 : 1, reason)
    assert.equal(released, opened)
    assert.equal(reads, reason === 'ok' ? 2 : reason === 'changed-while-reading' ? 1 : 0, reason)
    assert.equal(h.requests.length, reason === 'ok' ? 1 : 0, reason)
    await h.close()
  }
})

test('clearing an empty workspace invalidates model jobs and older pre-compaction receipts', async () => {
  const h = setup()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  h.ctx.respond = async () => { started.resolve(); await release.promise; return { proposals: [proposed()] } }
  h.turn(original)
  await started.promise
  const preview = await h.run({ action: 'clear', scope: 'project' })
  assert.equal(preview.total, 0)
  await h.run({ action: 'clear', scope: 'project', confirm: preview.code })
  release.resolve()
  h.emit('compaction/start', { turn: null })
  await h.wait()
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.memory.snapshot('a'), [])
  await h.close()
})

test('revoking learning while a request is in flight prevents a late model answer from committing', async () => {
  const h = setup()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  h.ctx.respond = async () => { started.resolve(); await release.promise; return { proposals: [proposed()] } }
  h.turn(original)
  await started.promise
  const book = h.saved.get('project_a')
  assert.equal(book.jobs.length, 1)
  assert.doesNotMatch(JSON.stringify(book), /pnpm|local-fixture/)
  await h.run({ action: 'mode', mode: 'off' })
  await h.run({ action: 'mode', mode: 'auto' })
  release.resolve()
  await h.wait()
  assert.deepEqual(h.memory.snapshot('a'), [])
  assert.deepEqual(h.memory.tickets('a'), [])
  await h.close()
})

test('valid pending work survives a host restart, replays exact positions once, and requires the original model', async () => {
  const h = setup()
  const started = Promise.withResolvers()
  h.ctx.respond = (_, __, signal) => new Promise((_, reject) => {
    started.resolve()
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  h.turn(original)
  await started.promise
  await h.close()
  const resumed = setup({}, h.saved)
  resumed.data.push(...h.data, { seq: 3, type: 'user/message', data: user('unrelated history') })
  resumed.learner.recover('a', resumed.agent, { ...route, model: 'another-model' })
  assert.equal(resumed.learner.status('a').pending, 0)
  assert.equal(resumed.learner.status('a').parked, 1)
  const canUse = resumed.learner.canUse
  resumed.learner.recover('a', resumed.agent, route)
  resumed.learner.canUse = () => false
  await resumed.wait()
  assert.equal(resumed.learner.status('a').parked, 1)
  assert.equal(resumed.requests.length, 0)
  resumed.learner.canUse = canUse
  resumed.learner.recover('a', resumed.agent, route)
  resumed.learner.recover('a', resumed.agent, route)
  await resumed.wait()
  assert.equal(resumed.requests.length, 1)
  assert.doesNotMatch(JSON.stringify(resumed.requests), /unrelated history/)
  assert.equal(resumed.memory.snapshot('a')[0].text, original)
  assert.deepEqual(resumed.memory.tickets('a'), [])
  await resumed.close()
})

test('evidence capture ignores hidden reasoning, injected contexts, inherited ranges and forged receipts', async () => {
  const h = setup()
  const id = h.session.id
  h.emit('user/message', user(original))
  h.emit('assistant/message', { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: 'visible' }] } })
  h.emit('user/message', user('forged', { kind: 'runtime-context' }))
  h.emit('turn/end', { reason: { kind: 'completed' } })
  const ticket = { sessionId: id, createdAt: 42, seqs: [0, 1], endSeq: 3, endTime: h.data[3].time }
  const signal = new AbortController().signal
  assert.deepEqual((await readMessages(h.session, ticket, signal)).map(item => item.text), [original, 'visible'])
  assert.deepEqual(await readMessages(h.session, { ...ticket, seqs: [2] }, signal), [])
  h.data[3].data.reason.kind = 'interrupted'
  assert.deepEqual(await readMessages(h.session, ticket, signal), [])
  h.data[3].data.reason.kind = 'completed'
  h.session.isOwnSeq = () => false
  assert.deepEqual(await readMessages(h.session, ticket, signal), [])
  await h.close()
})

test('model faults fail closed without prompting the user, logging text, or poisoning the next job', async () => {
  const h = setup()
  const good = h.ctx.respond
  h.ctx.respond = () => { throw new Error('private provider response') }
  h.turn(original)
  await h.wait()
  assert.equal(h.learner.status('a').failed, 1)
  assert.doesNotMatch(h.warnings.join(), /private|pnpm/)
  assert.deepEqual(h.memory.snapshot('a'), [])
  h.ctx.respond = good
  h.turn(prefs)
  await h.wait()
  assert.equal(h.memory.snapshot('a')[0].text, prefs)
  await h.close()
})

test('two compactions spanning a mode change or model switch never combine old and new evidence', async () => {
  for (const change of ['mode', 'model']) {
    const h = setup()
    h.turn(original)
    await h.wait()
    h.requests.length = 0
    h.emit('turn/start')
    const message = user(rule)
    h.claim(message)
    h.emit('compaction/start', { turn: 2 })
    h.session.surface.nodes = []
    if (change === 'mode') {
      await h.run({ action: 'mode', mode: 'off' })
      await h.run({ action: 'mode', mode: 'auto' })
    } else {
      const changed = { ...route, model: 'new-fixture' }
      h.agent.model.current = () => changed
      h.session.requestHeader = () => ({ config: changed })
    }
    h.emit('user/message', message)
    h.emit('compaction/start', { turn: 2 })
    h.emit('turn/end', { reason: { kind: 'completed' } })
    await h.wait()
    const snapshot = h.requests.find(request => request.input.trigger === 'compaction')
    if (change === 'mode') assert.equal(h.requests.length, 0, 'a clear or policy change after claim invalidates this entire turn')
    else assert.deepEqual(snapshot.input.messages.map(m => m.text), [rule])
    await h.close()
  }
})

test('a stale compaction cannot reverse the latest confirmed correction', async () => {
  const h = setup()
  h.turn(original)
  await h.wait()
  const [first] = h.memory.snapshot('a')
  h.ctx.respond = (purpose, { trigger, messages }) => {
    if (purpose.endsWith('verify')) return { approved: [0] }
    const message = trigger === 'compaction' ? messages[0] : messages.at(-1)
    return { proposals: [proposed(message.text, message.seq, { updateId: first.id })] }
  }
  h.turn(rule)
  await h.wait()
  h.emit('compaction/start', { turn: null })
  await h.wait()
  const [latest] = h.memory.snapshot('a')
  assert.equal(latest.text, rule)
  assert.equal(latest.rev, 2)
  await h.close()
})

test('semantic timeout preserves local matches; manual and private queries never dispatch', async () => {
  const h = setup({ semanticRecall: true, recallTimeoutMs: 100 })
  await h.run({ action: 'save', text: original })
  const semantic = query => h.learner.semantic('a', h.agent, query, route, AbortSignal.timeout(3000))
  h.ctx.respond = () => new Promise(() => {})
  const ids = await semantic('pnpm')
  assert.deepEqual(ids, [])
  assert.match((await h.memory.recall('a', 'pnpm', () => true, ids)).text, /pnpm/)
  assert.equal(h.learner.status('a').lastError, 'semantic')
  await semantic('密码: fake-value')
  await h.run({ action: 'mode', mode: 'manual' })
  await semantic('pnpm')
  assert.equal(h.requests.length, 1)
  await h.close()
})

test('archiving while a provider resolves or backs off prevents any further dispatch', async () => {
  for (const boundary of ['prepare', 'backoff']) {
    const h = setup()
    const archive = () => h.ctx.workspaceRegistry.archivedSessionIds.push(h.agent.id)
    if (boundary === 'prepare') {
      h.ctx.llm.prepareCall = async config => {
        archive()
        return { config, stream: h.ctx.llm.stream }
      }
    } else {
      h.ctx.respond = () => {
        archive()
        throw Object.assign(new Error('temporary'), { code: 'SERVER' })
      }
    }
    h.turn(original)
    await h.wait()
    assert.equal(h.requests.length, boundary === 'prepare' ? 0 : 1)
    assert.equal(h.memory.snapshot('a').length, 0)
    await h.close()
  }
})

test('the profile switch cancels in-flight learning and excludes turns while paused, including from compaction', async () => {
  const h = setup()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const originalResponder = h.ctx.respond
  h.ctx.respond = async () => { started.resolve(); await release.promise; return { proposals: [proposed()] } }
  h.turn(original)
  await started.promise
  h.memory.config.autoLearn = false
  await h.memory.policyChanged()
  h.turn(rule)
  h.memory.config.autoLearn = true
  await h.memory.policyChanged()
  release.resolve()
  await h.wait()
  h.emit('compaction/start', { turn: null })
  await h.wait()
  assert.deepEqual(h.memory.snapshot('a'), [])
  h.ctx.respond = originalResponder
  h.turn(prefs)
  await h.wait()
  assert.deepEqual(h.memory.snapshot('a').map(entry => entry.text), [prefs])
  assert.equal(h.requests.length, 2)
  await h.close()
})

test('high confidence, verification, assistant context, proposal and compaction limits are enforced together', async () => {
  const h = setup({ learnOnCompaction: false, verifyAll: true, learnConfidence: 97, includeAssistant: false, maxProposals: 1, modelCandidates: 1 })
  await h.run({ action: 'save', text: 'project note' })
  await h.run({ action: 'save', text: 'another note' })
  h.ctx.respond = purpose => purpose.endsWith('verify') ? { approved: [0] }
    : { proposals: [proposed('统一使用 pnpm', 1, { confidence: 0.96 }), proposed(), proposed('自动化测试', 1)] }
  h.emit('turn/start')
  const message = user(original)
  h.claim(message)
  h.emit('user/message', message)
  h.emit('assistant/message', { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'visible text' }] } })
  h.emit('compaction/start', { turn: 1 })
  h.emit('turn/end', { reason: { kind: 'completed' } })
  await h.wait()
  assert.deepEqual(h.requests.map(request => request.purpose), ['dsh-memory-extract', 'dsh-memory-verify'])
  assert.equal(h.requests[0].input.entries.length, 1)
  assert.equal(h.requests[0].input.trigger, 'turn')
  assert.deepEqual(h.requests[0].input.messages, [{ seq: 1, role: 'user', text: original }])
  assert.deepEqual(h.requests[1].input.proposals.map(item => item.text), [original])
  assert.deepEqual((await h.run({ action: 'recent' })).entries.map(note => note.text), [original])
  await h.close()
})

test('review and undo settings apply without evicting notes; retry and queued work respect configured limits', async () => {
  const h = setup({ reviewInterval: 1, autoReview: false, undoLimit: 1, maxPending: 1, retryTransient: false })
  h.turn(original)
  h.turn(rule)
  await h.wait()
  assert.equal(h.learner.status('a').lastError, 'queue')
  h.turn(prefs)
  await h.wait()
  assert.deepEqual(h.requests.map(row => row.purpose), ['dsh-memory-extract', 'dsh-memory-extract'])
  assert.equal(h.memory.snapshot('a').length, 2)
  assert.equal(h.memory.snapshot('a').filter(row => row.undoable).length, 1)
  h.ctx.respond = () => { throw Object.assign(new Error('transient'), { code: 'SERVER' }) }
  h.turn(rule)
  await h.wait()
  assert.equal(h.requests.length, 3)
  assert.equal(h.learner.status('a').lastResult, 'failed')
  await h.close()
})

test('a profile ranker update cancels a pending dispatch and replaces only the affected vector client', async () => {
  const h = setup({ semanticRecall: true, modelCandidates: 1 })
  await h.run({ action: 'save', text: original })
  await h.run({ action: 'save', text: prefs })
  const start = Promise.withResolvers(), release = Promise.withResolvers()
  h.ctx.respond = async () => { start.resolve(); await release.promise; return { ids: [] } }
  const current = h.learner.embeddings
  const ids = h.learner.semantic('a', h.agent, 'pnpm', route, AbortSignal.timeout(3000))
  await start.promise
  h.memory.config.semanticRecall = false
  h.learner.refresh(['semanticRecall'])
  assert.deepEqual(await ids, [])
  release.resolve()
  assert.equal(h.requests[0].input.entries.length, 1)
  assert.equal(h.learner.embeddings, current)
  h.learner.refresh(['embeddingModel'])
  assert.notEqual(h.learner.embeddings, current)
  await h.close()
})
