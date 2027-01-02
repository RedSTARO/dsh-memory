import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { mainDirectory } from '../lib/workspace.js'

const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE } = process.env
const tempName = /^dsh-memory-test-[A-Za-z0-9]{6}$/
const note = '回归测试使用 pnpm test'

// Shared by automatic-runtime.test.js without registering this suite on import.
if (import.meta.main) {
  await runtimeTest(import.meta.filename, '/memory → cross-session recall and tool call → resume → durable forget',
    ['add', 'resume', 'verify'], exercise, { config: { autoLearn: false, semanticRecall: false } })
}

// Start a fresh host per phase: neither module globals nor open handles survive a restart.
export async function runtimeTest(filename, title, phases, run, options = {}) {
  if (process.argv[2] === '--memory-host') {
    const phase = process.argv[3]
    if (phases.includes(phase)) await withHost(phase, run, options)
    return
  }
  const skip = !DSH_INSTALL_DIR || !DSH_NODE_EXECUTABLE ? 'Needs a DSH installation and its Node executable' : false
  test(`DSH: ${title}`, { skip }, () => {
    // Windows TEMP can use an 8.3 alias; DSH registers its native long path.
    const base = realpathSync.native(tmpdir())
    const root = mkdtempSync(join(base, 'dsh-memory-test-'))
    function checkRoot() {
      assert.equal(realpathSync(root), root)
      assert.equal(dirname(root), base)
      assert.match(basename(root), tempName)
    }
    try {
      for (const phase of phases) {
        checkRoot()
        execFileSync(DSH_NODE_EXECUTABLE, [filename, '--memory-host', phase], {
          cwd: root, timeout: 12_000, killSignal: 'SIGKILL',
          env: { DSH_INSTALL_DIR, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: root, HOME: root, USERPROFILE: root,
            TMPDIR: root, TEMP: root, TMP: root },
        })
      }
    } finally {
      checkRoot()
      rmSync(root, { recursive: true })
    }
  })
}

async function withHost(phase, run, { config = {}, compaction = false, sessionQuery = false }) {
  const root = realpathSync(process.cwd())
  assert.equal(process.env.DSH_HOME, root)
  assert.equal(realpathSync(tmpdir()), root)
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
    const registry = ctx.get('workspaceRegistry')
    if (sessionQuery) {
      await mount('session-query-sqlite', { path: ':memory:', openAt: 'never' })
      if (registry.environments) {
        await mount('fs-local')
        await mount('working-directory', { defaultDirectory: root })
        await mount('sandbox-policy', { mode: 'read-only', workspaceRoot: root })
        await mount('session-environment')
      }
    }
    if (compaction) {
      await mount('token-meter')
      await mount('compaction-basic', { thresholdRatio: 0.5, headroomTokens: 1024, retainTokens: 1 })
    }
    const memory = await ctx.plugin(await import('../index.js'), config)

    // This is the only provider in the isolated host; record even failed auxiliary calls.
    const requests = []
    function model(reply) {
      ctx.get('llm').registerAdapter(['local'], new class extends LlmAdapter {
        async resolveModel(provider, id) {
          return { provider, id, name: id, context: { contextWindow: 16_384 } }
        }
        async *stream(request) {
          requests.push(request)
          yield* reply(request)
        }
      }())
    }

    const workspace = await registry.create(root)
    assert.equal(mainDirectory(registry, workspace), root)
    const agents = ctx.get('agents')
    async function create(sessionId, project = workspace) {
      const cwd = mainDirectory(registry, project)
      assert.ok(cwd, 'the registered main directory must be readable')
      const { agent } = await agents.create({
        sessionId, meta: { cwd }, agentOptions: { provider: 'local', model: 'fixture' },
      })
      await project.attachSession(agent.id)
      assert.equal(agent.session.header.cwd, cwd)
      if (registry.environments) assert.equal(registry.resolveBySession(agent.id).id, project.id)
      return agent
    }
    async function command(agent, args, kind = 'success') {
      const run = await ctx.get('commands').execute(agent, `/memory ${args}`, [], AbortSignal.timeout(3000))
      assert.equal(run?.result.kind, kind, run?.result.text)
      return run.result.text
    }

    await run({ phase, ctx, agents, create, command, model, requests, memory, workspace })
  } finally {
    await ctx.fiber.dispose()
  }
}

export async function turn(agent, text, source = { kind: 'user' }) {
  const start = agent.session.seq
  agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source })
  await agent.whenIdle()
  const end = agent.session.ownEvents().findLast(e => e.type === 'turn/end' && e.seq >= start)
  assert.deepEqual(end?.data.reason, { kind: 'completed' })
}

export function reminders(messages) {
  return messages.filter(message => message.source?.kind === 'dsh-memory')
}

export function* callTool(name, args) {
  yield { type: 'tool-call-delta', index: 0, id: randomUUID(), name, argumentsDelta: JSON.stringify(args) }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

async function exercise({ phase, ctx, agents, create, command, model, requests }) {
  let result
  let approval
  ctx.on('user-questions/request', async request => {
    const [q] = request.questions
    approval = q
    return { answers: [{ id: q.id, selected: [q.intent.approve] }] }
  })
  ctx.on('tools/result', (_, outcome) => { result = outcome })
  model(function* () {
    if (requests.length === 1) yield* callTool('memory', { action: 'list' })
    else if (phase === 'verify' && requests.length === 3) {
      yield* callTool('memory', { action: 'save', scope: 'global', text: '简洁回复' })
    } else yield { type: 'finish', reason: { kind: 'stop' } }
  })

  if (phase === 'add') await command(await create('writer'), `add ${note}`)
  const reader = phase === 'resume'
    ? (await agents.resume({ resumeSessionId: 'reader' })).agent
    : await create(phase === 'add' ? 'reader' : 'after-deletion')
  if (phase === 'resume') {
    assert.equal(reminders(reader.session.deriveMessages()).length, 1, 'JSONL replay lost the memory message')
    assert.ok((await command(reader, 'list')).includes(note))
  }
  await turn(reader, '测试')
  assert.equal(requests.length, 2)
  assert.ok(requests[0].tools.some(tool => tool.name === 'memory'))
  assert.equal(requests[1].messages.at(-1).role, 'tool')
  assert.equal(result?.isError, false, result?.error?.message)
  const hints = reminders(requests[0].messages)
  if (phase === 'verify') {
    assert.equal(hints.length, 0)
    assert.deepEqual(result.value.entries, [])
    await turn(reader, '全局记住：简洁回复')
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
}
