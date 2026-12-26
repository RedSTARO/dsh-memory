import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'

const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE } = process.env
const tempName = /^dsh-memory-test-[A-Za-z0-9]{6}$/
const note = '回归测试使用 pnpm test'

// Start a fresh host per phase: neither module globals nor open handles survive a restart.
if (process.argv[2] === '--memory-host') {
  await exercise(process.argv[3])
} else {
  const skip = !DSH_INSTALL_DIR || !DSH_NODE_EXECUTABLE ? 'Needs a DSH installation and its Node executable' : false
  test('DSH: /memory → cross-session recall and tool call → resume → durable forget', { skip }, () => {
    const base = realpathSync(tmpdir())
    const root = mkdtempSync(join(base, 'dsh-memory-test-'))
    try {
      for (const phase of ['add', 'resume', 'verify']) {
        execFileSync(DSH_NODE_EXECUTABLE, [import.meta.filename, '--memory-host', phase], {
          cwd: root, timeout: 12_000, killSignal: 'SIGKILL',
          env: { DSH_INSTALL_DIR, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: root, TMPDIR: root },
        })
      }
    } finally {
      assert.equal(realpathSync(root), root)
      assert.equal(dirname(root), base)
      assert.match(basename(root), tempName)
      rmSync(root, { recursive: true })
    }
  })
}

async function exercise(phase) {
  const root = process.cwd()
  assert.equal(process.env.DSH_HOME, root)
  assert.match(basename(root), tempName)
  const require = createRequire(join(DSH_INSTALL_DIR, 'package.json'))
  const { Context } = require('@deepseek-ai/cordis')
  const { LlmAdapter } = require('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  async function mount(name, config = {}) {
    const plugin = require(`@deepseek-ai/dsh-${name}`)
    await ctx.plugin(plugin.default ?? plugin, config)
  }

  try {
    ctx.provide('profileContext', { name: 'test' })
    await mount('storage')
    await mount('storage-json', { root: join(root, 'data') })
    await mount('storage-domain', { backend: 'json' })
    await mount('session-store')
    await mount('session-persistence-jsonl', { root: join(root, 'sessions'), compression: 'none' })
    for (const name of ['session-data-persisted', 'session-projection', 'workspace', 'agent', 'llm',
      'commands', 'system-prompt', 'tools', 'tool-registry-native', 'agent-loop', 'user-questions']) await mount(name)
    await ctx.plugin(await import('../index.js'), {})

    // The only adapter is local. Let AgentLoop dispatch a real native tool call and continue.
    const requests = []
    let result
    let approval
    ctx.on('user-questions/request', async request => {
      const [q] = request.questions
      approval = q
      return { answers: [{ id: q.id, selected: [q.intent.approve] }] }
    })
    ctx.on('tools/result', (_, outcome) => { result = outcome })
    ctx.get('llm').registerAdapter(['local'], new class extends LlmAdapter {
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          yield { type: 'tool-call-delta', index: 0, id: phase, name: 'memory', argumentsDelta: '{"action":"list"}' }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        } else if (phase === 'verify' && requests.length === 3) {
          const args = { action: 'save', scope: 'global', text: '简洁回复' }
          yield { type: 'tool-call-delta', index: 0, id: 'global', name: 'memory', argumentsDelta: JSON.stringify(args) }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        } else yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }())

    const workspace = await ctx.get('workspaceRegistry').create(root)
    const agents = ctx.get('agents')
    async function create(sessionId) {
      const { agent } = await agents.create({
        sessionId, meta: { cwd: root }, agentOptions: { provider: 'local', model: 'fixture' },
      })
      await workspace.attachSession(agent.id)
      return agent
    }
    async function command(agent, args) {
      const run = await ctx.get('commands').execute(agent, `/memory ${args}`, [], AbortSignal.timeout(3000))
      assert.equal(run?.result.kind, 'success', run?.result.text)
      return run.result.text
    }

    if (phase === 'add') await command(await create('writer'), `add ${note}`)
    const reader = phase === 'resume'
      ? (await agents.resume({ resumeSessionId: 'reader' })).agent
      : await create(phase === 'add' ? 'reader' : 'after-deletion')
    const reminders = messages => messages.filter(message => message.source.kind === 'dsh-memory')
    if (phase === 'resume') {
      assert.equal(reminders(reader.session.deriveMessages()).length, 1, 'JSONL replay lost the memory message')
      assert.ok((await command(reader, 'list')).includes(note))
    }
    reader.followup({ id: `user-${phase}`, role: 'user', content: [{ type: 'text', text: '测试' }], source: { kind: 'user' } })
    await reader.whenIdle()
    assert.deepEqual(reader.session.ownEvents().findLast(e => e.type === 'turn/end')?.data.reason, { kind: 'completed' })
    assert.equal(requests.length, 2)
    assert.ok(requests[0].tools.some(tool => tool.name === 'memory'))
    assert.equal(requests[1].messages.at(-1).role, 'tool')
    assert.equal(result?.isError, false, result?.error?.message)
    const hints = reminders(requests[0].messages)
    if (phase === 'verify') {
      assert.equal(hints.length, 0)
      assert.deepEqual(result.value.entries, [])
      reader.followup({ id: 'global-note', role: 'user', content: [{ type: 'text', text: '全局记住：简洁回复' }], source: { kind: 'user' } })
      await reader.whenIdle()
      assert.equal(requests.length, 4)
      assert.equal(approval?.intent.kind, 'approval')
      assert.match(approval.detail, /简洁回复/)
      assert.equal(result.value?.status, 'saved', result.content[0]?.text)
      assert.match(await command(reader, 'list'), /简洁回复/)
    } else {
      assert.equal(hints.length, 1, 'one hint, including after resume')
      assert.ok(hints[0].content.some(block => block.text?.includes(note)))
      assert.deepEqual(result.value.entries.map(entry => entry.text), [note])
      if (phase === 'resume') await command(reader, `forget ${result.value.entries[0].id}`)
    }
  } finally {
    await ctx.fiber.dispose()
  }
}
