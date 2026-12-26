import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { normalize, rank, renderRecall } from './recall.js'
import { hasSecret, MemoryError } from './safety.js'
import { applyLearning, discardJournal, undoChange } from './maintenance.js'
import { integer, MODES } from './config.js'
export { MODES } from './config.js'
export { MemoryError } from './safety.js'

export const MAX_TEXT = 480
export const PAGE_SIZE = 8
const scopes = ['project', 'global']
const id = z.string().regex(/^[a-f0-9]{10}$/)
const rev = z.int().positive()
const position = z.int().nonnegative()
const trigger = z.enum(['turn', 'compaction', 'review'])
const origin = z.strictObject({ sessionId: z.string().min(1), seq: position, at: position, trigger })
const entrySchema = z.strictObject({
  id, rev, text: z.string().min(1).max(MAX_TEXT), pinned: z.boolean(),
  updatedAt: position, source: z.enum(['command', 'agent', 'auto']), manual: z.boolean().default(true),
  kind: z.enum(['preference', 'decision', 'fact', 'lesson', 'feedback']).optional(),
  origin: origin.optional(),
})
const ticket = z.strictObject({
  id: z.string().uuid(), sessionId: z.string().min(1), createdAt: position, at: position,
  routeKey: z.string().length(64), trigger, seqs: z.array(position).max(48), generation: z.string(),
  endSeq: position.optional(), endTime: position.optional(),
})
const notebook = z.strictObject({
  mode: z.enum(MODES).optional(),
  entries: z.array(entrySchema).max(500),
  history: z.boolean().optional(),
  generation: position.optional(), jobs: z.array(ticket).max(32).optional(),
  journal: z.array(z.strictObject({ id, rev, before: z.array(entrySchema).max(5) })).max(40).optional(),
  turns: position.optional(), lastReview: position.optional(),
})

export function domainSpec(profile) {
  // The stock JSON backend lives under DSH home, not inside the active profile.
  if (!profile) throw new Error('dsh-memory: missing profile name')
  const suffix = profile.replace(/[^a-z0-9]/gu, ch => `_${ch.codePointAt(0).toString(16)}_`)
  return { name: `dsh_memory_${suffix}`, version: 2, compatibleVersions: [1], tables: { notebooks: { valueSchema: notebook } } }
}

const text = z.string().trim().min(1).max(MAX_TEXT)
const scope = z.enum(scopes)
const page = z.int().min(1).optional()
const actions = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), scope: scope.optional(), page }),
  z.strictObject({ action: z.literal('recent'), scope: scope.optional(), page }),
  z.strictObject({ action: z.literal('show'), id }),
  z.strictObject({ action: z.literal('search'), query: text, scope: scope.optional(), page }),
  z.strictObject({ action: z.literal('save'), text, scope: scope.optional(), pinned: z.boolean().optional() }),
  z.strictObject({ action: z.literal('update'), id, rev: rev.optional(), text: text.optional(), pinned: z.boolean().optional() }),
  z.strictObject({ action: z.literal('forget'), id, rev: rev.optional() }),
])
const controls = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('clear'), scope, confirm: z.string().optional() }),
  z.strictObject({ action: z.literal('mode'), mode: z.enum([...MODES, 'inherit']).optional() }),
  z.strictObject({ action: z.literal('undo'), id }),
  z.strictObject({ action: z.literal('historyMode'), enabled: z.boolean() }),
])

function parse(input, human) {
  const schema = human && ['clear', 'mode', 'undo', 'historyMode'].includes(input?.action) ? controls : actions
  const result = schema.safeParse(input)
  if (!result.success) {
    const field = result.error.issues[0]?.path[0]
    if (field === 'page') throw new MemoryError('页码必须是从 1 开始的整数。例：/memory list 2')
    if (field === 'id') throw new MemoryError('请从 /memory list 复制完整的 10 位记忆 ID。')
    if (field === 'text' || field === 'query') throw new MemoryError(`请提供 1–${MAX_TEXT} 个字符的${field === 'query' ? '关键词' : '记忆内容'}。`)
    throw new MemoryError('记忆参数无效。用 /memory help 查看用法。')
  }
  const args = result.data
  if (!human && ['update', 'forget'].includes(args.action) && !args.rev) throw new MemoryError('更新或删除时请提供列表中的 id 和 rev。')
  if (args.action === 'update' && args.text == null && args.pinned == null) {
    throw new MemoryError('更新需要提供 text 或 pinned。')
  }
  return args
}

const STORAGE_ERROR = '记忆存储状态未确认，已暂停读写。请检查存储，重启 DSH 后用 /memory list 核对。'

function cleanText(value) {
  if (/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\t\r\u200d]/gu, '')) || !value.isWellFormed()) {
    throw new MemoryError('请移除不可见控制字符。')
  }
  const line = value.replace(/\s+/gu, ' ')
  if (hasSecret(line)) {
    throw new MemoryError('疑似包含密码、令牌或密钥，已拒绝保存。请先移除敏感信息。')
  }
  return line
}

function list(entries, args, semanticIds) {
  const available = entries.filter(item => !args.scope || args.scope === item.scope)
  const result = args.action === 'recent'
    ? available.filter(item => item.source === 'auto').sort((a, b) => b.updatedAt - a.updatedAt)
    : rank(available, args.query ?? '', false, semanticIds).map(row => row.entry)
  const current = args.page ?? 1
  const start = (current - 1) * PAGE_SIZE
  if (current > 1 && start >= result.length) throw new MemoryError('超出记忆列表页数，请从第 1 页开始查看。')
  return {
    status: 'listed', entries: result.slice(start, start + PAGE_SIZE),
    total: result.length, next_page: start + PAGE_SIZE < result.length ? current + 1 : null,
  }
}

// Mutations read both books, including for deduplication and ID lookup. Serialize the
// entire read/modify/write operation, not just the storage backend's final write.
export class Memory {
  #pending = Promise.resolve()
  #unavailable = false
  #policyFloor = 0
  #previews = new WeakMap()

  constructor(domain, config, invalidate = () => {}) {
    this.books = domain.table('notebooks')
    this.config = config
    this.invalidate = invalidate
  }

  #read(key) {
    if (this.#unavailable) throw new MemoryError(STORAGE_ERROR)
    try {
      return this.books.get(key) ?? { entries: [] }
    } catch {
      this.#unavailable = true
      throw new MemoryError(STORAGE_ERROR)
    }
  }

  async #commit(key, next) {
    const value = notebook.parse(next)
    try {
      if (!value.entries.length && !value.mode && !value.jobs?.length && !value.history && !value.generation && !value.turns) await this.books.delete(key)
      else await this.books.put(key, value)
    } catch {
      // The JSON backend might already have published a rename before fsync failed.
      // Never let the previous in-memory snapshot overwrite that uncertain commit.
      this.#unavailable = true
      throw new MemoryError(STORAGE_ERROR)
    }
  }

  mode(workspace) {
    return this.#read(`project_${workspace}`).mode ?? this.config.defaultMode
  }

  historyEnabled(workspace) {
    return this.#read(`project_${workspace}`).history === true
  }

  // The Settings page and slash commands share this operation. Only explicit
  // owner calls get here. Never include notebook contents in a settings reply.
  workspacePreferences(workspace, change, check) {
    return this.#enqueue(async () => {
      check()
      const key = `project_${workspace}`
      const book = this.#read(key)
      const revision = String(book.generation ?? 0)
      if (change) {
        if (change.revision !== undefined && change.revision !== revision) {
          throw Object.assign(new MemoryError('工作区设置已变化，请重新读取。'), { code: 'MEMORY_CONFLICT' })
        }
        const mode = change.mode === 'inherit' ? undefined : change.mode ?? book.mode
        const history = change.history ?? !!book.history
        if (mode !== book.mode || history !== !!book.history) {
          const next = { ...book, history, generation: (book.generation ?? 0) + 1, jobs: [] }
          if (mode === undefined) delete next.mode
          else next.mode = mode
          await this.#commit(key, next)
          this.invalidate(workspace)
        }
      }
      const current = this.#read(key)
      return { mode: current.mode ?? 'inherit', effectiveMode: this.mode(workspace),
        history: !!current.history, revision: String(current.generation ?? 0) }
    })
  }

  // A profile-wide change in learning permissions must invalidate parked jobs
  // too. Advance the same persistent fence as a global clear, without touching
  // the notes. Reserve the next generation synchronously so the very first
  // message after enabling learning is admitted even while storage is busy.
  async policyChanged() {
    this.invalidate(null)
    const next = Math.max(this.#policyFloor, this.#read('global').generation ?? 0) + 1
    this.#policyFloor = next
    return this.#enqueue(async () => {
      const global = this.#read('global')
      await this.#commit('global', { ...global, generation: Math.max(next, (global.generation ?? 0) + 1) })
    })
  }

  async drain() { await this.#pending }

  // A change of policy, correction, deletion or undo is a barrier for every
  // queued write and for every pre-compaction snapshot predating the change.
  generation(workspace) {
    const global = Math.max(this.#policyFloor, this.#read('global').generation ?? 0)
    return `${global}:${this.#read(`project_${workspace}`).generation ?? 0}`
  }

  #entries(workspace) {
    return scopes.flatMap(scope => {
      const key = scope === 'global' ? 'global' : `project_${workspace}`
      const { entries, journal } = this.#read(key)
      const undoable = new Map(journal?.map(item => [item.id, item.rev]))
      return entries.map(entry => ({
        ...entry, scope, ...(entry.origin && { origin: { ...entry.origin } }),
        ...(undoable.get(entry.id) === entry.rev && { undoable: true }),
      }))
    })
  }

  #enqueue(task) {
    const job = this.#pending.then(task)
    this.#pending = job.catch(() => {})
    return job
  }

  snapshot(workspace) {
    return this.#entries(workspace)
  }

  tickets(workspace) {
    return this.#read(`project_${workspace}`).jobs ?? []
  }

  schedule(workspace, job, allowed) {
    return this.#enqueue(async () => {
      if (!allowed() || job.generation !== this.generation(workspace)) return false
      const key = `project_${workspace}`, book = this.#read(key)
      const oldest = Date.now() - integer(this.config, 'recoveryHours') * 3600000
      const jobs = (book.jobs ?? []).filter(item => item.generation === job.generation && item.at >= oldest)
      if (jobs.length >= integer(this.config, 'maxPending')) throw new MemoryError('后台队列已满，请稍后重试。')
      await this.#commit(key, { ...book, jobs: [...jobs, job] })
      return true
    })
  }

  settle(workspace, job, result, allowed) {
    return this.#enqueue(async () => {
      const key = `project_${workspace}`, book = this.#read(key)
      const jobs = (book.jobs ?? []).filter(item => item.id !== job.id)
      if (jobs.length === (book.jobs?.length ?? 0)) return null
      if (!result || !allowed() || job.generation !== this.generation(workspace)) {
        await this.#commit(key, { ...book, jobs })
        return null
      }
      const applied = applyLearning(book, { ...result, ticket: job }, this.config, this.#read('global').entries)
      const review = job.trigger === 'review'
      const turns = review ? 0 : (book.turns ?? 0) + Number(job.trigger === 'turn')
      const lastReview = review ? Date.now() : (book.lastReview ?? Date.now())
      await this.#commit(key, { ...applied.book, jobs, turns, lastReview })
      const due = !review && this.config.autoReview !== false && (turns >= this.config.reviewInterval
        || Date.now() - lastReview >= integer(this.config, 'reviewHours') * 3600000 || applied.full)
      return { changes: applied.changes, full: applied.full, due }
    })
  }

  recall(workspace, query, available, semanticIds = []) {
    return this.#enqueue(() => {
      if (this.config.autoRecall === false || this.mode(workspace) === 'off' || !available()) return { text: '', count: 0 }
      const entries = this.#entries(workspace).filter(item => this.config.recallGlobal !== false || item.scope === 'project')
      return renderRecall(entries, query, this.config, semanticIds)
    })
  }

  async run(workspace, input, { human = false, check, approve, agent, semanticIds }) {
    if (!workspace) throw new MemoryError('记忆需要一个已登记的工作区。')
    const args = parse(input, human)
    if (human && (args.action === 'mode' || args.action === 'historyMode')) {
      const change = args.action === 'mode' ? { mode: args.mode } : { history: args.enabled }
      const prefs = await this.workspacePreferences(workspace, change, check)
      return { status: 'mode', mode: prefs.effectiveMode, inherited: prefs.mode === 'inherit' }
    }
    const submit = approval => this.#enqueue(() => {
      const delegated = check()
      return this.#apply(workspace, args, { human, approval, agent, delegated, semanticIds })
    })
    const result = await submit()
    if (!result.confirmation) return result
    // Never block other workspaces on a human. Recheck membership, permissions,
    // ID, revision, content and pin state when the exact approved operation runs.
    if (!approve || !await approve(result.confirmation)) {
      throw new MemoryError('用户未确认本次记忆更改，未执行。不要自动重试。')
    }
    return submit(result.confirmation)
  }

  async #apply(workspace, args, { human, approval, agent, delegated, semanticIds }) {
    const mode = this.mode(workspace)
    if (!human && mode === 'off') throw new MemoryError('本工作区已关闭记忆。')
    const entries = this.#entries(workspace)
    if (['list', 'search', 'recent'].includes(args.action)) return { ...list(entries, args, semanticIds), mode }

    const found = args.id && entries.find(item => item.id === args.id)
    if (args.id && !found) throw new MemoryError('找不到这条记忆，请用 /memory list 查看当前 ID。')
    if (args.action === 'show') return { status: 'shown', entries: [found], mode }
    if (!human && mode === 'readonly') throw new MemoryError('本工作区是只读模式，请用户用 /memory 管理记忆。')
    if (found && args.rev && found.rev !== args.rev) throw new MemoryError('记忆已被更改，请重新查看列表后再操作。')
    if (approval && approval.generation !== this.generation(workspace)) throw new MemoryError('记忆设置或内容已变化，确认已失效。')
    const scope = found?.scope ?? args.scope ?? 'project'
    const key = scope === 'global' ? 'global' : `project_${workspace}`
    const book = this.#read(key)
    const commit = async next => {
      if (args.action === 'save') return this.#commit(key, next)
      if (args.action === 'clear') next.journal = []
      else if (found) next.journal = discardJournal(next.journal, new Set([found.id]))
      await this.#commit(key, { ...next, generation: (book.generation ?? 0) + 1, jobs: [] })
      this.invalidate(scope === 'global' ? null : workspace)
    }
    switch (args.action) {
      case 'undo': {
        const restored = undoChange(book, found, this.config.maxEntries)
        await commit(restored.book)
        return { status: 'undone', id: found.id, total: restored.total }
      }
      case 'clear': {
        const version = book.entries.map(entry => `${entry.id}:${entry.rev}`).join(',')
        if (!args.confirm) {
          const code = randomBytes(3).toString('hex')
          this.#previews.set(agent, { workspace, key, version, code, expires: Date.now() + 300_000 })
          return { status: 'preview', scope, total: book.entries.length, code }
        }
        const preview = this.#previews.get(agent)
        if (!preview || preview.workspace !== workspace || preview.key !== key || preview.version !== version
          || preview.code !== args.confirm || preview.expires <= Date.now()) {
          throw new MemoryError(`未删除。确认码无效、过期或记忆已变化，请重新输入 /memory clear ${scope}。`)
        }
        this.#previews.delete(agent)
        const cleared = { ...book, entries: [], turns: 0 }
        delete cleared.lastReview
        await commit(cleared)
        return { status: 'cleared', scope, total: book.entries.length }
      }
    }

    const content = args.text == null ? found.text : cleanText(args.text)
    const pinned = args.pinned ?? found?.pinned ?? false
    if (args.action === 'update' && found.text === content && found.pinned === pinned) {
      return { status: 'unchanged', entries: [found], mode }
    }
    const forget = args.action === 'forget'
    if (!forget) {
      const normalized = normalize(content)
      const duplicate = book.entries.find(item => item.id !== args.id && normalize(item.text) === normalized)
      if (duplicate) {
        if (found) throw new MemoryError(`与 ${duplicate.id} 的内容相同，请先核对这两条记忆。`)
        return { status: 'unchanged', entries: [{ ...duplicate, scope }], mode }
      }
      if (!found && book.entries.length >= this.config.maxEntries) {
        throw new MemoryError(`该范围已达 ${this.config.maxEntries} 条上限，请先合并或删除过期记忆。`)
      }
    }
    if (!human && (scope === 'global' || forget || found?.manual || delegated)) {
      const confirmation = {
        scope, generation: this.generation(workspace), action: args.action, before: found ?? null,
        after: forget ? null : { text: content, pinned },
      }
      if (!approval) return { confirmation }
      if (JSON.stringify(approval) !== JSON.stringify(confirmation)) throw new MemoryError('记忆已变化，确认已失效。')
    }
    if (forget) {
      await commit({ ...book, entries: book.entries.filter(item => item.id !== args.id) })
      return { status: 'forgotten', scope, id: args.id }
    }
    let entryId = found?.id
    if (!entryId) {
      do { entryId = randomBytes(5).toString('hex') } while (entries.some(item => item.id === entryId))
    }
    const entry = {
      id: entryId, rev: (found?.rev ?? 0) + 1, text: content, pinned,
      updatedAt: Date.now(), source: human ? 'command' : 'agent', manual: human || !!found?.manual,
    }
    await commit({ ...book, entries: [...book.entries.filter(item => item.id !== entryId), entry] })
    return { status: found ? 'updated' : 'saved', entries: [{ ...entry, scope }], mode }
  }
}
