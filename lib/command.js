import { MemoryError, MODES } from './memory.js'

const HELP = `用 /memory 管理跨会话记忆（命令不调用模型）
/memory list [页码] · 列出本项目和全局记忆（列表和搜索结果会写入会话日志）
/memory search 关键词 · 搜索，翻页用 search --page 2 关键词
/memory add 内容 · 仅本项目；/memory global 内容 · 当前配置档所有项目
/memory edit ID 新内容 · 纠正；/memory pin ID 或 unpin ID · 置顶或取消
/memory forget ID · 删除一条；/memory clear project 或 global · 查看清空确认方式
/memory status · 查看模式；/memory auto | readonly | off · 允许助手读写、只读或停用
助手召回的内容会进入对话。请勿保存私密信息；删除记忆不会改写已有对话。`

const MODES_ZH = {
  auto: '自动 · 助手可召回和读写记忆',
  readonly: '只读 · 助手可召回和查询，只有 /memory 可修改',
  off: '已关闭 · 助手不再召回或读写，已存内容保留，可用 /memory auto 恢复',
}
const scopeName = scope => scope === 'project' ? '项目' : '全局'

function command(rawInput) {
  const [op = 'status', ...parts] = rawInput.trim().split(/\s+/u).filter(Boolean)
  const [arg, ...rest] = parts
  const body = parts.join(' ')
  if (op === 'list' && parts.length <= 1) return { action: 'list', page: arg ? Number(arg) : 1 }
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
  if (MODES.includes(op) && !parts.length) return { action: 'mode', mode: op }
  throw new MemoryError(HELP)
}

function display(result, args, available) {
  const { status, mode, entries, total, next_page: next } = result
  const state = mode !== 'off' && !available ? '当前预设未直接提供记忆工具，无法自动召回。' : MODES_ZH[mode]
  if (status === 'mode') return `本项目记忆：${mode} · ${state}\n切换：/memory auto | readonly | off。历史对话不会被更改。\n保存 /memory add 内容 · 用法 /memory help\n查看 /memory list（列表和搜索结果会写入会话日志）`
  if (status === 'preview') return !total ? `没有可清空的${scopeName(result.scope)}记忆。` : `尚未删除。${scopeName(result.scope)}记忆共 ${total} 条。清空不可撤销${result.scope === 'global' ? '，会影响所有工作区' : ''}。请在本会话 5 分钟内确认：\n/memory clear ${result.scope} confirm ${result.code}`
  if (status === 'forgotten') return `已删除${scopeName(result.scope)}记忆 ${result.id}，不影响已有对话。`
  if (status === 'cleared') return `已清空${scopeName(result.scope)}记忆（${total} 条），不影响已有对话。`
  if (status !== 'listed') {
    const [entry] = entries
    const prefix = { saved: '已保存', updated: '已更新', unchanged: '已存在，未更改' }[status]
    return `${prefix} · ${scopeName(entry.scope)}${entry.pinned ? ' · 置顶' : ''} · ${entry.id}\n本项目记忆：${state}\n查看 /memory list · 删除 /memory forget ${entry.id}`
  }
  const lines = [`本项目记忆：${state}`]
  if (!total) lines.push(args.query ? '没有匹配的记忆。' : '还没有记忆。试试 /memory add 本项目用 pnpm，或 /memory global 默认用中文回复')
  else {
    lines.push(`共 ${total} 条 · 第 ${args.page ?? 1} 页`)
    for (const { scope, pinned, id, text, source } of entries) {
      lines.push(`[${scopeName(scope)}${pinned ? ' · 置顶' : ''} · ${source === 'agent' ? '助手' : '手动'}] ${id}  ${text}`)
    }
    if (next) lines.push(`下一页：/memory ${args.query ? `search --page ${next} ${args.query}` : `list ${next}`}`)
    lines.push('纠正 /memory edit ID 新内容 · 删除 /memory forget ID')
  }
  lines.push('全部用法 /memory help')
  return lines.join('\n')
}

export function memoryCommand(run, canRecall) {
  return {
    name: 'memory',
    description: '管理项目和全局记忆 · help 查看用法，list 和 search 结果会写入会话',
    input: { hint: 'list | add 内容 | global 内容 | search 关键词 | help' },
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
