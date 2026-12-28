import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { callTool, reminders, runtimeTest, turn } from './runtime.test.js'

const preference = '这个项目以后提交代码前统一运行 pnpm test。'
const lint = '我们约定这个项目以后用 pnpm lint 检查代码。'
const guest = { kind: 'user', principal: { kind: 'guest' } }
const extract = 'dsh-memory-extract'
const rerank = 'dsh-memory-rerank'
const foreground = requests => requests.filter(request => !request.purpose)
const input = request => JSON.parse(request.messages[0].content[0].text)
const extractions = requests => requests.filter(request => request.purpose === extract).map(input)

function* answer(text) {
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

// Only propose a verbatim quote from the model input, never a hard-coded seq.
// Check the recorded inputs outside the adapter: background errors are non-fatal.
function* auxiliary(request) {
  if (request.purpose === 'compaction') return yield* answer('CHECKPOINT_ONLY')
  const data = input(request)
  let output
  switch (request.purpose) {
    case extract: {
      const text = data.trigger === 'compaction' ? lint : preference
      const user = data.messages.find(m => m.role === 'user' && m.text === text)
      output = { proposals: user ? [{ text, kind: 'preference', evidence: user.seq, quote: text, confidence: 0.97 }] : [] }
      break
    }
    case rerank: output = { ids: data.entries.map(entry => entry.id) }; break
    case 'dsh-memory-verify': output = { approved: data.proposals.map(p => p.index) }; break
    case 'dsh-memory-consolidate': output = { merges: [] }; break
    default: throw new Error(`Unexpected request purpose: ${request.purpose}`)
  }
  yield* answer(JSON.stringify(output))
}

await runtimeTest(import.meta.filename, 'automatic learning after turn/end → restart → first request recall',
  ['learn', 'recall'], async ({ phase, create, model, requests, command }) => {
    const agent = await create(phase)
    const observer = await create(`observer-${phase}`)
    const release = Promise.withResolvers()
    let completedAtExtraction
    model(async function* (request) {
      if (request.purpose === extract) {
        completedAtExtraction = agent.session.ownEvents().some(e => e.type === 'turn/end' && e.data.reason.kind === 'completed')
        await release.promise
      }
      if (request.purpose) return yield* auxiliary(request)
      yield { type: 'reasoning-delta', index: 1, text: 'NONPUBLIC_REASONING' }
      yield* answer('了解了。')
    })

    const learning = phase === 'learn'
    const text = learning ? preference : '在提交代码前，需要运行哪些检查？'
    await turn(agent, text)
    // A different session calls wait while the workspace's extraction is still pending.
    const waiting = command(observer, 'wait')
    setImmediate(release.resolve)
    await waiting
    assert.equal(completedAtExtraction, true)
    assert.equal(extractions(requests).length, 1)
    assert.equal(foreground(requests).length, 1)
    assert.ok(!agent.session.ownEvents().some(e => e.type === 'tool/call'))
    const hints = reminders(foreground(requests)[0].messages)
    if (learning) {
      assert.equal(hints.length, 0)
      assert.ok((await command(agent, 'list')).includes(preference))
      assert.doesNotMatch(await command(agent, 'status'), /pnpm test/)
    } else {
      assert.equal(hints.length, 1)
      assert.ok(hints[0].content.some(block => block.text.includes(preference)))
      assert.equal(input(requests.find(r => r.purpose === rerank)).query, text)
    }
    const [call] = requests.filter(r => r.purpose === extract)
    assert.equal(call.tools, undefined)
    assert.equal(call.sessionId, undefined)
    assert.equal(call.messages.length, 1)
    assert.equal(input(call).trigger, 'turn')
    assert.deepEqual(input(call).messages.map(m => [m.role, m.text]), [['user', text], ['assistant', '了解了。']])
  })

await runtimeTest(import.meta.filename, 'pressure compaction captures the pre-summary slice without blocking the turn',
  ['compact'], async ({ ctx, create, model, requests, command }) => {
    const agent = await create('pressure')
    const gate = Promise.withResolvers()
    ctx.get('tools').register({
      name: 'probe', host: 'independent', description: 'Local fixture',
      parameters: { type: 'object', properties: { marker: { type: 'string' } }, required: ['marker'], additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      execute: async () => 'TOOL_RESULT',
    })
    model(async function* (request) {
      if (request.purpose === extract) await gate.promise
      if (request.purpose) return yield* auxiliary(request)
      if (foreground(requests).length === 2) {
        yield { type: 'reasoning-delta', index: 1, text: 'NONPUBLIC_REASONING' }
        yield { type: 'usage', usage: { inputTokens: 9500, outputTokens: 32 } }
        return yield* callTool('probe', { marker: 'TOOL_ARGUMENT' })
      }
      yield* answer(foreground(requests).length === 1 ? 'DISABLED_REPLY' : 'AFTER_SUMMARY')
    })
    await command(agent, 'off')
    await turn(agent, 'DISABLED_PROMPT')
    await command(agent, 'auto')
    // The summary must shrink the input under the real TokenMeter. The oversized
    // notice is model-visible, but neither user evidence nor a learning trigger.
    agent.inject({ id: 'notice', role: 'user', source: { kind: 'time-context', form: 'notice' },
      content: [{ type: 'text', text: 'HOST_NOTICE '.repeat(3000) }] })
    try {
      await turn(agent, lint)
    } finally {
      gate.resolve()
    }
    await command(agent, 'wait')
    const events = agent.session.ownEvents()
    const owner = events.find(e => e.type === 'user/message' && e.data.content[0]?.text === lint)
    const summary = events.find(e => e.type === 'compaction/summary')
    assert.ok(summary?.data.shadowedSeqs.includes(owner.seq))
    assert.ok(events.find(e => e.type === 'compaction/start').data.turn != null)
    assert.ok(events.find(e => e.type === 'compaction/end').seq < events.findLast(e => e.type === 'turn/end').seq)
    assert.ok(requests.some(r => r.purpose === 'compaction'))
    const final = foreground(requests).at(-1).messages
    const checkpoint = final.find(message => message.source.kind === 'compact-checkpoint')
    assert.match(JSON.stringify(checkpoint), /CHECKPOINT_ONLY/)
    // The newer default quotes the shadowed dialogue inside the checkpoint.
    // It is not an original user event and must not appear as new evidence.
    assert.doesNotMatch(JSON.stringify(final.filter(message => message !== checkpoint)), /pnpm lint/)
    if (JSON.stringify(checkpoint).includes('pnpm lint')) assert.match(JSON.stringify(checkpoint), /<recent-messages>/)
    assert.equal(final.at(-1).content[0].text, 'TOOL_RESULT')
    const calls = extractions(requests)
    const snapshot = calls.find(call => call.trigger === 'compaction')
    assert.deepEqual(snapshot?.messages, [{ role: 'user', seq: owner.seq, text: lint }])
    assert.ok(calls.some(call => call.trigger === 'turn'))
    assert.doesNotMatch(JSON.stringify(calls), /HOST_NOTICE|TOOL_RESULT|TOOL_ARGUMENT|NONPUBLIC_REASONING|DISABLED_|CHECKPOINT_ONLY|recent-messages/)
    // The turn extractor never proposes lint; only the compaction snapshot can save it.
    assert.ok((await command(agent, 'recent')).includes(lint))
  }, { compaction: true })

await runtimeTest(import.meta.filename, 'manual keeps tools local; readonly, off and guest turns cannot learn',
  ['modes'], async ({ create, model, requests, command }) => {
    const admin = await create('admin')
    await command(admin, `add ${preference}`)
    model(function* (request) {
      if (request.purpose) return yield* auxiliary(request)
      if (request.sessionId === 'manual' && request.messages.at(-1).role !== 'tool') {
        return yield* callTool('memory', { action: 'list' })
      }
      yield* answer('收到。')
    })
    for (const mode of ['manual', 'readonly', 'off', 'auto']) {
      await command(admin, mode)
      const agent = await create(mode)
      const start = requests.length
      await turn(agent, '提交代码前要运行什么？', mode === 'auto' ? guest : undefined)
      await command(admin, 'wait')
      const calls = requests.slice(start)
      const [first, next] = foreground(calls)
      const tool = first.tools?.find(t => t.name === 'memory')
      if (mode === 'manual' || mode === 'readonly') {
        assert.equal(reminders(first.messages).length, 1)
        assert.equal(tool.parameters.properties.action.enum.includes('save'), mode === 'manual')
      } else assert.equal(reminders(first.messages).length, 0)
      if (mode === 'manual') {
        const result = next.messages.at(-1)
        assert.equal(result.role, 'tool')
        assert.ok(result.content[0].text.includes(preference))
      }
      if (mode === 'off') assert.equal(tool, undefined)
      assert.ok(calls.every(r => !r.purpose || (mode === 'readonly' && r.purpose === rerank)), mode)
    }
  })

await runtimeTest(import.meta.filename, 'restart recovers admitted events; history is opt-in and workspace-scoped',
  ['interrupt', 'recover'], async ({ phase, ctx, create, command, model, requests, workspace }) => {
    const registry = ctx.get('workspaceRegistry')
    const started = Promise.withResolvers()
    model(async function* (request) {
      if (request.purpose === extract && phase === 'interrupt') {
        started.resolve()
        await once(request.signal, 'abort')
        return
      }
      if (request.purpose) return yield* auxiliary(request)
      yield { type: 'reasoning-delta', index: 1, text: 'pnpm HIDDEN_REASONING' }
      yield* answer('收到。')
    })
    if (phase === 'interrupt') {
      const writer = await create('pending')
      await turn(writer, 'pnpm GUEST_INPUT', guest)
      await turn(writer, '不要记住 pnpm OPT_OUT')
      await turn(writer, 'pnpm PRIVATE_INPUT fixture@example.invalid')
      await turn(writer, preference)
      if (registry.environments) {
        const events = await writer.session.readEvents()
        assert.equal(events.find(event => event.type === 'environment/change')?.data.id, workspace.defaultEnvironmentId)
      }
      // The durable reservation has reached the adapter. Unload mid-stream.
      await started.promise
      assert.equal(extractions(requests).length, 1)
      assert.ok(!(await command(writer, 'list')).includes(preference))
      return
    }

    const reader = await create('cold-reader')
    await command(reader, 'wait')
    assert.ok((await command(reader, 'recent')).includes(preference))
    assert.deepEqual(extractions(requests).flatMap(data => data.messages.map(m => m.text)), [preference, '收到。'])
    await command(reader, 'history pnpm', 'error')
    const alternate = mkdtempSync(join(process.cwd(), 'other-'))
    const other = await registry.create(alternate)
    if (registry.environments) {
      await registry.environments.setResources(other.defaultEnvironmentId, [{ kind: 'dir', path: process.cwd() }])
      assert.notEqual(other.id, workspace.id)
    }
    const outsider = await create('outsider', other)
    if (registry.environments) assert.equal(outsider.session.header.cwd, reader.session.header.cwd)
    await command(outsider, 'manual')
    assert.match(await command(outsider, 'list'), /还没有记忆/)
    await turn(outsider, 'pnpm DIFFERENT_WORKSPACE')
    await command(reader, 'history on')
    const before = requests.length
    const history = await command(reader, 'history pnpm')
    assert.ok(history.includes(preference))
    assert.doesNotMatch(history, /DIFFERENT_WORKSPACE|HIDDEN_REASONING|GUEST_INPUT|OPT_OUT|PRIVATE_INPUT/)
    if (registry.environments) {
      await registry.environments.setResources(workspace.defaultEnvironmentId, [{ kind: 'dir', path: alternate }])
      await command(reader, 'history pnpm', 'error')
      await registry.environments.setResources(workspace.defaultEnvironmentId, [{ kind: 'dir', path: process.cwd() }])
      assert.ok((await command(reader, 'history pnpm')).includes(preference))
    }
    await registry.archiveSession('pending')
    assert.doesNotMatch(await command(reader, 'history pnpm'), /pnpm/)
    await command(reader, 'history off')
    await command(reader, 'history pnpm', 'error')
    assert.equal(requests.length, before, 'history search should not call a model')
  }, { sessionQuery: true })

await runtimeTest(import.meta.filename, 'upgrade a v1 notebook and repeatedly re-enable without duplicate listeners',
  ['upgrade'], async ({ ctx, memory, workspace, create, command, model, requests }) => {
    const agent = await create('upgrade')
    const module = await import('../index.js')
    const commands = ctx.get('commands'), tools = ctx.get('tools')
    const storage = ctx.get('storageDomain')
    await memory.dispose()
    assert.equal(commands.find(agent, 'memory'), undefined)
    assert.equal(tools.get('memory', agent), undefined)
    const v1 = await storage.open({
      name: 'dsh_memory_test', version: 1, tables: { notebooks: { valueSchema: z.unknown() } },
    })
    const record = { id: 'a012345678', rev: 3, text: '旧版约定：使用 Node.js 24', source: 'command', manual: true, pinned: true, updatedAt: 1 }
    await v1.table('notebooks').put(`project_${workspace.id}`, { mode: 'readonly', entries: [record] })
    await v1.close()
    model(function* (request) {
      if (request.purpose) return yield* auxiliary(request)
      yield* answer('收到。')
    })
    for (let cycle = 0; cycle < 3; cycle++) {
      const fiber = await ctx.plugin(module, {})
      assert.equal(commands.list(agent).filter(item => item.name === 'memory').length, 1)
      assert.equal(tools.getAll(agent).filter(item => item.name === 'memory').length, 1)
      assert.match(await command(agent, 'show a012345678'), /旧版约定：使用 Node.js 24/)
      if (cycle === 0) {
        assert.match(await command(agent, 'status'), /readonly/)
        await command(agent, 'auto')
        await turn(agent, preference)
        await command(agent, 'wait')
      }
      assert.match(await command(agent, 'status'), /auto/)
      assert.ok((await command(agent, 'recent')).includes(preference))
      await fiber.dispose()
      assert.equal(storage.get('dsh_memory_test'), undefined)
      assert.equal(commands.find(agent, 'memory'), undefined)
      assert.equal(tools.get('memory', agent), undefined)
    }
    assert.equal(extractions(requests).length, 1)
  })
