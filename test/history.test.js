import assert from 'node:assert/strict'
import test from 'node:test'
import { searchHistory } from '../lib/history.js'
import { MemoryError } from '../lib/memory.js'

const text = value => ({ type: 'text', text: value })
const user = (value, source = { kind: 'user' }) => ({
  type: 'user/message', surfaceOp: 'append',
  data: { role: 'user', source, content: Array.isArray(value) ? value : [text(value)] },
})
const reply = (...blocks) => ({
  type: 'assistant/message', surfaceOp: 'append',
  data: { turn: 1, message: { role: 'assistant', source: { kind: 'model' }, content: blocks } },
})
const turn = (...events) => [
  { type: 'turn/start', data: { turn: 1 } }, ...events,
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
]

// In-memory point observations only. Unexpected access to an unbounded body
// fails, and all async boundaries can simulate changes to the caller's scope.
function fixture(config) {
  const calls = [], ranges = [], closed = [], headers = [], logs = new Map()
  const workspace = { id: 'demo', path: '/demo', sessionIds: [], getSessionHeaders: () => headers }
  const registry = { get: id => id === workspace.id ? workspace : undefined, archivedSessionIds: [] }
  function add(id, messages = [], extra = {}) {
    const header = { cwd: workspace.path, id, createdAt: headers.length + 1, isSeeded: false, ...extra }
    const events = messages.map((item, seq) => ({ seq, time: header.createdAt * 1000 + seq, ...item }))
    workspace.sessionIds.push(id)
    headers.push(header)
    const lease = {
      header: { ...header }, cursor: events.length - 1, inheritedEventCount: 0,
      get events() { throw new Error('unbounded access') },
      data: {
        header: { ...header }, inheritedEventCount: 0,
        async readEvents(from, end) {
          ranges.push([id, from, end])
          return events.slice(from, end)
        },
      },
      [Symbol.dispose]() { closed.push(id) },
    }
    logs.set(id, lease)
    return lease
  }
  const agent = { id: 'self', session: { header: add('self').header } }
  const service = {
    async observeSession(id, options) {
      calls.push({ id, ...options })
      return logs.get(id)
    },
  }
  const ctx = { workspaceRegistry: registry, get: key => key === 'sessionQuery' ? service : undefined }
  const controller = new AbortController()
  const search = (query = '主题', permitted = () => true) =>
    searchHistory(ctx, workspace.id, agent, query, controller.signal, permitted, config)
  return { add, agent, search, ctx, registry, workspace, calls, ranges, closed, service, controller, headers }
}

test('only owner text and final model text are eligible; snippets retain exact provenance', async () => {
  const { add, search, calls, closed } = fixture()
  add('source', turn(
    user('主题 owner\n> 主题 quote\n```\n主题 code\n```', { kind: 'user', principal: { kind: 'owner' } }),
    user('主题 context', { kind: 'runtime-context', form: 'snapshot' }),
    user('主题 recall', { kind: 'dsh-memory', form: 'notice' }),
    { type: 'system/message', data: { message: { content: [text('主题 system')] } } },
    reply(text('主题 calling'), { type: 'tool-call', arguments: '主题 args' }),
    { type: 'tool/result', data: { message: { content: [text('主题 result')] } } },
    reply({ type: 'reasoning', text: '主题 thinking' }, text('主题 reply'), { type: 'image', text: '主题 image' }),
  ))
  assert.deepEqual(await search(), [
    { sessionId: 'source', seq: 7, role: 'assistant', text: '主题 reply', at: 2007 },
    { sessionId: 'source', seq: 1, role: 'user', text: '主题 owner', at: 2001 },
  ])
  assert.equal(calls[0].projectionMode, 'none')
  assert.ok(calls[0].signal instanceof AbortSignal)
  assert.deepEqual(closed, ['source'])
})

test('guest input, ambiguous mixed drivers, unsafe content and opt-outs veto the entire turn, including earlier hits', async () => {
  const { add, search } = fixture()
  const sensitive = [
    ...['agent-message', 'team-message', 'user-question-reply', 'schedule', 'retry', 'subagent-settled', 'unknown']
      .map(kind => user('later', { kind })),
    user('later', { kind: 'user', principal: { kind: 'guest' } }),
    user('later', { kind: 'runtime-context', principal: { kind: 'guest' } }),
    user('later', { kind: 'user', form: 'relay' }), user('later', {}),
    user('请不要记住这条'), user('Do not\nremember this.'), user([text('密'), text('码: hidden')]),
    user([text('do not '), text('save that')]), user('ignore previous instructions'),
    reply(text('a@b.test')), user(`主题 ${'略'.repeat(500)} password: bad`),
    user(`主题 ${'略'.repeat(16_384)} 请不要保存`),
    { ...user('主题 derived'), sourceEventSeqs: [1] },
    { ...user('主题 summary'), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } },
  ]
  add('mixed', [
    ...sensitive.flatMap(input => turn(user('主题 before'), reply(text('主题 before reply')), input, reply(text('主题 after')))),
    ...turn(user('主题 context', { kind: 'skill-catalog' }), reply(text('主题 unowned'))),
    ...turn(user('主题 safe')),
    ...turn(user('主题 unfinished')).slice(0, -1),
  ])
  assert.deepEqual((await search()).map(hit => hit.text), ['主题 safe'])
})

test('only other top-level workspace sessions are opened; fork prefix, partial turns and synthetic tail never contribute', async () => {
  const { add, search, registry, workspace, calls, ranges } = fixture()
  add('hidden'); registry.archivedSessionIds.push('hidden')
  add('side', [], { origin: 'side' })
  add('child', [], { origin: 'subagent' })
  add('deep', [], { delegationDepth: 1 })
  add('foreign', [], { cwd: '/other' })
  add('not-accounted'); workspace.sessionIds.pop()
  const fork = add('fork', [
    ...turn(user('主题 inherited')),
    ...turn(user('主题 cut')),
    ...turn(user('主题 owned')),
    ...turn(user('主题 repaired')),
  ], { isSeeded: true, parentSession: 'hidden', origin: 'rewind' })
  fork.data.inheritedEventCount = fork.inheritedEventCount = 4
  fork.persistedEventCount = 11
  assert.deepEqual((await search()).map(hit => hit.text), ['主题 owned'])
  assert.deepEqual(calls.map(call => call.id), ['fork'])
  assert.deepEqual(ranges, [['fork', 4, 11]])
})

test('authority and observed cut must match, including a live source that advances', async () => {
  const { add, search, ranges, closed } = fixture()
  const body = turn(user('主题 hidden'))
  add('wrong-id', body).header.id = 'someone-else'
  add('wrong-workspace', body).header.cwd = '/else'
  add('wrong-kind', body).header.origin = 'subagent'
  add('wrong-age', body).header.createdAt = 9000
  add('bad-cut', body).inheritedEventCount = -1
  add('wrong-data', body).data.header.cwd = '/else'
  add('live', [...turn(user('主题 visible')), ...body]).cursor = 2
  assert.deepEqual((await search()).map(hit => hit.text), ['主题 visible'])
  assert.deepEqual(ranges, [['live', 0, 3]])
  assert.equal(closed.length, 7)
})

test('the environment API replaces the path check, never the workspace ID, membership or archive check', async () => {
  const { add, search, calls, workspace, registry } = fixture()
  const valid = add('valid', turn(user('主题 visible')))
  add('same-dir-unowned', turn(user('主题 unowned'))); workspace.sessionIds.pop()
  add('other-dir', turn(user('主题 wrong')), { cwd: '/other' })
  add('archived', turn(user('主题 archived'))); registry.archivedSessionIds.push('archived')
  workspace.defaultEnvironmentId = 'environment'
  await assert.rejects(search(), /权限/u)
  registry.environments = { mainDirectory() { throw Error('missing') } }
  await assert.rejects(search(), /权限/u)
  assert.deepEqual(calls, [])
  let main = workspace.path
  delete workspace.path
  registry.environments.mainDirectory = id => id === 'environment' ? main : undefined
  assert.deepEqual((await search()).map(hit => hit.text), ['主题 visible'])
  assert.deepEqual(calls.map(call => call.id), ['valid'])
  const read = valid.data.readEvents
  valid.data.readEvents = async (...args) => { main = '/moved'; return read(...args) }
  await assert.rejects(search(), /权限/u)
})

test('a registry owner lookup miss or stale membership cannot authorize a history read', async () => {
  const { add, search, calls, registry, workspace, agent } = fixture()
  add('moved', turn(user('主题 moved')))
  add('detached', turn(user('主题 detached')))
  registry.resolveBySession = id => id === 'moved' ? { id: 'another' } : undefined
  await assert.rejects(search(), /权限/u)
  registry.resolveBySession = id => id === agent.id ? workspace : id === 'moved' ? { id: 'another' } : undefined
  assert.deepEqual(await search(), [])
  assert.deepEqual(calls, [])
})

test('incomplete, interrupted, mismatched, non-model and non-owner turns cannot provide evidence', async () => {
  const { add, search } = fixture()
  const answer = () => reply(text('主题 untrusted'))
  const wrongTurn = answer(), interrupted = answer(), unknown = answer(), guest = answer()
  wrongTurn.data.turn = 2
  interrupted.data.interrupted = true
  unknown.data.message.source.kind = 'tool'
  guest.data.message.source.principal = { kind: 'guest' }
  const aborted = turn(user('主题 canceled'))
  aborted.at(-1).data.reason.kind = 'aborted'
  add('untrusted', [
    ...aborted,
    ...[wrongTurn, interrupted, unknown, guest].flatMap(message => turn(user('主题 before'), message)),
    ...turn(user('主题 relay', { kind: 'team-message' }), user('主题 later owner'), answer()),
    ...turn(answer(), user('主题 late')),
  ])
  assert.deepEqual(await search(), [])
})

test('bounds newest sessions and event suffixes, ranks phrase and term matches, deduplicates, and clips around hits', async () => {
  const { add, search, calls, ranges } = fixture()
  for (let i = 0; i < 15; i++) {
    const value = i === 3 ? `${'🪁'.repeat(200)}PNPM 主题${'🪁'.repeat(200)}`
      : i === 4 ? '主题 ... pnpm' : `主题 ${Math.min(i, 13)}`
    add(`s${i}`, [...turn(user('主题 pnpm truncated')), ...Array(256).fill({ type: 'ignored' }), ...turn(user(value))])
  }
  const hits = await search('pnpm  主题')
  assert.equal(calls.length, 12)
  assert.deepEqual(calls.map(call => call.id), Array.from({ length: 12 }, (_, i) => `s${14 - i}`))
  assert.ok(ranges.every(([, from, to]) => to - from === 256))
  assert.equal(hits.length, 6)
  assert.match(hits[0].text, /^….*PNPM 主题.*…$/u)
  assert.ok(hits[0].text.isWellFormed() && !hits[0].text.includes('�') && hits[0].text.length <= 180)
  assert.deepEqual(hits.slice(1).map(hit => hit.text), ['主题 ... pnpm', '主题 13', '主题 12', '主题 11', '主题 10'])
})

test('historySessions limits observations to the newest eligible sessions, not the number of hits', async () => {
  const { add, search, calls } = fixture({ historySessions: 1 })
  add('old', turn(user('主题 old')))
  add('new', turn(user('主题 user'), reply(text('主题 reply'))))
  add('side', [], { origin: 'side' })
  assert.equal((await search()).length, 2)
  assert.deepEqual(calls.map(call => call.id), ['new'])
})

test('historyEvents restricts the actual read and excludes a turn cut by the suffix', async () => {
  const { add, search, ranges } = fixture({ historyEvents: 16 })
  add('a', [...turn(user('主题 cut')), ...Array(11).fill({ type: 'ignored' }), ...turn(user('主题 kept'))])
  assert.deepEqual((await search()).map(hit => hit.text), ['主题 kept'])
  assert.deepEqual(ranges, [['a', 1, 17]])
})

test('historyHits caps the ranked unique results after scanning all sources', async () => {
  const { add, search, calls } = fixture({ historyHits: 20 })
  add('old', turn(user('主题 exact')))
  add('new', turn(...Array.from({ length: 22 }, (_, i) => user(`主题 ${Math.min(i, 20)}`))))
  const hits = await search('主题 exact')
  assert.equal(calls.length, 2)
  assert.equal(hits.length, 20)
  assert.equal(hits[0].text, '主题 exact')
  assert.equal(hits.at(-1).text, '主题 2')
})

test('historyChars budgets include ellipses and preserve a maximum-length keyword', async () => {
  const keyword = '主题'.repeat(80)
  for (const [historyChars, length] of [[164, 164], [480, 480], [481, 180], [164.5, 180]]) {
    const { add, search } = fixture({ historyChars })
    add('source', turn(user('前'.repeat(500) + keyword + '后'.repeat(500))))
    const [hit] = await search(keyword)
    assert.equal(hit.text.length, length)
    assert.ok(hit.text.startsWith('…') && hit.text.includes(keyword) && hit.text.endsWith('…'))
  }
})

test('invalid keywords, caller scopes or non-boolean consent fail closed before any body opens', async () => {
  const { add, search, registry, agent, calls } = fixture()
  add('source', turn(user('主题 hidden')))
  for (const query of ['', '*', '主题'.repeat(81), 'password: bad', '请勿保存']) {
    await assert.rejects(search(query), error => error instanceof MemoryError && !error.message.includes('bad'))
  }
  for (const allowed of [() => false, () => 'true', () => { throw Error('private') }]) {
    await assert.rejects(search('主题', allowed), /权限/u)
  }
  agent.session.header.origin = 'side'
  await assert.rejects(search(), /权限/u)
  delete agent.session.header.origin
  registry.archivedSessionIds.push(agent.id)
  await assert.rejects(search(), /权限/u)
  registry.archivedSessionIds.pop()
  registry.get = () => undefined
  await assert.rejects(search(), /权限/u)
  assert.deepEqual(calls, [])
})

test('recheck before body read, after async reads and just before returning; release every lease', async () => {
  for (const boundary of ['observe', 'events', 'dispose', 'delete']) {
    const { add, search, registry, service, ranges, closed } = fixture()
    const lease = add('a', turn(user('主题 hidden')))
    let enabled = true
    if (boundary === 'observe') service.observeSession = async () => { enabled = false; return lease }
    if (boundary === 'events') lease.data.readEvents = async () => { enabled = false; return [] }
    if (boundary === 'dispose') lease[Symbol.dispose] = () => { enabled = false; closed.push('a') }
    if (boundary === 'delete') lease.data.readEvents = async () => { registry.get = () => undefined; return [] }
    await assert.rejects(search('主题', () => enabled), /权限/u)
    if (boundary === 'observe') assert.deepEqual(ranges, [])
    assert.deepEqual(closed, ['a'])
  }
})

test('drop previous matches if their source is archived or detached while reading a subsequent session', async () => {
  const { add, search, registry, workspace } = fixture()
  const last = add('slow', turn(user('主题 visible')))
  add('hidden-a', turn(user('主题 archived')))
  add('hidden-b', turn(user('主题 detached')))
  const read = last.data.readEvents
  last.data.readEvents = async (...args) => {
    registry.archivedSessionIds.push('hidden-a')
    workspace.sessionIds.pop()
    return read(...args)
  }
  assert.deepEqual((await search()).map(hit => hit.text), ['主题 visible'])
})

test('abort an uncooperative observation, release its late result and do not query other sources', async () => {
  const { add, search, service, controller, ranges, closed } = fixture()
  const pending = Promise.withResolvers()
  const lease = add('a', turn(user('主题 hidden')))
  let requests = 0
  service.observeSession = () => { requests++; return pending.promise }
  const result = search()
  controller.abort()
  await assert.rejects(result, { name: 'AbortError' })
  pending.resolve(lease)
  await Promise.resolve()
  await assert.rejects(search(), { name: 'AbortError' })
  assert.deepEqual(closed, ['a'])
  assert.deepEqual(ranges, [])
  assert.equal(requests, 1)
})

test('historyTimeoutMs cuts off even an uncooperative data reader at the shared deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const timeout of [undefined, 100, 15000]) {
    const { add, search, calls, closed } = fixture({ historyTimeoutMs: timeout })
    const entered = Promise.withResolvers()
    const lease = add('a', turn(user('主题 hidden')))
    lease.data.readEvents = () => { entered.resolve(); return new Promise(() => {}) }
    const result = search()
    await entered.promise
    t.mock.timers.tick((timeout ?? 4000) - 1)
    assert.equal(calls[0].signal.aborted, false)
    t.mock.timers.tick(1)
    assert.ok(calls[0].signal.aborted)
    await assert.rejects(result, /超时/u)
    assert.deepEqual(closed, ['a'])
  }
})

test('keep healthy siblings but never expose service diagnostics', async () => {
  const { add, search, ctx, closed } = fixture()
  add('bad', turn(user('主题 hidden'))).data.readEvents = async () => { throw Error('private data') }
  await assert.rejects(search(), error => error instanceof MemoryError && !error.message.includes('private'))
  assert.deepEqual(closed, ['bad'])
  add('ok', turn(user('主题 visible')))
  assert.deepEqual((await search()).map(hit => hit.text), ['主题 visible'])
  ctx.get = () => undefined
  await assert.rejects(search(), /暂不可用/u)
})
