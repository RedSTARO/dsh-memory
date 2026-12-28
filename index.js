import { randomUUID } from 'node:crypto'
import { Config, snapshot as configSnapshot } from './lib/config.js'
import { z } from 'zod'
import { memoryCommand } from './lib/command.js'
import { domainSpec, Memory, MemoryError } from './lib/memory.js'
import { memoryTool } from './lib/tool.js'
import { digest, excerpt, prompt, registerCapture } from './lib/capture.js'
import { inputKind, memorySource, originalAppend } from './lib/sources.js'
import { workspaceOf } from './lib/workspace.js'
import { searchHistory } from './lib/history.js'
import { Learner } from './lib/learning.js'
import { registerWorkspaceSettings } from './lib/workspace-settings.js'
import { declinesRecall, optsOut, safeExcerpt, safeNote } from './lib/safety.js'

export const name = memorySource
export const inject = ['profileContext', 'agents', 'commands', 'sessionProjections', 'storageDomain', 'tools', 'workspaceRegistry']
export { Config }

const historyRequest = /(?:之前|上次|以前|先前|前面|历史|过往|过去|刚才|另一个).{0,12}(?:对话|聊天|会话|说过|讨论|聊过|你说|提到)|(?:查|搜|回顾|找|回忆).{0,8}(?:会话|聊天记录|对话记录)|\b(?:previous|last|past|old|earlier|prior) (?:sessions?|chats?|conversations?|discussions?)\b|\bchat history\b/iu

// Do not cache transcripts or mark a proposed reminder as read. The host folds only
// committed events, including on resume, after a failed step and after compaction.
const projection = {
  key: 'dshMemory', stateVersion: 7,
  stateSchema: z.object({
    turn: z.int().nullable(), owner: z.boolean(), blocked: z.boolean(),
    children: z.array(z.string()), delegated: z.boolean(),
    privateTurn: z.boolean(), noRecall: z.boolean(), history: z.boolean(),
    last: z.string().nullable(), lastSeq: z.int().nullable(),
  }),
  init: () => ({ turn: null, owner: false, blocked: false, children: [], delegated: false, privateTurn: false, noRecall: false, history: false, last: null, lastSeq: null }),
  apply(state, event) {
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      return { ...state, turn: event.type === 'turn/start' ? event.seq : null, owner: false, blocked: false, children: [], delegated: false, privateTurn: false, noRecall: false, history: false }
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
    const kind = inputKind(message, state.children)
    if (kind === 'context' && message.source.kind === name) return { ...state, last: digest(prompt(message)), lastSeq: event.seq }
    if (state.turn == null) return state
    // A child created by this owner turn may report back mid-task. This is not
    // a peer-session relay: the parent keeps read access, but writes need review.
    if (kind === 'context') return state
    if (kind === 'blocked' || !originalAppend(event)) return { ...state, blocked: true }
    if (kind === 'child') return { ...state, delegated: true }
    const text = prompt(message)
    const history = historyRequest.test(text) && !/(?:不要|别|禁止|无需|不许|勿).{0,20}(?:查|搜|访问|历史|会话)|\b(?:don['’]?t|do not|never)\b/iu.test(text)
    return { ...state, owner: true, privateTurn: state.privateTurn || !excerpt(message), noRecall: state.noRecall || declinesRecall(text), history }
  },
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
  const options = configSnapshot(config)
  ctx.inject?.(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const domain = await ctx.storageDomain.open(domainSpec(ctx.profileContext.name))
  const lifetime = new AbortController()
  let learner
  const memory = new Memory(domain, options, workspace => learner.invalidate(workspace))
  ctx.effect(() => async () => {
    lifetime.abort()
    try { await learner?.close(); await memory.drain() } finally { await domain.close() }
  })
  const declined = new WeakMap()
  const admitted = new WeakMap()
  const state = await ctx.sessionProjections.register(projection)
  learner = new Learner(ctx, memory, options, lifetime.signal,
    (workspace, agent) => !lifetime.signal.aborted && workspace === workspaceOf(ctx, agent) && canRecall(agent))
  const admission = new Set(['autoLearn', 'defaultMode', 'learnOnCompaction', 'includeAssistant', 'autoReview', 'verifyAll', 'learnConfidence'])
  let historyScope = new AbortController()
  ctx.on('loader/volatile-update', () => {
    const next = configSnapshot(config)
    const changed = Object.keys(next).filter(key => options[key] !== next[key])
    Object.assign(options, next)
    learner.refresh(changed)
    if (changed.some(key => key.startsWith('history') || key === 'defaultMode')) {
      historyScope.abort()
      historyScope = new AbortController()
    }
    if (changed.some(key => admission.has(key))) {
      memory.policyChanged().catch(() => ctx.logger.warn('dsh-memory: unable to invalidate previous learning jobs'))
    }
  })

  async function run(agent, input, signal, human) {
    const workspace = workspaceOf(ctx, agent)
    if (!workspace) throw new MemoryError('请在已登记工作区中使用未归档的独立会话。')
    const start = human ? null : state.stateOf(agent.session).turn
    const check = () => {
      signal.throwIfAborted()
      lifetime.signal.throwIfAborted()
      if (workspace !== workspaceOf(ctx, agent)) throw new MemoryError('工作区已更改，请重试。')
      if (human) return
      if (agent.status !== 'running' || ctx.agents.currentInitiator() !== agent) {
        throw new MemoryError('记忆工具仅供当前会话正在运行的助手调用。')
      }
      if (memory.mode(workspace) !== 'off' && !canRecall(agent)) throw new MemoryError('当前预设未直接提供记忆工具。')
      const current = state.stateOf(agent.session)
      if (current.blocked) throw new MemoryError('本轮包含访客、外部转发或身份未确认的消息，请在新的独立用户轮次中操作记忆。')
      if (start == null || current.turn !== start || !current.owner) {
        throw new MemoryError('记忆工具仅在工作区所有者直接发起的轮次可用。')
      }
      if (current.noRecall) throw new MemoryError('本轮用户已要求不使用记忆。')
      if (declined.get(agent) === start && ['save', 'update', 'forget'].includes(input?.action)) {
        throw new MemoryError('用户未确认更改，本轮不再写入记忆。')
      }
      if (input?.action === 'save' || input?.action === 'update') {
        const fence = admitted.get(agent)
        if (!fence || fence.turn !== start || fence.workspace !== workspace || fence.generation !== memory.generation(workspace)) {
          throw new MemoryError('本轮记忆设置或内容已变化，旧上下文不能写回，确认已失效。请在下一轮重试。')
        }
      }
      if ((input?.action === 'save' || input?.action === 'update') && (current.privateTurn
        || (input.text !== undefined && !safeNote(input.text)))) {
        throw new MemoryError('本轮要求不记忆或内容可能敏感，未保存。')
      }
      if (input?.action === 'history' && (!current.history || current.delegated || current.privateTurn)) {
        throw new MemoryError('仅在用户明确要求检索此前会话时可用。请用户直接用 /memory history 关键词。')
      }
      return current.delegated
    }
    if (human && ['wait', 'review'].includes(input.action)) {
      check()
      const route = agent.model?.current()
      learner.recover(workspace, agent, route)
      if (input.action === 'review') {
        if (!learner.enqueue(workspace, agent, route, 'review')) {
          throw new MemoryError('无法排队整理。请检查 /memory status，需使用 auto 模式、可用模型和记忆工具。')
        }
        return { status: 'queued' }
      }
      await learner.wait(workspace, signal)
      check()
      return { status: 'idle', mode: memory.mode(workspace), background: learner.status(workspace) }
    }
    if (input?.action === 'history') {
      check()
      const generation = memory.generation(workspace)
      const permitted = () => {
        check()
        return memory.mode(workspace) !== 'off' && memory.historyEnabled(workspace) && memory.generation(workspace) === generation
      }
      if (!permitted()) throw new MemoryError('过往会话检索尚未开启。用户可用 /memory history on 显式开启，记忆模式不能为 off。')
      if (!z.strictObject({ action: z.literal('history'), query: z.string().trim().min(1).max(160) }).safeParse(input).success) {
        throw new MemoryError('请提供 1–160 字符的历史检索关键词。')
      }
      const hits = await searchHistory(ctx, workspace, agent, input.query,
        AbortSignal.any([signal, lifetime.signal, historyScope.signal]), permitted, options)
      if (!permitted()) throw new MemoryError('检索权限已更改。')
      return { status: 'history', hits }
    }
    let semanticIds
    if (input?.action === 'search' && typeof input.query === 'string' && input.query.length <= 480) {
      check()
      if (human || !state.stateOf(agent.session).privateTurn) {
        semanticIds = await learner.semantic(workspace, agent, input.query, agent.model?.current(), signal, input.scope)
      }
    }
    const result = await memory.run(workspace, input, {
      human, check, agent, semanticIds,
      approve: async change => {
        let accepted = false
        try {
          accepted = await confirmChange(ctx, agent, AbortSignal.any([signal, lifetime.signal]), change)
          return accepted
        } finally {
          if (!accepted && state.stateOf(agent.session).turn === start) {
            declined.set(agent, start)
            denyCapture?.(agent.session)
          }
        }
      },
    })
    if (result.status === 'mode') result.background = learner.status(workspace)
    return result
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
    // ToolDefinition.origin is DSH's public host-derivation chain. A matching
    // name alone, a hidden tool or a temporarily absent root grants no access.
    try {
      const seen = new Set()
      for (let tool = ctx.tools.get(writable.name, agent); tool && !seen.has(tool); tool = tool.origin) {
        if (tool === writable || tool === readonly) return true
        seen.add(tool)
      }
    } catch { /* The registry is unavailable. */ }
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
  registerWorkspaceSettings(ctx, memory, lifetime.signal)
  const denyCapture = registerCapture(ctx, learner, memory, workspaceOf, canRecall)

  ctx.on('agent/pre-step', async ({ agent, signal, modelSelection, messages }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted || lifetime.signal.aborted) return decision
    try {
      const incoming = decision.messages.filter(message => inputKind(message) === 'owner')
      if (!incoming.length || decision.messages.some(message => inputKind(message) === 'blocked')
        || !Array.isArray(messages) || messages.some(message => inputKind(message) === 'blocked')
        || incoming.some(message => !messages.some(original => original.id === message.id
          && inputKind(original) === 'owner' && prompt(original) === prompt(message)))) return decision
      const workspace = workspaceOf(ctx, agent)
      if (!workspace) return decision
      const current = state.stateOf(agent.session)
      if (current.blocked) return decision
      if (admitted.get(agent)?.turn !== current.turn) {
        admitted.set(agent, { turn: current.turn, workspace, generation: memory.generation(workspace) })
      }
      const raw = incoming.map(prompt).join('\n')
      if (current.noRecall || declinesRecall(raw)) return decision
      const query = incoming.every(excerpt) ? safeExcerpt(raw).slice(0, 4096).toWellFormed() : ''
      const route = modelSelection ?? agent.model?.current()
      let ids = []
      if (query && !current.privateTurn && !optsOut(raw)) {
        learner.recover(workspace, agent, route)
        if (options.autoRecall && memory.mode(workspace) === 'auto' && canRecall(agent)) await learner.catchUp(workspace, signal)
        if (options.autoRecall) ids = await learner.semantic(workspace, agent, query, route, signal, options.recallGlobal ? undefined : 'project')
      }
      const snapshot = await memory.recall(workspace, query, () => canRecall(agent), ids)
      const latest = state.stateOf(agent.session)
      if (signal.aborted || lifetime.signal.aborted || workspace !== workspaceOf(ctx, agent)
        || latest.turn !== current.turn || latest.blocked || latest.noRecall) return decision
      const message = reminder(snapshot, current.last)
      if (message) return { ...decision, messages: [...decision.messages, message] }
    } catch {
      // Optional recall must not end a user's turn or leak note contents in diagnostics.
      ctx.logger.warn('dsh-memory: memory recall unavailable; continuing without notes')
    }
    return decision
  })
}
