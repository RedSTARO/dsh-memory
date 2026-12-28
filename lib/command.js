import { MemoryError, MODES } from './memory.js'

const HELP = `用 /memory 管理跨会话记忆（ID 从列表复制）
/memory status · 查看模式和后台进度，不显示记忆内容
/memory list [页码] · 本项目和全局记忆；/memory recent [页码] · 仅自动提炼或整理的记忆
/memory search 关键词 · 搜索记忆（语义重排可能调用模型），翻页用 search --page 2 关键词
/memory show ID · 查看内容、分类和来源；/memory undo ID · 撤销该条最近的自动改动（删除新增项或恢复修改、合并前的记忆）
/memory review · 请模型整理本项目记忆（需开启自动学习）；/memory wait · 等待已排队的任务结束
/memory history on|off · 允许或禁止用户和助手检索过往会话（默认关闭）
/memory history 关键词 · 检索本工作区过往会话，结果不存为记忆
/memory add 内容 · 仅本项目；/memory global 内容 · 当前配置档所有项目
/memory edit ID 新内容 · 纠正；/memory pin ID 或 unpin ID · 置顶或取消
/memory forget ID · 删除一条；/memory clear project 或 global · 查看清空确认方式
/memory auto · 自动学习；/memory manual · 停用额外推理，但仍允许助手读写
/memory readonly · 助手只读；/memory off · 停用助手的记忆功能，保留已有记忆
/memory inherit · 恢复跟随默认模式。全部选项在 DSH「设置 → 跨会话记忆」中调整
查看和检索结果会写入会话日志，助手召回的内容会进入对话。请勿保存私密信息；删除记忆不会改写已有对话。`

const MODES_ZH = {
  auto: '自动 · 助手可召回和读写记忆',
  manual: '手动 · 助手仍可读写，不自动提炼或调用模型重排',
  readonly: '只读 · 助手可召回和查询，只有 /memory 可修改',
  off: '已关闭 · 助手不再召回或读写，已存内容保留，可用 /memory auto 恢复',
}
const KINDS = { preference: '偏好', decision: '决策', feedback: '反馈', fact: '事实', lesson: '经验' }
const TRIGGERS = { turn: '轮次结束', compaction: '上下文压缩', review: '合并整理' }
// Command receipts enter the session log. Never echo raw diagnostics, prompts or notes in status.
const FAILURES = {
  model: '模型处理失败', timeout: '处理超时', queue: '队列已满', storage: '记忆存储异常',
  capacity: '记忆已达上限', interrupted: '任务中断', semantic: '语义重排失败', embedding: '向量检索失败',
}
const scopeName = scope => scope === 'project' ? '项目' : '全局'
const onOff = enabled => enabled ? '已开启' : '已关闭'

function time(value) {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 19).replace('T', ' ') + ' UTC' : '未知'
}

function command(rawInput) {
  const [op = 'status', ...parts] = rawInput.trim().split(/\s+/u).filter(Boolean)
  const [arg, ...rest] = parts
  const body = parts.join(' ')
  if ((op === 'list' || op === 'recent') && parts.length <= 1) return { action: op, page: arg ? Number(arg) : 1 }
  if (op === 'show' || op === 'undo') {
    if (parts.length !== 1) throw new MemoryError(`用法：/memory ${op} ID。请从 /memory list 复制一条记忆的 ID。`)
    return { action: op, id: arg }
  }
  if ((op === 'review' || op === 'wait') && !parts.length) return { action: op }
  if (op === 'history') {
    if (!arg) throw new MemoryError('用 /memory history on 或 off 开关过往会话检索；用 /memory history 关键词 搜索。')
    if (!rest.length && (arg === 'on' || arg === 'off')) return { action: 'historyMode', enabled: arg === 'on' }
    return { action: 'history', query: body }
  }
  if (op === 'search' && arg) {
    return arg === '--page'
      ? { action: 'search', query: rest.slice(1).join(' '), page: Number(rest[0]) }
      : { action: 'search', query: body }
  }
  if (op === 'add' || op === 'global') return { action: 'save', scope: op === 'add' ? 'project' : 'global', text: body }
  if (op === 'edit') return { action: 'update', id: arg, text: rest.join(' ') }
  if ((op === 'pin' || op === 'unpin') && !rest.length) return { action: 'update', id: arg, pinned: op === 'pin' }
  if (op === 'forget' && !rest.length) return { action: 'forget', id: arg }
  if (op === 'clear' && ['project', 'global'].includes(arg)) {
    if (!rest.length) return { action: 'clear', scope: arg }
    if (rest.length === 2 && rest[0] === 'confirm') return { action: 'clear', scope: arg, confirm: rest[1] }
  }
  if (op === 'status' && !parts.length) return { action: 'mode' }
  if ((MODES.includes(op) || op === 'inherit') && !parts.length) return { action: 'mode', mode: op }
  throw new MemoryError(HELP)
}

function backgroundLines(background, mode, available) {
  if (!background) return []
  const { enabled, pending, running, completed, failed, changes, lastAt, lastError, semantic, embeddings, history, lastResult } = background
  const active = value => value && !available ? '已配置，当前预设暂停' : onOff(value)
  const queue = running ? '含运行中任务' : pending ? '等待处理' : '空闲'
  const historyState = history && mode === 'off' ? '已开启（off 模式暂停）' : onOff(history)
  const lines = [
    `后台学习${active(enabled)} · 队列 ${pending}（${queue}）`,
    `本次运行累计：已完成 ${completed} · 失败 ${failed} · 变更 ${changes}`,
    `自动召回${active(background.recall ?? mode !== 'off')} · 语义重排${active(semantic)} · 向量检索${active(embeddings)} · 过往会话检索${historyState}`,
  ]
  const device = { idle: '按需启动', cpu: 'CPU 回退', vulkan: 'Vulkan GPU' }
  if (embeddings && Object.hasOwn(device, background.vectorBackend)) {
    lines.push(`本机向量模型：EmbeddingGemma 2 · ${device[background.vectorBackend]}`)
  }
  const latest = []
  if (lastAt != null) latest.push(`最近处理：${time(lastAt)}`)
  if (lastResult === 'failed') latest.push('最近任务失败')
  else if (lastResult === 'skipped') latest.push('最近任务已跳过')
  else if (Number.isInteger(lastResult)) latest.push(`最近任务完成，变更 ${lastResult} 条`)
  if (lastError) latest.push(`最近异常：${Object.hasOwn(FAILURES, lastError) ? FAILURES[lastError] : '处理失败'}`)
  if (latest.length) lines.push(latest.join(' · '))
  if (background.parked) lines.push(`待恢复 ${background.parked} 项：请用原提供商和模型在本工作区输入 /memory wait。`)
  return lines
}

function statusText({ mode, background, inherited }, args, state, available) {
  const lines = [`本项目记忆：${mode} · ${state}`, ...backgroundLines(background, mode, available)]
  if (inherited != null) lines.push(`设置 → 跨会话记忆 · ${inherited ? '跟随默认模式' : '工作区单独设置，/memory inherit 恢复跟随'}`)
  if (args.action === 'historyMode') {
    if (!args.enabled) lines.push('已关闭过往会话检索，不删除历史对话。')
    else if (mode === 'off') lines.push('已保存开启设置。恢复记忆功能后才能检索过往会话。')
    else lines.push('用 /memory history 关键词 检索。询问过往会话时，助手也可检索，片段会进入模型上下文。关闭用 /memory history off。')
  }
  if (mode === 'auto') lines.push('如不希望自动学习和重排额外调用模型，请用 /memory manual。')
  if (background?.pending) lines.push('等待后台任务：/memory wait')
  lines.push('切换：/memory auto | manual | readonly | off。历史对话不会被更改。',
    '保存 /memory add 内容 · 用法 /memory help',
    '查看 /memory list · 自动改动 /memory recent（查看和检索结果会写入会话日志）')
  return lines.join('\n')
}

function entryLine({ scope, pinned, id, text, source, kind, origin, updatedAt, undoable }) {
  const automatic = origin?.trigger === 'review' ? '自动整理' : '自动提炼'
  const author = source === 'auto' ? automatic : source === 'agent' ? '助手' : '手动'
  const labels = [scopeName(scope), pinned && '置顶', author, KINDS[kind], undoable && '可撤销', `更新于 ${time(updatedAt)}`]
  return `[${labels.filter(Boolean).join(' · ')}] ${id}  ${text}`
}

function show(entry) {
  const { id, origin, rev, undoable } = entry
  const lines = [entryLine(entry), `版本 ${rev}`]
  if (origin) lines.push(`来源：会话 ${origin.sessionId} · 序号 ${origin.seq} · ${TRIGGERS[origin.trigger] ?? '自动学习'} · ${time(origin.at)}`)
  if (undoable) {
    const effect = origin?.trigger === 'review' ? '恢复合并前的记忆' : rev === 1 ? '删除自动新增的记忆' : '恢复修改前的记忆'
    lines.push(`撤销最近的自动改动：/memory undo ${id}（${effect}）`)
  }
  lines.push(`纠正 /memory edit ${id} 新内容 · 删除 /memory forget ${id}`)
  return lines.join('\n')
}

function historyLines(hits) {
  if (!hits.length) return '过往会话中没有匹配的片段。'
  const lines = [`本工作区过往会话片段（共 ${hits.length} 条，未写入记忆）`]
  for (const { sessionId, seq, role, text, at } of hits) {
    lines.push(`[${role === 'user' ? '用户' : '助手'} · ${time(at)} · 会话 ${sessionId} · 序号 ${seq}] ${text.replace(/\s+/gu, ' ')}`)
  }
  return lines.join('\n')
}

function display(result, args, available) {
  const { status, mode, entries, total, next_page: next, background } = result
  const state = mode !== 'off' && !available ? '当前预设未直接提供记忆工具，无法自动召回。' : MODES_ZH[mode]
  if (status === 'mode') return statusText(result, args, state, available)
  if (status === 'history') return historyLines(result.hits)
  if (status === 'shown') return show(entries[0])
  if (status === 'queued') return '本项目的记忆整理已加入队列，可能额外调用模型。用 /memory wait 等待完成，或用 /memory status 查看进度。'
  if (status === 'idle') return ['排队的后台任务已结束。', ...backgroundLines(background, mode, available), '查看自动改动：/memory recent'].join('\n')
  if (status === 'undone') return total
    ? `已撤销记忆 ${result.id} 的${total === 1 ? '自动修改' : '合并'}，恢复 ${total} 条记忆。用 /memory list 查看。`
    : `已撤销自动新增，删除记忆 ${result.id}，不影响已有对话。`
  if (status === 'preview') return `尚未删除。${scopeName(result.scope)}记忆共 ${total} 条。清空将取消相关待处理任务，不可撤销${result.scope === 'global' ? '，会影响所有工作区' : ''}。请在本会话 5 分钟内确认：\n/memory clear ${result.scope} confirm ${result.code}`
  if (status === 'forgotten') return `已删除${scopeName(result.scope)}记忆 ${result.id}，不影响已有对话。`
  if (status === 'cleared') return `已清空${scopeName(result.scope)}记忆（${total} 条），不影响已有对话。`
  if (status !== 'listed') {
    const [entry] = entries
    const prefix = { saved: '已保存', updated: '已更新', unchanged: '已存在，未更改' }[status]
    return `${prefix} · ${scopeName(entry.scope)}${entry.pinned ? ' · 置顶' : ''} · ${entry.id}\n本项目记忆：${state}\n查看 /memory list · 删除 /memory forget ${entry.id}`
  }
  const recent = args.action === 'recent'
  const lines = [`本项目记忆：${state}`]
  if (!total && recent) lines.push('还没有自动提炼或整理的记忆。助手直接保存的内容请用 /memory list 查看；后台进度用 /memory status。')
  else if (!total) lines.push(args.query ? '没有匹配的记忆。' : '还没有记忆。试试 /memory add 本项目用 pnpm，或 /memory global 默认用中文回复')
  else {
    lines.push(`${recent ? '自动改动 · ' : ''}共 ${total} 条 · 第 ${args.page ?? 1} 页`, ...entries.map(entryLine))
    if (next) lines.push(`下一页：/memory ${args.query ? `search --page ${next} 关键词` : `${args.action} ${next}`}`)
    lines.push('详情 /memory show ID · 纠正 /memory edit ID 新内容 · 删除 /memory forget ID')
    if (entries.some(entry => entry.undoable)) lines.push('撤销最近的自动改动：/memory undo ID')
  }
  lines.push('全部用法 /memory help')
  return lines.join('\n')
}

export function memoryCommand(run, canRecall) {
  return {
    name: 'memory',
    description: '管理项目和全局记忆 · help 查看用法，查看和检索结果会写入会话日志',
    input: { hint: 'status | recent | list | show ID | add 内容 | search 关键词 | help' },
    recordInput: false,
    async handler({ rawInput, agent, signal }) {
      try {
        if (rawInput.trim() === 'help') return { kind: 'success', text: HELP }
        const args = command(rawInput)
        const result = await run(agent, args, signal, true)
        let available = false
        try { available = canRecall(agent) } catch { /* A missing tool root does not undo a command. */ }
        return { kind: 'success', text: display(result, args, available) }
      } catch (error) {
        return { kind: 'error', text: error instanceof MemoryError ? error.message : '记忆操作未确认，请用 /memory list 核对。' }
      }
    },
  }
}
