import { integer } from './config.js'
import { MemoryError } from './memory.js'
import { optsOut, safeExcerpt } from './safety.js'

// These host notices may accompany a genuine user prompt. They are never
// searchable. Reject mixed turns with relays, guest replies or unknown drivers.
const notices = new Set([
  'runtime-context', 'time-context', 'latest-reminder', 'dsh-memory', 'agent-instructions',
  'skill-catalog', 'skill-invocation', 'model-selection', 'plan-mode', 'working-directory',
  'repeat-tool-reminder', 'compact-checkpoint',
])

function topLevel(header, cwd) {
  // Ordinary forks and rewind replacements can be top-level despite parentSession.
  return header?.cwd === cwd && (header.origin === undefined || header.origin === 'rewind')
    && (header.delegationDepth === undefined || header.delegationDepth === 0)
}

function sameSession(header, target) {
  return header?.id === target.id && header.createdAt === target.createdAt && topLevel(header, target.cwd)
    && header.origin === target.origin && header.parentSession === target.parentSession && header.isSeeded === target.isSeeded
}

function match(text, { phrase, terms, chars }) {
  const lower = text.toLowerCase()
  const exact = lower.indexOf(phrase)
  const offsets = terms.map(term => lower.indexOf(term)).filter(offset => offset >= 0)
  if (exact < 0 && !offsets.length) return
  const offset = exact >= 0 ? exact : Math.min(...offsets)
  const width = chars - 2
  const lead = Math.max(0, Math.min(48, width - phrase.length))
  let start = Math.max(0, Math.min(text.length - width, offset - lead))
  let end = start + width
  // Clip without cutting a surrogate pair in half. Lowercasing can expand
  // some characters; never return an excerpt that missed the matching word.
  if (/[\uDC00-\uDFFF]/u.test(text[start])) start++
  if (/[\uDC00-\uDFFF]/u.test(text[end])) end--
  const snippet = (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
  if (!terms.some(term => snippet.toLowerCase().includes(term)) || safeExcerpt(snippet) !== snippet) return
  return { score: offsets.length + Number(exact >= 0), text: snippet }
}

function visibleText(blocks) {
  if (!Array.isArray(blocks) || blocks.length > 96) return
  const parts = []
  let size = 0
  for (const block of blocks) {
    if (block.type !== 'text') continue
    if (typeof block.text !== 'string' || (size += block.text.length) > 16_384) return
    parts.push(block.text)
  }
  const raw = parts.join('\n')
  if (!raw.trim()) return ''
  // Check before shortening, including secrets and opt-outs split across blocks.
  if (parts.length > 1) {
    const joined = parts.join('')
    if (!safeExcerpt(joined) || optsOut(joined)) return
  }
  const cleaned = safeExcerpt(raw).replace(/\s+/gu, ' ')
  if (!cleaned || optsOut(raw.replace(/\s+/gu, ' ')) || optsOut(cleaned)
    || /[\p{Cc}\p{Cf}]/u.test(cleaned.replaceAll('\u200d', ''))) return
  return cleaned
}

// Only a complete, successfully closed owner turn can publish hits. Buffer
// candidates until turn/end: a later guest message or opt-out vetoes both sides.
function scan(events, sessionId, criteria, check) {
  const hits = []
  let turn
  for (const event of events) {
    const { type, data, time: at, seq } = event
    if (type === 'turn/start') {
      turn = Number.isSafeInteger(data.turn) ? { id: data.turn, owner: false, hits: [] } : undefined
      continue
    }
    if (!turn) continue
    if (type === 'turn/end') {
      if (turn.owner && turn.id === data.turn && data.reason?.kind === 'completed') hits.push(...turn.hits)
      turn = undefined
      continue
    }
    if (type !== 'user/message' && type !== 'assistant/message') continue
    check()
    const user = type === 'user/message'
    const message = user ? data : data.message
    const source = message?.source
    if (!source || (source.principal !== undefined && source.principal?.kind !== 'owner')) {
      turn = undefined
      continue
    }
    if (user && notices.has(source.kind)) continue
    if (event.surfaceOp !== 'append' || event.sourceEventSeqs !== undefined || source.form !== undefined
      || (user ? message.role !== 'user' || source.kind !== 'user'
        : message.role !== 'assistant' || source.kind !== 'model' || !turn.owner || data.interrupted || data.turn !== turn.id)) {
      turn = undefined
      continue
    }
    const cleaned = visibleText(message.content)
    if (cleaned === undefined) { turn = undefined; continue }
    if (!cleaned) continue
    if (user) turn.owner = true
    else if (message.content.some(block => block.type === 'tool-call')) continue
    const hit = match(cleaned, criteria)
    if (hit && Number.isSafeInteger(at) && at >= 0) turn.hits.push({ sessionId, seq, role: message.role, at, ...hit })
  }
  return hits
}

// The stock rc.2 host has FTS disabled (and its semantic snippets can include
// tool arguments). Use point observations, never a corpus scan or a second
// index. DSH itself can open a whole cold log; request only its bounded suffix
// at the observed cut, skipping inherited messages and synthetic tail repairs.
export async function searchHistory(ctx, workspaceId, agent, query, signal, permitted, config = {}) {
  const sessionLimit = integer(config, 'historySessions')
  const eventLimit = integer(config, 'historyEvents')
  const hitLimit = integer(config, 'historyHits')
  const timeoutMs = integer(config, 'historyTimeoutMs')
  const denied = new MemoryError('工作区或过往会话检索权限已变更，请重新确认。')
  const timeout = new MemoryError('过往会话检索超时，请稍后重试。')
  const unavailable = new MemoryError('过往会话检索暂不可用，请稍后重试。')
  const deadline = performance.now() + timeoutMs
  const controller = new AbortController()
  function checkTime() {
    signal.throwIfAborted()
    if (controller.signal.aborted || performance.now() >= deadline) throw timeout
  }
  function check() {
    checkTime()
    let allowed
    try { allowed = permitted() } catch { throw denied }
    if (allowed !== true) throw denied
    checkTime()
  }
  check()
  if (typeof query !== 'string' || query.length > 160 || !/[\p{L}\p{N}]/u.test(query)
    || safeExcerpt(query) !== query.trim() || optsOut(query)) {
    throw new MemoryError('请提供不含敏感信息的检索关键词（最多 160 字符）。')
  }
  const phrase = query.trim().replace(/\s+/gu, ' ').toLowerCase()
  const terms = [...new Set(phrase.split(' '))].filter(term => /[\p{L}\p{N}]/u.test(term)).slice(0, 12)
  const criteria = { phrase, terms, chars: integer(config, 'historyChars') }
  const timer = setTimeout(() => controller.abort(timeout), timeoutMs)
  const stop = AbortSignal.any([signal, controller.signal])
  const { promise: interrupted, reject } = Promise.withResolvers()
  const abort = () => reject(stop.reason)
  stop.addEventListener('abort', abort, { once: true })

  function scope() {
    check()
    const workspace = ctx.workspaceRegistry.get(workspaceId)
    const caller = agent.session.header
    if (!workspaceId || workspace?.id !== workspaceId || !workspace.path || caller?.id !== agent.id
      || !topLevel(caller, workspace.path)) throw denied
    const archivedIds = ctx.workspaceRegistry.archivedSessionIds
    if (!Array.isArray(archivedIds)) throw denied
    const archived = new Set(archivedIds)
    const ids = new Set(workspace.sessionIds)
    if (!ids.has(agent.id) || archived.has(agent.id)) throw denied
    return workspace.getSessionHeaders().filter(header => header.id !== agent.id && ids.has(header.id)
      && !archived.has(header.id) && topLevel(header, caller.cwd))
  }

  async function run() {
    const service = ctx.get('sessionQuery')
    if (!service?.observeSession) throw unavailable
    const targets = scope().filter(header => Number.isSafeInteger(header.createdAt) && header.createdAt >= 0 && typeof header.id === 'string'
      && /^[\w.:-]{1,128}$/u.test(header.id) && safeExcerpt(header.id))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, sessionLimit)
    const hits = []
    let failures = 0
    for (const target of targets) {
      const allowed = () => scope().some(header => sameSession(header, target))
      if (!allowed()) continue
      try {
        const lease = await service.observeSession(target.id, { signal: stop, projectionMode: 'none' })
        try {
          if (!allowed()) continue
          const { header, inheritedEventCount: inherited, cursor, persistedEventCount, data } = lease
          if (!sameSession(header, target) || !sameSession(data.header, target) || inherited !== data.inheritedEventCount
            || !Number.isSafeInteger(inherited) || inherited < 0
            || (!header.isSeeded && inherited !== 0) || !Number.isSafeInteger(cursor)) continue
          const end = Math.min(cursor + 1, persistedEventCount ?? cursor + 1)
          if (!Number.isSafeInteger(end) || end <= inherited) continue
          const start = Math.max(inherited, end - eventLimit)
          check()
          const events = await Promise.race([data.readEvents(start, end), interrupted])
          if (!allowed() || !sameSession(data.header, target) || inherited !== data.inheritedEventCount
            || events.length !== end - start || events.some((event, i) => event.seq !== start + i)) continue
          hits.push(...scan(events, target.id, criteria, checkTime))
        } finally {
          lease[Symbol.dispose]()
        }
      } catch (error) {
        check()
        if (error === denied || error === timeout) throw error
        failures++ // An unreadable session must not poison healthy siblings or leak diagnostics.
      }
    }
    if (failures && failures === targets.length) throw unavailable
    return { hits, targets }
  }

  try {
    // Race even a provider that ignores cancellation. A late observation still
    // reaches its finally block and is released before any body can be read.
    const { hits, targets } = await Promise.race([run(), interrupted])
    const current = scope()
    const visible = new Set(targets.filter(target => current.some(header => sameSession(header, target))).map(header => header.id))
    const seen = new Set(), result = []
    for (const { score, ...hit } of hits.sort((a, b) => b.score - a.score || b.at - a.at || b.seq - a.seq)) {
      if (!visible.has(hit.sessionId) || seen.has(hit.text)) continue
      seen.add(hit.text)
      result.push(hit)
      if (result.length === hitLimit) break
    }
    check()
    return result
  } catch (error) {
    signal.throwIfAborted()
    if (error === denied || error === timeout) throw error
    throw unavailable
  } finally {
    stop.removeEventListener('abort', abort)
    clearTimeout(timer)
  }
}
