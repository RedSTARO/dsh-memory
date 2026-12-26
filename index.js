import { createHash, randomUUID } from 'node:crypto'
import schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { memoryCommand } from './lib/command.js'
import { domainSpec, Memory, MemoryError, MODES } from './lib/memory.js'
import { memoryTool } from './lib/tool.js'

export const name = 'dsh-memory'
export const inject = ['profileContext', 'agents', 'commands', 'sessionProjections', 'storageDomain', 'tools', 'workspaceRegistry']
export const Config = schema.object({
  defaultMode: schema.union(MODES).default('auto').description('新工作区默认模式：auto 读写，readonly 只读，off 关闭。'),
  maxEntries: schema.natural().min(1).max(500).default(200).description('每个工作区及全局各自的记忆条数上限。'),
  maxRecall: schema.natural().min(1).max(12).default(5).description('单次自动召回的最大条数。'),
  recallChars: schema.natural().min(800).max(8000).default(1600).description('单次召回的最大 UTF-16 长度（含提示和元数据）。'),
})

function isExternal({ source }) {
  return (source.principal != null && source.principal.kind !== 'owner')
    || ['agent-message', 'team-message', 'user-question-reply'].includes(source.kind)
}

function prompt(message) {
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

// Do not cache transcripts or mark a proposed reminder as read. The host folds only
// committed events, including on resume, after a failed step and after compaction.
const projection = {
  key: 'dshMemory', stateVersion: 3,
  stateSchema: z.object({
    turn: z.int().nullable(), owner: z.boolean(), blocked: z.boolean(),
    children: z.array(z.string()), delegated: z.boolean(),
    last: z.string().nullable(), lastSeq: z.int().nullable(),
  }),
  init: () => ({ turn: null, owner: false, blocked: false, children: [], delegated: false, last: null, lastSeq: null }),
  apply(state, event) {
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      return { ...state, turn: event.type === 'turn/start' ? event.seq : null, owner: false, blocked: false, children: [], delegated: false }
    }
    if (event.type === 'subagent/catalog' && state.owner && event.data.mode === 'continuable'
      && typeof event.data.childId === 'string') {
      return { ...state, children: [...state.children, event.data.childId] }
    }
    if (state.lastSeq != null && event.surfaceOp?.op === 'replace'
      && event.sourceEventSeqs?.includes(state.lastSeq)) {
      state = { ...state, lastSeq: null, last: null }
    }
    if (event.type !== 'user/message') return state
    const message = event.data
    if (message.source.kind === name) return { ...state, last: digest(prompt(message)), lastSeq: event.seq }
    if (state.turn == null) return state
    // A child created by this owner turn may report back mid-task. This is not
    // a peer-session relay: the parent keeps read access, but writes need review.
    const { source } = message
    if (source.kind === 'subagent-settled' || (source.kind === 'agent-message' && source.channel == null
      && source.principal == null && state.children.includes(source.senderSessionId))) {
      return { ...state, delegated: true }
    }
    if (isExternal(message)) return { ...state, blocked: true }
    if (message.source.kind !== 'user') return state
    return { ...state, owner: true }
  },
}

function workspaceOf(ctx, agent) {
  if (!agent || ctx.agents.get(agent.id) !== agent) return
  const { origin, delegationDepth } = agent.session.header
  if (origin === 'subagent' || origin === 'side' || delegationDepth > 0) return
  if (ctx.workspaceRegistry.archivedSessionIds.includes(agent.id)) return
  return ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(agent.id))?.id
}

function reminder(snapshot, previous) {
  if (!snapshot.count && !previous) return
  const text = snapshot.text || 'DSH memory: disregard earlier memory hints. No current notes are being supplied.'
  if (digest(text) === previous) return
  return {
    id: randomUUID(), role: 'user',
    source: { kind: name, form: 'notice', summary: snapshot.count ? `召回 ${snapshot.count} 条记忆` : '不再使用先前的记忆' },
    content: [{ type: 'text', text }],
  }
}

// Blocking, one-off owner decision. Never infer cross-project permission from a
// substring in the prompt, a tool parameter or an answer to a previous question.
async function confirmChange(ctx, agent, signal, { scope, action, before, after }) {
  const questions = ctx.get('userQuestions')
  const approve = '确认本次更改'
  const reject = '取消'
  const verb = { save: '新增', update: '更改', forget: '删除' }[action]
  const target = scope === 'global' ? '全局记忆（影响所有工作区）' : '当前项目记忆'
  const describe = item => `${item.pinned ? '置顶 · ' : ''}${JSON.stringify(item.text)}`
  const detail = [
    before && `当前 ${before.id}：${describe(before)}`,
    after && `将保存：${describe(after)}`,
  ].filter(Boolean).join('\n')
  const id = randomUUID()
  try {
    if (!questions) throw new Error()
    const { answers } = await questions.ask({
      agent, signal, questions: [{
        id, question: `允许助手${verb}${target}吗？`, detail,
        options: [{ label: reject }, { label: approve }], intent: { kind: 'approval', approve, reject },
      }],
    })
    const [answer] = answers
    return answers.length === 1 && answer.id === id && !answer.custom
      && answer.selected.length === 1 && answer.selected[0] === approve
  } catch {
    signal.throwIfAborted()
    throw new MemoryError('无法取得用户确认，未更改记忆。请让用户通过 /memory 命令手动操作。')
  }
}

export async function apply(ctx, config = {}) {
  const domain = await ctx.storageDomain.open(domainSpec(ctx.profileContext.name))
  const lifetime = new AbortController()
  ctx.effect(() => () => {
    lifetime.abort()
    return domain.close()
  })
  const memory = new Memory(domain, Config(config))
  const state = await ctx.sessionProjections.register(projection)

  async function run(agent, input, signal, human) {
    const workspace = workspaceOf(ctx, agent)
    if (!workspace) throw new MemoryError('请在已登记工作区中使用未归档的独立会话。')
    const start = state.stateOf(agent.session).turn
    const check = () => {
      signal.throwIfAborted()
      lifetime.signal.throwIfAborted()
      if (workspace !== workspaceOf(ctx, agent)) throw new MemoryError('工作区已更改，请重试。')
      if (human) return
      if (agent.status !== 'running' || ctx.agents.currentInitiator() !== agent) {
        throw new MemoryError('记忆工具仅供当前会话正在运行的助手调用。')
      }
      const current = state.stateOf(agent.session)
      if (current.blocked) throw new MemoryError('本轮包含访客、外部转发或身份未确认的消息，请在新的独立用户轮次中操作记忆。')
      if (start == null || current.turn !== start || !current.owner) {
        throw new MemoryError('记忆工具仅在工作区所有者直接发起的轮次可用。')
      }
      return current.delegated
    }
    return memory.run(workspace, input, {
      human, check, agent,
      approve: change => confirmChange(ctx, agent, AbortSignal.any([signal, lifetime.signal]), change),
    })
  }

  const writable = memoryTool(run, false)
  const readonly = memoryTool(run, true)
  // ToolStep captures declarations before committing the user's message. Filter by
  // session and policy here; authorize the actual turn again at dispatch time.
  function toolFor(agent) {
    if (agent === undefined) return writable
    if (lifetime.signal.aborted) return
    try {
      const workspace = workspaceOf(ctx, agent)
      if (!workspace) return
      const mode = memory.mode(workspace)
      if (mode !== 'off') return mode === 'readonly' ? readonly : writable
    } catch {
      // A quarantined storage domain must not break ToolStep.capture for all tools.
      return undefined
    }
  }
  function canRecall(agent) {
    const seen = new Set()
    for (let tool = ctx.tools.get('memory', agent); tool && !seen.has(tool); tool = tool.origin) {
      if (tool === writable || tool === readonly) return true
      seen.add(tool)
    }
    return false
  }
  ctx.tools.include({
    get: (key, agent) => key === 'memory' ? toolFor(agent) : undefined,
    getAll(agent) {
      const tool = toolFor(agent)
      return tool ? [tool] : []
    },
  })
  ctx.commands.register(memoryCommand(run, canRecall))

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted || lifetime.signal.aborted) return decision
    const incoming = decision.messages.filter(message => message.source.kind === 'user')
    if (!incoming.length || decision.messages.some(isExternal)) return decision
    try {
      const workspace = workspaceOf(ctx, agent)
      if (!workspace) return decision
      const current = state.stateOf(agent.session)
      if (current.blocked) return decision
      const query = incoming.map(prompt).join('\n').slice(0, 4096)
      const snapshot = await memory.recall(workspace, query, () => canRecall(agent))
      if (signal.aborted || lifetime.signal.aborted || workspace !== workspaceOf(ctx, agent)) return decision
      const message = reminder(snapshot, current.last)
      if (message) return { ...decision, messages: [...decision.messages, message] }
    } catch {
      // Optional recall must not end a user's turn or leak note contents in diagnostics.
      ctx.logger.warn('dsh-memory: memory recall unavailable; continuing without notes')
    }
    return decision
  })
}
