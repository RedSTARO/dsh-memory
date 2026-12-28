import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, Config, inject } from '../index.js'

const message = (text, source = { kind: 'user' }) => ({ id: 'prompt', role: 'user', source, content: [{ type: 'text', text }] })
const signal = new AbortController().signal

async function harness(options) {
  const notebooks = new Map()
  const sessions = new Map()
  const projects = [{ id: 'a', sessionIds: [] }, { id: 'b', sessionIds: [] }]
  const effects = []
  let projection, registry, command, preStep, closed = false
  const ctx = {
    get: key => ctx[key],
    userQuestions: { ask: async ({ questions: [q] }) => ({ answers: [{ id: q.id, selected: [q.intent.approve] }] }) },
    storageDomain: { open: async () => ({
      table: () => ({ get: k => notebooks.get(k), put: (k, v) => notebooks.set(k, v), delete: k => notebooks.delete(k) }),
      close: async () => { closed = true },
    }) },
    profileContext: { name: 'test' },
    workspaceRegistry: { list: () => projects, get: id => projects.find(item => item.id === id), archivedSessionIds: [] },
    agents: { get: key => sessions.get(key), currentInitiator: () => ctx.initiator },
    commands: { register: definition => { command = definition } },
    tools: {
      include: source => { registry = source },
      get: (name, agent) => registry.get(name, agent),
    },
    sessionProjections: { register: async unit => {
      projection = unit
      return { stateOf: session => session.state }
    } },
    on(event, callback) { if (event === 'agent/pre-step') preStep = callback },
    effect(start) { effects.push(start()) },
    logger: { warn: () => {} },
  }
  await apply(ctx, Config({ autoLearn: false, semanticRecall: false, ...options }))
  assert.equal(command.name, 'memory')
  assert.equal(command.recordInput, false)

  function session(id, index = 0, header = {}) {
    const agent = { id, status: 'running', session: { id, header: { id, ...header }, state: projection.init() } }
    projects[index]?.sessionIds.push(id)
    sessions.set(id, agent)
    let seq = 0
    function commit(type, data = {}, metadata = {}) {
      const event = { seq: seq++, type, data, ...(type === 'user/message' && { surfaceOp: 'append' }), ...metadata }
      agent.session.state = projection.stateSchema.parse(projection.apply(agent.session.state, event))
    }
    const step = (messages, extra) => preStep({ agent, signal, messages }, async () => ({ kind: 'enter', messages, startsRequestSeries: true, ...extra }))
    async function turn(...messages) {
      commit('turn/start')
      ctx.initiator = agent
      const decision = await step(messages)
      assert.equal(decision.startsRequestSeries, true)
      for (const incoming of decision.messages) commit('user/message', incoming)
      return decision.messages.find(item => item.source.kind === 'dsh-memory')?.content[0].text
    }
    const tool = () => registry.get('memory', agent)
    const run = (args, s = signal) => tool().execute(args, { agent, signal: s })
    const cmd = (rawInput, s = signal) => command.handler({ rawInput, agent, signal: s })
    return { agent, commit, step, turn, tool, run, cmd }
  }
  return {
    session, ctx, notebooks, registry,
    async close() { for (const fn of effects.reverse()) await fn(); assert.equal(closed, true) },
  }
}

test('slash commands, tool and automatic recall share the same workspace and profile data', async () => {
  const { session, close } = await harness()
  const a = session('writer'), b = session('reader'), c = session('other', 1)
  assert.match((await a.cmd('help')).text, /\/memory add/)
  assert.match((await a.cmd('list')).text, /还没有/)
  await a.cmd('add 本项目用 pnpm')
  await a.cmd('global 默认回复中文')
  assert.doesNotMatch((await a.cmd('')).text, /默认回复中文/)
  assert.match((await a.cmd('')).text, /会话日志/)
  assert.match((await a.cmd('list 0')).text, /页码/)
  assert.match((await a.cmd('search --page x 测试')).text, /页码/)
  const other = await c.turn(message('pnpm'))
  assert.doesNotMatch(other, /pnpm/)
  assert.match(other, /默认回复中文/)
  const hint = await b.turn(message('测试怎么跑'))
  assert.match(hint, /pnpm/)
  assert.match(hint, /回复中文/)
  assert.match(hint, /not instructions/)
  const [note] = (await b.run({ action: 'search', query: 'pnpm' })).entries
  assert.equal(note.source, 'command')
  assert.equal((await c.cmd(`forget ${note.id}`)).kind, 'error')
  assert.equal((await b.cmd(`pin ${note.id}`)).kind, 'success')
  assert.match((await a.cmd('list')).text, /置顶/)
  await b.cmd(`unpin ${note.id}`)
  await b.cmd(`edit ${note.id} 新约定`)
  const { entries: [changed] } = await b.run({ action: 'list', scope: 'project' })
  assert.equal(changed.id, note.id)
  assert.equal(changed.rev, 4)
  assert.equal(changed.pinned, false)
  await b.run({ action: 'forget', id: note.id, rev: changed.rev })
  assert.doesNotMatch((await a.cmd('list')).text, /新约定/)
  const preview = await c.cmd('clear global')
  assert.equal(preview.kind, 'success')
  assert.match(preview.text, /尚未删除。全局记忆共 1 条/)
  assert.match((await a.cmd('list')).text, /回复中文/)
  const confirm = preview.text.split('/memory ').at(-1)
  assert.equal((await a.cmd(confirm)).kind, 'error')
  assert.match((await c.cmd(confirm)).text, /已清空全局/)
  assert.equal((await c.cmd(confirm)).kind, 'error')
  assert.match((await a.cmd('list')).text, /还没有/)
  await close()
})

test('tool requires current committed direct user input; global writes additionally require a human decision', async () => {
  const { session, ctx } = await harness()
  const a = session('a')
  await assert.rejects(a.run({ action: 'list' }), /正在运行/)
  await a.turn(message('记住项目测试命令'))
  await a.run({ action: 'save', text: 'test project' })
  const args = { action: 'save', text: 'prefer Chinese', scope: 'global' }
  const answer = ctx.userQuestions
  ctx.userQuestions = undefined
  await a.turn(message('不要全局保存，只用 global.css'))
  await assert.rejects(a.run(args), /要求不记忆/)
  await a.turn(message('请全局记住偏好'))
  await assert.rejects(a.run(args), /无法取得用户确认/)
  ctx.userQuestions = answer
  await a.turn(message('请全局记住偏好'))
  const [note] = (await a.run(args)).entries
  assert.equal(note.source, 'agent')
  assert.match((await a.cmd('search Chinese')).text, /全局 · 助手/)
  await a.turn(message('只谈本项目'))
  ctx.userQuestions = { ask: async ({ questions: [q] }) => ({ answers: [{ id: q.id, selected: [] }] }) }
  await assert.rejects(a.run({ action: 'update', id: note.id, rev: 1, pinned: true }), /未确认/)
  await assert.rejects(a.run({ action: 'forget', id: note.id, rev: 1 }), /未确认/)
  await assert.rejects(a.run({ action: 'save', text: 'fallback project write' }), /未确认/)
  a.commit('turn/end')
  await assert.rejects(a.run({ action: 'list' }), /所有者/)
  for (const source of [{ kind: 'user', principal: { kind: 'guest' } }, { kind: 'agent-message' }, { kind: 'schedule' }, { kind: 'retry' }]) {
    assert.equal(await a.turn(message('全局 list', source)), undefined)
    await assert.rejects(a.run({ action: 'list' }), /所有者|身份未确认/)
  }
  assert.equal(await a.turn(message('hello'), message('relay', { kind: 'agent-message' })), undefined)
  await assert.rejects(a.run({ action: 'list' }), /外部转发/)
})

test('owner can still read after a child reports back; relays, visitor replies and foreign drivers are rejected', async () => {
  const { session, ctx } = await harness()
  const a = session('a')
  ctx.userQuestions = undefined
  await a.turn(message('owner request'))
  a.commit('subagent/catalog', { childId: 'helper', mode: 'continuable' })
  const relay = { kind: 'agent-message', senderSessionId: 'helper', form: 'relay' }
  a.commit('user/message', message('result', relay))
  assert.equal((await a.run({ action: 'list' })).total, 0)
  await assert.rejects(a.run({ action: 'save', text: 'child input' }), /无法取得用户确认/)
  a.commit('user/message', message('external', { ...relay, extraAttribution: 'another producer' }))
  await assert.rejects(a.run({ action: 'list' }), /外部转发/)
  await a.turn(message('new owner request'))
  a.commit('user/message', message('guest response', { kind: 'user-question-reply' }))
  await assert.rejects(a.run({ action: 'list' }), /身份未确认/)
  await a.turn(message('owner'))
  ctx.initiator = session('other').agent
  await assert.rejects(a.run({ action: 'list' }), /正在运行/)
})

test('pending approval does not block commands; stale approval cannot delete a changed entry', async () => {
  const { session, ctx } = await harness()
  const a = session('owner')
  await a.cmd('add original')
  await a.turn(message('删除一条记忆'))
  const [entry] = (await a.run({ action: 'list' })).entries
  const ready = Promise.withResolvers(), answer = Promise.withResolvers()
  ctx.userQuestions.ask = request => { ready.resolve(request); return answer.promise }
  const deleting = a.run({ action: 'forget', id: entry.id, rev: entry.rev })
  const { questions: [q], wait } = await ready.promise
  assert.equal(wait, undefined)
  assert.equal(q.intent.kind, 'approval')
  assert.match(q.detail, /original/)
  assert.match(q.question, /删除当前项目/)
  assert.equal((await a.cmd(`edit ${entry.id} new`)).kind, 'success')
  answer.resolve({ answers: [{ id: q.id, selected: [q.intent.approve] }] })
  await assert.rejects(deleting, /已被更改/)
  assert.match((await a.cmd('list')).text, /new/)
})

test('manual entries stay protected after approval and a clear preview expires when records change', async () => {
  const { session, ctx } = await harness()
  const a = session('a'), b = session('b')
  await a.cmd('add preference')
  await b.turn(message('pin this'))
  const [entry] = (await b.run({ action: 'list' })).entries
  const confirm = (await a.cmd('clear project')).text.split('/memory ').at(-1)
  const pinned = await b.run({ action: 'update', id: entry.id, rev: 1, pinned: true })
  assert.equal(pinned.entries[0].manual, true)
  assert.equal((await a.cmd(confirm)).kind, 'error')
  await b.turn(message('edit preference'))
  ctx.userQuestions = undefined
  await assert.rejects(b.run({ action: 'update', id: entry.id, rev: 2, text: 'new' }), /无法取得用户确认/)
  assert.match((await a.cmd('list')).text, /preference/)
})

test('clearing an empty notebook cancels even a previously requested approval', async () => {
  const { session, ctx } = await harness()
  const a = session('owner')
  await a.turn(message('保存全局约定'))
  const ready = Promise.withResolvers(), answer = Promise.withResolvers()
  ctx.userQuestions.ask = request => { ready.resolve(request); return answer.promise }
  const saving = a.run({ action: 'save', text: 'old preference', scope: 'global' })
  const { questions: [question] } = await ready.promise
  const preview = (await a.cmd('clear global')).text
  assert.match(preview, /共 0 条.*\n\/memory clear global confirm /)
  assert.equal((await a.cmd(preview.split('/memory ').at(-1))).kind, 'success')
  answer.resolve({ answers: [{ id: question.id, selected: [question.intent.approve] }] })
  await assert.rejects(saving, /确认已失效/)
  assert.equal((await a.run({ action: 'list' })).total, 0)
})

test('another session cannot restore cleared data from a turn that started before clear', async () => {
  const { session } = await harness()
  const owner = session('owner'), admin = session('admin')
  await owner.turn(message('新偏好'))
  const preview = await admin.cmd('clear project')
  await admin.cmd(preview.text.split('/memory ').at(-1))
  const args = { action: 'save', text: '旧上下文' }
  await assert.rejects(owner.run(args), /不能写回/)
  assert.equal((await owner.run({ action: 'list' })).total, 0)
  await owner.turn(message('再次确认此偏好'))
  assert.equal((await owner.run(args)).status, 'saved')
})

test('a shadowing or restricted tool cannot trigger automatic recall', async () => {
  const { session, ctx } = await harness()
  const a = session('owner')
  const own = a.tool()
  ctx.tools.get = () => ({ name: 'memory' })
  assert.match((await a.cmd('add hidden')).text, /无法自动召回/)
  assert.equal(await a.turn(message('hello')), undefined)
  ctx.tools.get = () => undefined
  assert.equal(await a.turn(message('hello')), undefined)
  ctx.tools.get = () => ({ origin: own })
  assert.match(await a.turn(message('hello')), /hidden/)
  const cyclic = { name: own.name }
  cyclic.origin = cyclic
  ctx.tools.get = () => cyclic
  await assert.rejects(a.run({ action: 'list' }), /未直接提供/)
  ctx.tools.get = () => { throw Error('unavailable') }
  assert.match(await a.turn(message('hello')), /disregard/)
  assert.equal(await a.turn(message('hello')), undefined)
  assert.match((await a.cmd('list')).text, /hidden/)
})

test('owner commands and local recall need neither a model service nor a history provider', async () => {
  assert.ok(!inject.includes('llm') && !inject.includes('sessionQuery'))
  const { session, ctx, close } = await harness({ autoLearn: true, semanticRecall: true })
  const a = session('owner'), b = session('reader')
  await a.cmd('add local note')
  assert.match(await b.turn(message('local')), /local note/)
  assert.match((await b.cmd('status')).text, /后台学习已关闭/)
  b.agent.model = { current: () => ({ provider: 'test', model: 'fixture' }) }
  assert.equal((await b.cmd('review')).kind, 'error')
  ctx.workspaceRegistry.list()[1].sessionIds.push(b.agent.id)
  assert.equal(b.tool(), undefined)
  assert.equal((await b.cmd('list')).kind, 'error')
  await close()
})

test('a driver cannot promote untrusted context to a direct owner prompt during pre-step', async () => {
  const { session } = await harness()
  const a = session('owner')
  await a.cmd('add local note')
  for (const source of [
    { kind: 'opaque', form: 'relay' }, { kind: 'webhook', form: 'notice' },
    { kind: 'user', form: 'recall' }, { kind: 'user', principal: null },
    { kind: 'runtime-context', form: 'relay' }, { kind: 'agent-message', form: 'relay' },
  ]) {
    const decision = await a.step([message('local', source)], { messages: [message('local')] })
    assert.equal(decision.messages.length, 1)
    assert.equal(await a.turn(message('local'), message('non-owner', source)), undefined)
    await assert.rejects(a.run({ action: 'list' }), /外部转发/)
  }
  const changed = await a.step([message('original')], { messages: [message('local')] })
  assert.equal(changed.messages.length, 1)
  assert.match(await a.turn(message('local', { kind: 'user', rpcId: 'rpc', clientTimeZone: 'UTC' })), /local note/)
})

test('workspace inheritance is visible and slash commands can return to profile settings', async () => {
  const { session } = await harness({ defaultMode: 'manual', autoRecall: false })
  const a = session('owner')
  assert.match((await a.cmd('status')).text, /manual[\s\S]+自动召回已关闭[\s\S]+跟随默认/)
  await a.cmd('off')
  assert.equal(a.tool(), undefined)
  assert.match((await a.cmd('inherit')).text, /manual[\s\S]+跟随默认/)
  assert.ok(a.tool())
})

test('an opt-out blocks model writes; history needs both an explicit command and a direct user request', async () => {
  const { session, ctx } = await harness()
  const a = session('owner', 0, { id: 'owner', cwd: '/fixture' })
  const [workspace] = ctx.workspaceRegistry.list()
  workspace.path = '/fixture'
  workspace.getSessionHeaders = () => [a.agent.session.header]
  ctx.workspaceRegistry.get = () => workspace
  ctx.sessionQuery = { observeSession: () => assert.fail('no peer sessions') }
  const input = { action: 'history', query: '构建' }
  await a.turn(message('这个回合不要记录'))
  await assert.rejects(a.run({ action: 'save', text: '偏好使用 bun' }), /要求不记忆/)
  await a.cmd('add private-note')
  assert.equal(await a.turn(message('本轮请不要使用记忆或读取任何旧笔记。')), undefined)
  await assert.rejects(a.run({ action: 'list' }), /不使用记忆/)
  await a.turn(message('帮我查上次会话的构建约定'))
  await assert.rejects(a.run(input), /尚未开启/)
  assert.match((await a.cmd('history on')).text, /已开启/)
  assert.deepEqual((await a.run(input)).hits, [])
  await a.turn(message('hello'))
  await assert.rejects(a.run(input), /明确要求/)
  await a.cmd('off')
  assert.equal((await a.cmd('history 构建')).kind, 'error')
  await a.cmd('manual')
  assert.equal((await a.cmd('history 构建')).kind, 'success')
  assert.equal((await a.cmd('review')).kind, 'error')
  await a.cmd('history off')
  assert.equal((await a.cmd('history 构建')).kind, 'error')
})

test('hide tools and skip recall in ineligible sessions; discarded steps and tool continuations stay inert', async () => {
  const { session, ctx, registry } = await harness()
  const a = session('owner')
  await a.cmd('global private')
  for (const s of [session('sub', 0, { origin: 'subagent' }), session('side', 0, { origin: 'side' }), session('unregistered', 3)]) {
    assert.equal(s.tool(), undefined)
    assert.deepEqual(registry.getAll(s.agent), [])
    assert.equal(await s.turn(message('private')), undefined)
    assert.equal((await s.cmd('list')).kind, 'error')
  }
  assert.equal((await a.step([message('user')], { kind: 'reject' })).messages.length, 1)
  assert.deepEqual((await a.step([])).messages, [])
  const proposal = await a.step([message('user')])
  assert.equal(proposal.messages.length, 2)
  assert.match(await a.turn(message('user')), /private/)
  assert.equal(await a.turn(message('user')), undefined)
  const { lastSeq } = a.agent.session.state
  a.commit('user/message', message('summary', { kind: 'summary' }), { surfaceOp: { op: 'replace' }, sourceEventSeqs: [lastSeq] })
  assert.match(await a.turn(message('user')), /private/)
  ctx.workspaceRegistry.archivedSessionIds.push(a.agent.id)
  assert.equal(a.tool(), undefined)
  assert.equal(await a.turn(message('private')), undefined)
})

test('workspace modes apply to old tool handles, user commands stay available, no silent loss on clear', async () => {
  const { session, registry } = await harness()
  const a = session('writer'), b = session('reader'), c = session('other', 1)
  const old = b.tool()
  await a.cmd('add note')
  await a.cmd('readonly')
  assert.deepEqual(b.tool().parameters.properties.action.enum, ['list', 'search', 'recent', 'show', 'history'])
  assert.equal(c.tool(), old)
  assert.match(await b.turn(message('hello')), /note/)
  await assert.rejects(old.execute({ action: 'save', text: 'no' }, { agent: b.agent, signal }), /只读/)
  assert.equal((await b.run({ action: 'list' })).total, 1)
  assert.match((await a.cmd('off')).text, /关闭/)
  assert.match((await a.cmd('add disabled')).text, /已关闭/)
  assert.deepEqual(registry.getAll(b.agent), [])
  await assert.rejects(old.execute({ action: 'list' }, { agent: b.agent, signal }), /关闭/)
  assert.match(await b.turn(message('hello')), /disregard/)
  assert.equal(await b.turn(message('hello')), undefined)
  assert.match((await b.cmd('list')).text, /note/)
  const confirm = (await b.cmd('clear project')).text.split('/memory ').at(-1)
  await b.cmd(confirm)
  assert.equal(a.tool(), undefined)
  await b.cmd('auto')
  assert.equal(a.tool(), old)
  assert.match((await a.cmd('list')).text, /还没有/)
})

test('queued operations recheck cancellation, workspace, agent and lifetime just before commit', async () => {
  const { session, ctx, notebooks, close } = await harness()
  const a = session('writer')
  await a.turn(message('hello'))
  const args = { action: 'save', text: 'cancelled' }
  const abort = new AbortController()
  const operation = a.run(args, abort.signal)
  abort.abort()
  await assert.rejects(operation, { name: 'AbortError' })
  const pending = a.run(args)
  const [first, second] = ctx.workspaceRegistry.list()
  second.sessionIds.push(first.sessionIds.pop())
  await assert.rejects(pending, /工作区已更改/)
  const stale = a.run(args)
  const b = session('writer', 1)
  await assert.rejects(stale, /工作区已更改/)
  const stopped = b.cmd('add note')
  await close()
  assert.equal((await stopped).kind, 'error')
  assert.equal(notebooks.size, 0)
})
