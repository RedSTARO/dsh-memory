import { createHash } from 'node:crypto'
import { optsOut, safeExcerpt } from './safety.js'
import { inputKind, modelReply, originalAppend } from './sources.js'

export const prompt = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
export const digest = text => createHash('sha256').update(text).digest('hex')
export const routeKey = route => digest(JSON.stringify([route.provider, route.model]))

// Check both forms so splitting a secret or an opt-out across text blocks
// cannot evade the checks. Only the version with original boundaries is used.
export function excerpt(message) {
  const raw = prompt(message)
  const joined = message.content.filter(block => block.type === 'text').map(block => block.text).join('')
  if (optsOut(raw) || (joined !== raw && (optsOut(joined) || !safeExcerpt(joined)))) return ''
  return safeExcerpt(raw)
}

// Read only the message positions selected at admission. A restart reopens the
// same Session; neither the projection cache nor the pending queue needs a
// second copy of user text. Old receipts must not match a different lifecycle.
export async function readMessages(session, ticket, signal, allowed = () => true) {
  if (session.id !== ticket.sessionId || session.header.id !== ticket.sessionId || session.header.createdAt !== ticket.createdAt) return []
  if (!Number.isSafeInteger(ticket.endSeq) || !Number.isSafeInteger(session.seq)
    || ticket.endSeq >= session.seq || !session.isOwnSeq(ticket.endSeq) || !allowed()) return []
  signal.throwIfAborted()
  const [end] = await session.readEvents(ticket.endSeq, ticket.endSeq + 1)
  // The KV reservation and the session log have independent durability barriers.
  // A repaired/interrupted tail after a crash is not a successful turn.
  if (end?.type !== 'turn/end' || end.seq !== ticket.endSeq || end.time !== ticket.endTime
    || end.data.reason.kind !== 'completed') return []
  const users = [], assistants = []
  for (const seq of ticket.seqs) {
    signal.throwIfAborted()
    if (!session.isOwnSeq(seq) || seq >= ticket.endSeq || !allowed()) return []
    const [event] = await session.readEvents(seq, seq + 1)
    if (!event || event.seq !== seq || !originalAppend(event) || !allowed()) return []
    if (event.type === 'user/message' && inputKind(event.data) === 'owner') {
      const text = excerpt(event.data)
      if (!text) return []
      users.push({ role: 'user', seq, text, at: event.time })
    } else if (event.type === 'assistant/message' && !event.data.interrupted && modelReply(event.data.message)) {
      const text = excerpt(event.data.message)
      if (text) assistants.push({ role: 'assistant', seq, text })
    } else return []
  }
  // Keep user evidence ahead of commentary. Never join discontiguous fragments
  // into one fabricated quote. Prefer the latest correction on very long turns.
  const selected = []
  let remaining = 22_000
  for (const item of [...users.reverse(), ...assistants.reverse()]) {
    if (!remaining) break
    const limit = Math.min(remaining, item.role === 'user' ? 8000 : 2400)
    const text = item.text.slice(0, limit).toWellFormed()
    selected.push({ ...item, text })
    remaining -= text.length
  }
  return selected.sort((a, b) => a.seq - b.seq)
}

function freshTurn() {
  return { users: [], replies: [], claims: new Map(), denied: false, delegated: false, children: [] }
}

function compactPositions(turn) {
  return [...turn.users.slice(-24), ...turn.replies.slice(-24)].sort((a, b) => a - b)
}

// These are live eligibility receipts, not history-derived permissions. A cold
// replay, fork seed or HMR while a turn is running never opts old text in.
export function registerCapture(ctx, learner, memory, workspaceOf, canRecall) {
  const recent = new WeakMap()
  const active = new WeakMap()
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    const frame = active.get(agent.session)
    if (!frame || frame.denied) return
    if (!memory.config.autoLearn) { frame.denied = true; return }
    const kind = inputKind(message, frame.children)
    if (kind === 'blocked') frame.denied = true
    if (kind === 'owner') {
      // A model switch or compaction may await work before user/message commits.
      // Policy at claim time and at admission has to be the same.
      try {
        const workspace = workspaceOf(ctx, agent)
        if (!workspace || !message.id || !excerpt(message) || memory.mode(workspace) !== 'auto') { frame.denied = true; return }
        const stamp = `${workspace}/${memory.generation(workspace)}`
        if (frame.stamp && frame.stamp !== stamp) frame.denied = true
        frame.stamp = stamp
        frame.claims.set(message.id, digest(prompt(message)))
      } catch { frame.denied = true }
    }
  })

  function observe(session, event) {
    const frame = active.get(session)
    if (event.type === 'turn/start') {
      if (memory.config.autoLearn) active.set(session, freshTurn())
      else active.delete(session)
      return
    }
    const ending = event.type === 'turn/end'
    const compacting = event.type === 'compaction/start'
    if (ending) active.delete(session)
    if (!memory.config.autoLearn || (compacting && memory.config.learnOnCompaction === false)) return
    if (!compacting && (!frame || frame.denied)) return
    if (event.type === 'subagent/catalog' && frame.users.length && event.data.mode === 'continuable'
      && typeof event.data.childId === 'string') {
      frame.children.push(event.data.childId)
      return
    }
    if (!ending && !compacting && !['user/message', 'assistant/message', 'tool/call'].includes(event.type)) return
    if (event.type === 'tool/call') {
      // A rejected global write, a history read, or a forget request must not
      // be retried behind the user's back as a new project memory.
      if (event.data.name === 'memory') {
        try {
          const args = JSON.parse(event.data.arguments)
          if (args.scope === 'global' || ['update', 'forget', 'history'].includes(args.action)
            || (args.action === 'save' && frame.delegated)) frame.denied = true
        } catch { frame.denied = true }
      }
      return
    }
    if (event.type === 'assistant/message') {
      if (memory.config.includeAssistant !== false && !event.data.interrupted && frame.users.length && !frame.delegated
        && modelReply(event.data.message) && originalAppend(event)
        && event.data.message.content.some(block => block.type === 'text')) {
        frame.replies.push(event.seq)
        if (frame.replies.length > 24) frame.replies.shift()
      }
      return
    }
    if (event.type === 'user/message') {
      const msg = event.data
      const kind = inputKind(msg, frame.children)
      if (kind === 'context') return
      if (kind === 'blocked' || !originalAppend(event)) { frame.denied = true; return }
      if (kind === 'child') {
        frame.delegated = true
        if (frame.snapshot) frame.snapshot.seqs = frame.snapshot.seqs.filter(seq => !frame.replies.includes(seq))
        frame.replies = []
        return
      }
      // A pre-step hook may add or rewrite messages. An owner-shaped append
      // alone is not permission to learn text that never left the inbox.
      if (!excerpt(msg) || frame.claims.get(msg.id) !== digest(prompt(msg))) { frame.denied = true; return }
      frame.claims.delete(msg.id)
    }
    if (ending && (event.data.reason.kind !== 'completed' || !frame?.users.length)) return
    if (compacting && (frame?.denied || (event.data.turn != null && !frame?.claims.size && !frame?.users.length))) return
    const agent = ctx.agents.get(session.id)
    if (agent?.session !== session) return
    const workspace = workspaceOf(ctx, agent)
    if (!workspace || memory.mode(workspace) !== 'auto' || !canRecall(agent)) {
      if (frame) frame.denied = true
      return
    }
    const generation = memory.generation(workspace)
    if (frame?.stamp && frame.stamp !== `${workspace}/${generation}`) { frame.denied = true; return }
    // user/message is committed just before request/header. On a route change
    // the old header belongs to the previous step; never send new input to it.
    const route = event.type === 'user/message' ? agent.model.current() : session.requestHeader()?.config ?? agent.model.current()
    if (!route) return
    const key = `${workspace}/${generation}/${routeKey(route)}`
    if (frame?.key && frame.key !== key) { frame.denied = true; return }
    if (event.type === 'user/message') {
      if (frame.snapshot?.key !== key) frame.snapshot = undefined
      frame.key = key
      frame.users.push(event.seq)
      if (frame.users.length > 24) frame.users.shift()
      return
    }

    const previous = recent.get(session)
    const prior = previous?.key === key ? previous.seqs : []
    const positions = frame?.key === key ? compactPositions(frame) : []
    const window = [...prior, ...positions].slice(-48)
    if (compacting) {
      // compaction/start precedes the summarizer; the actual shadowedRange is
      // not published until afterwards. Only use our admitted, still visible slice.
      const visible = new Set(session.surface.nodes)
      const snapshot = window.filter(seq => visible.has(seq))
      if (!snapshot.length || snapshot.at(-1) === previous?.lastCompacted) return
      if (frame) {
        // Do not give unfinished turns write authority. Freeze only positions;
        // a later opt-out, guest steer or failed turn can still veto extraction.
        const earlier = frame.snapshot?.key === key ? frame.snapshot.seqs : []
        frame.snapshot = { key, seqs: [...new Set([...earlier, ...snapshot])].slice(-48) }
      } else {
        recent.set(session, { key, seqs: prior, lastCompacted: snapshot.at(-1), end: previous.end })
        learner.enqueue(workspace, agent, route, 'compaction', snapshot, previous.end)
      }
    } else {
      const snapshot = frame.snapshot?.key === key ? frame.snapshot.seqs : []
      const end = { endSeq: event.seq, endTime: event.time }
      if (snapshot.length) learner.enqueue(workspace, agent, route, 'compaction', snapshot, end)
      recent.set(session, { key, seqs: window, end, lastCompacted: snapshot.at(-1) ?? previous?.lastCompacted })
      // A compaction halfway through a long turn cannot erase earlier evidence.
      if (positions.length) learner.enqueue(workspace, agent, route, 'turn', positions, end)
    }
  }

  ctx.on('session/event', (session, event) => {
    try { observe(session, event) } catch {
      active.delete(session)
      ctx.logger.warn('dsh-memory: skipped unavailable learning input')
    }
  })
  return session => {
    const frame = active.get(session)
    if (frame) frame.denied = true
  }
}
