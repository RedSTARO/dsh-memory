import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { readMessages, routeKey } from './capture.js'
import { Embeddings } from './embeddings.js'
import { consolidate, extract, rerank, verify } from './intelligence.js'
import { normalize, rank } from './recall.js'
import { MemoryError, optsOut, safeExcerpt, safeNote } from './safety.js'
import { integer } from './config.js'
import { member, registeredWorkspace, sameSession, ticketPeer } from './workspace.js'

function abortable(promise, signal) {
  signal.throwIfAborted()
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  return Promise.race([promise, cancelled]).finally(() => signal.removeEventListener('abort', abort))
}

function failure(error) {
  if (error?.name === 'TimeoutError' || error?.code === 'TIMEOUT') return 'timeout'
  if (error?.name === 'AbortError') return 'interrupted'
  if (error instanceof MemoryError) return error.message.includes('队列') ? 'queue' : 'storage'
  return 'model'
}

async function retry(operation, signal, allowed, config) {
  signal.throwIfAborted()
  if (!allowed()) throw new DOMException('Memory access changed', 'AbortError')
  try { return await operation() } catch (error) {
    if (config.retryTransient === false || !error?.retryable || signal.aborted || error.providerRetryAfterMs > 10_000) throw error
    await delay(Math.max(750, error.providerRetryAfterMs ?? 0), null, { signal })
    if (config.retryTransient === false || !allowed()) throw new DOMException('Memory access changed', 'AbortError')
    return operation()
  }
}

function candidates(entries, query, semantic = [], limit = 60) {
  return rank(entries, query, true, semantic).slice(0, limit).map(row => row.entry)
}

// With large notebooks, group nearby facts together instead of repeatedly
// showing the model only the most recent entries. Each item occurs once.
function reviewGroups(entries) {
  const remaining = new Map(entries.filter(item => item.source === 'auto' && !item.pinned && !item.manual)
    .sort((a, b) => b.updatedAt - a.updatedAt).map(item => [item.id, item]))
  const groups = []
  while (remaining.size > 1) {
    const anchor = remaining.values().next().value
    const group = candidates([...remaining.values()], anchor.text)
    if (remaining.size === group.length + 1) group.pop()
    for (const item of group) remaining.delete(item.id)
    groups.push(group)
  }
  return groups
}

function directQuote({ text, quote, evidence, updateId, confidence }, users) {
  // A substring can invert the sense of “do NOT use …”. Only unambiguous,
  // complete one-message statements qualify for the fast path.
  if (updateId || confidence < 0.93 || users.length !== 1 || users[0].seq !== evidence) return false
  const key = normalize(text)
  return key.length >= 4 && key === normalize(quote) && key === normalize(users[0].text)
    && !/[?？]|\b(?:if|should we|maybe|perhaps|suppose)\b|如果|是否|假设|例如|据说|或许|可能|这次|暂时/iu.test(text)
}

function state() {
  return {
    tail: Promise.resolve(), pending: new Set(), controller: new AbortController(),
    running: false, reviewing: false, completed: 0, failed: 0, changes: 0,
  }
}

export class Learner {
  #workspaces = new Map()

  constructor(ctx, memory, config, signal, canUse) {
    this.ctx = ctx
    this.memory = memory
    this.config = config
    this.signal = signal
    this.canUse = canUse
    this.embeddings = new Embeddings(config)
  }

  #state(workspace) {
    if (!this.#workspaces.has(workspace)) this.#workspaces.set(workspace, state())
    return this.#workspaces.get(workspace)
  }

  #eligible(ticket) {
    return this.config.autoLearn && Date.now() - ticket.at < integer(this.config, 'recoveryHours') * 3600000
      && (ticket.trigger !== 'compaction' || this.config.learnOnCompaction !== false)
  }

  refresh(changes) {
    // Cancel a ranking before it can send an old set of notes to a new service.
    if (changes.some(key => key.startsWith('embedding'))) {
      this.embeddings.clear()
      this.embeddings = new Embeddings(this.config)
    }
    if (changes.some(key => key.startsWith('embedding') || ['semanticRecall', 'recallGlobal', 'autoRecall', 'modelCandidates'].includes(key))) {
      for (const item of this.#workspaces.values()) {
        item.ranking?.abort()
        item.ranking = undefined
      }
    }
  }

  status(workspace) {
    const { pending, running, completed, failed, changes, lastAt, lastError, lastResult } = this.#state(workspace)
    const mode = this.memory.mode(workspace)
    const auxiliary = mode === 'auto' || mode === 'readonly'
    const model = !!this.ctx.get('llm')
    const parked = this.memory.tickets(workspace).filter(job => !pending.has(job.id) && this.#eligible(job)
      && job.generation === this.memory.generation(workspace)).length
    return {
      pending: pending.size, parked, running, completed, failed, changes, lastAt, lastError, lastResult,
      enabled: model && this.config.autoLearn && mode === 'auto', semantic: model && auxiliary && this.config.semanticRecall,
      recall: this.config.autoRecall !== false && mode !== 'off',
      vectorBackend: auxiliary ? this.embeddings.backend : undefined,
      embeddings: auxiliary && !!this.config.embeddingUrl, history: this.memory.historyEnabled(workspace),
    }
  }

  invalidate(workspace) {
    const closed = this.embeddings.clear()
    for (const [key, item] of this.#workspaces) {
      if (workspace && workspace !== key) continue
      item.controller.abort()
      item.controller = new AbortController()
    }
    return closed
  }

  async close() {
    const closed = this.invalidate(null)
    await Promise.allSettled([closed, ...[...this.#workspaces.values()].map(item => item.tail)])
  }

  async wait(workspace, signal) {
    const item = this.#state(workspace)
    // Finishing a turn can queue a follow-on consolidation.
    while (item.pending.size) await abortable(item.tail, AbortSignal.any([this.signal, signal]))
  }

  async catchUp(workspace, signal) {
    const item = this.#state(workspace)
    if (!item.pending.size || !this.config.catchUpMs) return
    try {
      await abortable(item.tail, AbortSignal.any([signal, this.signal, AbortSignal.timeout(this.config.catchUpMs)]))
    } catch { signal.throwIfAborted() }
  }

  async semantic(workspace, agent, query, route, signal, scope) {
    const status = this.status(workspace)
    if ((!status.semantic && !status.embeddings) || !route || !this.canUse(workspace, agent)
      || !safeExcerpt(query) || optsOut(query)) return []
    const safeQuery = safeExcerpt(query).slice(0, 4096).toWellFormed()
    const entries = this.memory.snapshot(workspace).filter(item => (!scope || item.scope === scope) && safeNote(item.text))
    if (!entries.length) return []
    const item = this.#state(workspace)
    item.ranking ??= new AbortController()
    const combined = AbortSignal.any([signal, this.signal, item.controller.signal, item.ranking.signal, AbortSignal.timeout(this.config.recallTimeoutMs)])
    let ids = []
    if (status.embeddings) {
      try {
        ids = await this.embeddings.rank(workspace, safeQuery, entries, combined)
        if (item.lastError === 'embedding') item.lastError = undefined
      } catch { item.lastError = 'embedding' }
    }
    const model = this.ctx.get('llm')
    if (!combined.aborted && model && status.semantic && this.canUse(workspace, agent)) {
      try {
        ids = await rerank(model, { ...route, allowed: () => !!this.ctx.get('llm') && this.canUse(workspace, agent) },
          safeQuery, candidates(entries, safeQuery, ids, integer(this.config, 'modelCandidates')), combined)
      } catch { item.lastError = 'semantic' }
    }
    return ids
  }

  enqueue(workspace, agent, route, trigger, seqs = [], end = {}) {
    if (!this.config.autoLearn || !this.ctx.get('llm') || (trigger === 'compaction' && this.config.learnOnCompaction === false)
      || !route?.provider || !route.model || !this.canUse(workspace, agent)
      || this.memory.mode(workspace) !== 'auto') return false
    const ticket = {
      id: randomUUID(), sessionId: agent.id, createdAt: agent.session.header.createdAt, at: Date.now(),
      routeKey: routeKey(route), trigger, seqs, ...end, generation: this.memory.generation(workspace),
    }
    return this.#submit(workspace, agent, route, ticket, false)
  }

  // A persisted job is not consent to scan a Session. Resume only exact admitted
  // event positions, on the same route, after another owner request or /memory wait.
  recover(workspace, agent, route) {
    if (!this.config.autoLearn || !route || !this.ctx.get('llm') || this.memory.mode(workspace) !== 'auto' || !this.canUse(workspace, agent)) return
    for (const ticket of this.memory.tickets(workspace)) {
      if (!this.#eligible(ticket)) continue
      if (ticket.routeKey !== routeKey(route) || (ticket.sessionId !== agent.id && !this.ctx.get('sessionQuery')?.observeSession)) continue
      this.#submit(workspace, agent, route, ticket, true)
    }
  }

  #submit(workspace, agent, route, ticket, recovered) {
    const item = this.#state(workspace)
    const review = ticket.trigger === 'review'
    if (item.pending.has(ticket.id) || (review && item.reviewing)) return true
    if (item.pending.size >= integer(this.config, 'maxPending') || this.signal.aborted) {
      item.lastError = 'queue'
      item.failed++
      return false
    }
    const signal = AbortSignal.any([this.signal, item.controller.signal])
    const registry = this.ctx.workspaceRegistry
    const valid = () => !signal.aborted && this.memory.mode(workspace) === 'auto' && this.memory.generation(workspace) === ticket.generation
      && this.#eligible(ticket) && member(registry, registeredWorkspace(registry, workspace), ticket.sessionId)
    const runnable = () => !!this.ctx.get('llm') && this.canUse(workspace, agent)
      && (ticket.sessionId === agent.id ? agent.session.header.createdAt === ticket.createdAt
        : !!ticketPeer(registry, workspace, agent, ticket))
    const allowed = () => valid() && runnable()
    item.pending.add(ticket.id)
    if (review) item.reviewing = true
    // Reserve immediately (before waiting for earlier LLM calls). No prompt body,
    // model account name, raw answer or secret ever enters the job record.
    const reservation = recovered ? Promise.resolve(true) : this.memory.schedule(workspace, ticket, valid)
    reservation.catch(() => {})
    item.tail = this.ctx.agents.withoutInitiator(() => item.tail.then(async () => {
      item.lastResult = 'skipped'
      if (!await reservation || this.signal.aborted) return
      item.running = true
      try {
        if (!valid()) {
          await this.memory.settle(workspace, ticket, null, allowed)
          return
        }
        // Losing this live runner isn't a revocation by the source workspace.
        // Leave its durable receipt for the next eligible owner on this route.
        if (!runnable()) return
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(this.config.learnTimeoutMs)])
        const result = await abortable(this.#process(workspace, agent, route, ticket, timeout, allowed), timeout)
        timeout.throwIfAborted()
        if (valid() && !runnable()) return
        const receipt = await this.memory.settle(workspace, ticket, result, allowed)
        if (receipt) {
          item.lastResult = receipt.changes
          item.completed++
          item.changes += receipt.changes
          if (receipt.full) item.lastError = 'capacity'
          if (receipt.due && allowed() && this.config.autoReview !== false) {
            // The receipt is already settled. Hand its queue slot to the
            // follow-up even at capacity 1, before wait() can see an idle gap.
            item.pending.delete(ticket.id)
            this.enqueue(workspace, agent, route, 'review')
          }
        }
      } catch (error) {
        // Teardown leaves metadata for a later restart; explicit policy changes
        // invalidate it. A normal failure finishes once, never on every prompt.
        if (!this.signal.aborted && (!valid() || runnable())) {
          await this.memory.settle(workspace, ticket, null, allowed)
        }
        throw error
      }
    }).catch(error => {
      if (!signal.aborted) {
        item.lastResult = 'failed'
        item.failed++
        item.lastError = failure(error)
        this.ctx.logger.warn(`dsh-memory: background ${ticket.trigger} failed (${item.lastError})`)
      }
    }).finally(() => {
      item.pending.delete(ticket.id)
      item.running = false
      item.lastAt = Date.now()
      if (review) item.reviewing = false
    }))
    return true
  }

  async #messages(workspace, agent, ticket, signal, allowed) {
    if (ticket.sessionId === agent.id) return readMessages(agent.session, ticket, signal, allowed)
    const query = this.ctx.get('sessionQuery')
    const target = ticketPeer(this.ctx.workspaceRegistry, workspace, agent, ticket)
    if (!target || !query?.observeSession || !allowed()) return []
    const lease = await query.observeSession(ticket.sessionId, { projectionMode: 'none', signal })
    try {
      const { header, data, inheritedEventCount, cursor, persistedEventCount } = lease
      if (!allowed() || !sameSession(header, target) || !sameSession(data.header, target)
        || inheritedEventCount !== data.inheritedEventCount || !Number.isSafeInteger(inheritedEventCount)
        || inheritedEventCount < 0 || (!header.isSeeded && inheritedEventCount !== 0) || !Number.isSafeInteger(cursor)) return []
      return await readMessages({
        id: header.id, header, seq: Math.min(cursor + 1, persistedEventCount ?? cursor + 1), isOwnSeq: seq => seq >= inheritedEventCount,
        readEvents: (from, to) => data.readEvents(from, to),
      }, ticket, signal, () => allowed() && sameSession(data.header, target) && inheritedEventCount === data.inheritedEventCount)
    } finally { lease[Symbol.dispose]() }
  }

  async #process(workspace, agent, route, ticket, signal, allowed) {
    route = { provider: route.provider, model: route.model, allowed }
    const entries = this.memory.snapshot(workspace).filter(item => item.scope === 'project' && safeNote(item.text))
    const api = this.ctx.get('llm')
    if (!api) return null
    if (ticket.trigger === 'review') {
      const merges = []
      for (const group of reviewGroups(entries)) {
        if (!allowed()) return null
        merges.push(...await retry(() => consolidate(api, route, group, signal), signal, allowed, this.config))
      }
      return { entries, merges }
    }
    const raw = await this.#messages(workspace, agent, ticket, signal, allowed)
    const users = raw.filter(item => item.role === 'user')
    const messages = this.config.includeAssistant === false ? users : raw
    if (!users.length || !allowed()) return null
    const relevant = candidates(entries, users.map(m => m.text).join(' ').slice(-4096), [], integer(this.config, 'modelCandidates'))
    const data = { entries: relevant, messages, trigger: ticket.trigger }
    const proposed = await retry(() => extract(api, route, data, signal), signal, allowed, this.config)
    const eligible = proposed.filter(item => item.confidence >= integer(this.config, 'learnConfidence') / 100
      && safeNote(item.text) && users.some(message => message.seq === item.evidence && message.text.includes(item.quote)))
      .slice(0, integer(this.config, 'maxProposals'))
    const uncertain = [], proposals = []
    for (const item of eligible) {
      if (!this.config.verifyAll && directQuote(item, users)) proposals.push(item)
      else uncertain.push(item)
    }
    if (uncertain.length && allowed()) {
      const approved = await retry(() => verify(api, route, { ...data, proposals: uncertain }, signal), signal, allowed, this.config)
      proposals.push(...uncertain.filter((_, index) => approved.includes(index)))
    }
    return { messages, entries: relevant, proposals }
  }
}
