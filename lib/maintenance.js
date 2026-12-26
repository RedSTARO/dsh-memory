import { randomBytes } from 'node:crypto'
import { normalize } from './recall.js'
import { MemoryError, safeNote } from './safety.js'
import { integer } from './config.js'

const AUTO_KINDS = new Set(['preference', 'feedback', 'decision', 'fact', 'lesson'])

export function discardJournal(journal = [], ids) {
  return journal.filter(change => !ids.has(change.id) && !change.before.some(entry => ids.has(entry.id)))
}

export function undoChange(book, entry, limit) {
  const change = book.journal?.find(item => item.id === entry.id && item.rev === entry.rev)
  if (!change || entry.source !== 'auto' || entry.pinned || entry.manual) {
    throw new MemoryError('没有可撤销的自动更改，或这条记忆已被手动修改。请用 /memory recent 查看。')
  }
  const remaining = book.entries.filter(item => item.id !== entry.id)
  if (remaining.length + change.before.length > limit || change.before.some(old =>
    remaining.some(item => item.id === old.id || normalize(item.text) === normalize(old.text)))) {
    throw new MemoryError('恢复后会重复或超出容量，未更改。请先检查 /memory list。')
  }
  // Never reuse an old revision: pending tool calls still refer to those revisions.
  const restored = change.before.map(old => ({ ...old, rev: Math.max(old.rev, entry.rev) + 1, updatedAt: Date.now() }))
  return {
    total: restored.length,
    book: { ...book, entries: [...remaining, ...restored], journal: discardJournal(book.journal, new Set([entry.id])) },
  }
}

// Run on the serialized write chain. Models see a limited, older snapshot; they
// cannot invent a target or change a record that was edited while they worked.
export function applyLearning(book, { ticket, entries, messages, proposals = [], merges = [] }, config, global) {
  const live = new Map(book.entries.map(entry => [entry.id, entry]))
  const seen = new Map(entries.map(entry => [entry.id, entry.rev]))
  function target(id) {
    const item = live.get(id)
    if (item && !item.manual && !item.pinned && item.rev === seen.get(id)) return item
  }
  let journal = book.journal ?? []
  let changes = 0, full = false
  const now = Date.now()
  function publish(item, before) {
    const consumed = new Set(before.map(old => old.id))
    for (const id of consumed) live.delete(id)
    live.set(item.id, item)
    journal = discardJournal(journal, consumed)
    journal.push({ id: item.id, rev: item.rev, before })
    changes++
  }
  const duplicate = (text, exclude) => {
    const key = normalize(text)
    return [...live.values(), ...global].some(item => item.id !== exclude && normalize(item.text) === key)
  }

  if (ticket.trigger === 'review') {
    for (const { keep, remove, text } of merges) {
      const main = target(keep)
      if (!main || !safeNote(text) || duplicate(text, keep) || !remove.length || remove.length > 4) continue
      const ids = new Set([keep, ...remove])
      const before = Array.from(ids, target)
      if (ids.size !== remove.length + 1 || before.some(entry => entry?.source !== 'auto' || !entry.origin)) continue
      // Keep the surviving source citation. The journal restores every merged row.
      publish({ ...main, text, rev: main.rev + 1, updatedAt: now, origin: { ...main.origin, trigger: 'review' } }, before)
    }
  } else {
    for (const proposal of proposals) {
      const { text, kind, quote, evidence, updateId, confidence } = proposal
      const user = messages.find(item => item.role === 'user' && item.seq === evidence)
      if (!user || !ticket.seqs.includes(evidence) || !quote?.trim() || !user.text.includes(quote)
        || !Number.isFinite(confidence) || confidence < integer(config, 'learnConfidence') / 100 || !AUTO_KINDS.has(kind)
        || !safeNote(text) || duplicate(text)) continue
      const previous = updateId ? target(updateId) : null
      const at = user.at ?? ticket.at
      if (updateId) {
        if (!previous) continue
        // A delayed completion or re-compaction must not turn old evidence into
        // a new correction. Compare source order, never order of model responses.
        const prior = previous.origin
        const stale = prior?.sessionId === ticket.sessionId
          ? evidence <= prior.seq : at <= (prior?.at ?? previous.updatedAt)
        if (stale) continue
      }
      if (!previous && live.size >= config.maxEntries) { full = true; continue }
      let id = previous?.id
      if (!id) {
        do { id = randomBytes(5).toString('hex') } while (live.has(id) || global.some(entry => entry.id === id))
      }
      const origin = { sessionId: ticket.sessionId, seq: evidence, at, trigger: ticket.trigger }
      publish({
        id, text: text.trim(), kind, origin, updatedAt: now, source: 'auto', pinned: false, manual: false,
        rev: (previous?.rev ?? 0) + 1,
      }, previous ? [previous] : [])
    }
  }
  return { changes, full, book: { ...book, entries: [...live.values()], journal: journal.slice(-integer(config, 'undoLimit')) } }
}
