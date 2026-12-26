import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { normalize, rank, renderRecall } from './recall.js'

export const MODES = ['auto', 'readonly', 'off']
export const MAX_TEXT = 480
export const PAGE_SIZE = 8
const scopes = ['project', 'global']
const id = z.string().regex(/^[a-f0-9]{10}$/)
const rev = z.int().positive()
const entrySchema = z.strictObject({
  id, rev, text: z.string().min(1).max(MAX_TEXT), pinned: z.boolean(),
  updatedAt: z.int().nonnegative(), source: z.enum(['command', 'agent']), manual: z.boolean(),
})
const notebook = z.strictObject({
  mode: z.enum(MODES).optional(),
  entries: z.array(entrySchema).max(500),
})

export function domainSpec(profile) {
  // The stock JSON backend lives under DSH home, not inside the active profile.
  if (!profile) throw new Error('dsh-memory: missing profile name')
  const suffix = profile.replace(/[^a-z0-9]/gu, ch => `_${ch.codePointAt(0).toString(16)}_`)
  return { name: `dsh_memory_${suffix}`, version: 1, tables: { notebooks: { valueSchema: notebook } } }
}

const text = z.string().trim().min(1).max(MAX_TEXT)
const scope = z.enum(scopes)
const page = z.int().min(1).optional()
const actions = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), scope: scope.optional(), page }),
  z.strictObject({ action: z.literal('search'), query: text, scope: scope.optional(), page }),
  z.strictObject({ action: z.literal('save'), text, scope: scope.optional(), pinned: z.boolean().optional() }),
  z.strictObject({ action: z.literal('update'), id, rev: rev.optional(), text: text.optional(), pinned: z.boolean().optional() }),
  z.strictObject({ action: z.literal('forget'), id, rev: rev.optional() }),
])
const controls = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('clear'), scope, confirm: z.string().optional() }),
  z.strictObject({ action: z.literal('mode'), mode: z.enum(MODES).optional() }),
])

export class MemoryError extends Error {}

function parse(input, human) {
  const schema = human && ['clear', 'mode'].includes(input?.action) ? controls : actions
  const result = schema.safeParse(input)
  if (!result.success) {
    const field = result.error.issues[0]?.path[0]
    if (field === 'page') throw new MemoryError('页码必须是从 1 开始的整数。例：/memory list 2')
    if (field === 'id') throw new MemoryError('请从 /memory list 复制完整的 10 位记忆 ID。')
    if (field === 'text' || field === 'query') throw new MemoryError(`请提供 1–${MAX_TEXT} 个字符的${field === 'query' ? '关键词' : '记忆内容'}。`)
    throw new MemoryError('记忆参数无效。用 /memory help 查看用法。')
  }
  const args = result.data
  if (!human && args.id && !args.rev) throw new MemoryError('更新或删除时请提供列表中的 id 和 rev。')
  if (args.action === 'update' && args.text == null && args.pinned == null) {
    throw new MemoryError('更新需要提供 text 或 pinned。')
  }
  return args
}

// This is a last line of defense, not a general secret detector. Do not echo rejected input.
const credentials = [
  /-----BEGIN [\w ]*PRIVATE KEY-----|\bbearer\s+\S+|:\/\/[^\s/:]+:[^\s/]+@/iu,
  /(?:password|passwd|api[_ -]?key|client[_ -]?secret|access[_ -]?key|token|secret|cookie|authorization|密码|口令|凭据|密钥|验证码|令牌)["']?\s*(?:=|:|是|为)\s*\S+/iu,
  /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/u,
]

const STORAGE_ERROR = '记忆存储状态未确认，已暂停读写。请检查存储，重启 DSH 后用 /memory list 核对。'

function cleanText(value) {
  if (/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\t\r\u200d]/gu, '')) || !value.isWellFormed()) {
    throw new MemoryError('请移除不可见控制字符。')
  }
  const line = value.replace(/\s+/gu, ' ')
  if (credentials.some(pattern => pattern.test(line.normalize('NFKC')))) {
    throw new MemoryError('疑似包含密码、令牌或密钥，已拒绝保存。请先移除敏感信息。')
  }
  return line
}

function list(entries, args) {
  const result = rank(entries.filter(item => !args.scope || args.scope === item.scope), args.query ?? '')
  const current = args.page ?? 1
  const start = (current - 1) * PAGE_SIZE
  if (current > 1 && start >= result.length) throw new MemoryError('超出记忆列表页数，请从第 1 页开始查看。')
  return {
    status: 'listed', entries: result.slice(start, start + PAGE_SIZE).map(row => row.entry),
    total: result.length, next_page: start + PAGE_SIZE < result.length ? current + 1 : null,
  }
}

// Mutations read both books, including for deduplication and ID lookup. Serialize the
// entire read/modify/write operation, not just the storage backend's final write.
export class Memory {
  #pending = Promise.resolve()
  #unavailable = false
  #previews = new WeakMap()

  constructor(domain, config) {
    this.books = domain.table('notebooks')
    this.config = config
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
      if (!value.entries.length && !value.mode) await this.books.delete(key)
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

  #entries(workspace) {
    return scopes.flatMap(scope => {
      const key = scope === 'global' ? 'global' : `project_${workspace}`
      return this.#read(key).entries.map(entry => ({ ...entry, scope }))
    })
  }

  #enqueue(task) {
    const job = this.#pending.then(task)
    this.#pending = job.catch(() => {})
    return job
  }

  recall(workspace, query, available) {
    return this.#enqueue(() => {
      if (this.mode(workspace) === 'off' || !available()) return { text: '', count: 0 }
      return renderRecall(this.#entries(workspace), query, this.config)
    })
  }

  async run(workspace, input, { human = false, check, approve, agent }) {
    if (!workspace) throw new MemoryError('记忆需要一个已登记的工作区。')
    const args = parse(input, human)
    const submit = approval => this.#enqueue(() => {
      const delegated = check()
      return this.#apply(workspace, args, { human, approval, agent, delegated })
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

  async #apply(workspace, args, { human, approval, agent, delegated }) {
    const mode = this.mode(workspace)
    if (!human && mode === 'off') throw new MemoryError('本工作区已关闭记忆。')
    const entries = this.#entries(workspace)
    if (args.action === 'list' || args.action === 'search') return { ...list(entries, args), mode }
    if (!human && mode !== 'auto') throw new MemoryError('本工作区是只读模式，请用户用 /memory 管理记忆。')

    const found = args.id && entries.find(item => item.id === args.id)
    if (args.id && !found) throw new MemoryError('找不到这条记忆，请用 /memory list 查看当前 ID。')
    if (found && args.rev && found.rev !== args.rev) throw new MemoryError('记忆已被更改，请重新查看列表后再操作。')
    const scope = found?.scope ?? args.scope ?? 'project'
    const key = scope === 'global' ? 'global' : `project_${workspace}`
    const book = this.#read(key)
    const commit = next => this.#commit(key, next)
    switch (args.action) {
      case 'mode':
        if (args.mode != null) await commit({ ...book, mode: args.mode })
        return { status: 'mode', mode: this.mode(workspace) }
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
        await commit({ ...book, entries: [] })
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
        scope, action: args.action, before: found ?? null,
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
