window.__ModuleLoader__.load({
  id: '@local/dsh-memory',
  factory(require) {
    const React = require('react')
    const { createElement: h, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } = React
    const ns = 'dsh-memory'
    const modes = ['auto', 'manual', 'readonly', 'off']

    // Only presentation lives here. Types, bounds, defaults, inherited values
    // and the write revision come from DSH's live configuration form.
    const groups = {
      basics: [
        ['defaultMode', '', '默认模式', 'Default mode'],
        ['autoLearn', '', '后台自动学习', 'Background learning', '自动模式下，轮次结束后用当前模型提炼项目笔记。关闭不限制助手直接保存。', 'Extract project notes after a turn in Automatic mode. Turning this off does not block direct saves by the assistant.'],
        ['autoRecall', '', '自动召回', 'Automatic recall', '回答前提供相关笔记。关闭后仍可主动搜索。', 'Supply relevant notes before an answer. Explicit search remains available when off.'],
        ['semanticRecall', '', '语义重排', 'Semantic ranking', '把查询和候选笔记交给当前模型排序。超时或失败时使用本地结果。', 'Ask the current model to rank the query and candidate notes. Fall back to local results on failure or timeout.'],
        ['maxEntries', 'notes', '记忆容量', 'Note capacity', '每个工作区和全局分别计数。调低上限不会删除已有笔记。', 'Separate limits for each workspace and global notes. Lowering this never deletes existing notes.'],
      ],
      learning: [
        ['learnOnCompaction', '', '压缩前保留', 'Capture before compaction', '先记录消息位置，仅在本轮成功后额外提炼。', 'Keep message positions for an extra extraction after a successful turn.'],
        ['includeAssistant', '', '参考助手回复', 'Include assistant replies', '仅使用可见文字。保存的依据始终是用户原话。', 'Use visible text only. Evidence must always come from the user.'],
        ['verifyAll', '', '全部提议二次复核', 'Verify every proposal', '更正与概括始终复核。开启后，高置信度的完整引文也会再调用一次模型。', 'Corrections and paraphrases are always verified. Also check high-confidence direct quotes with a second call.'],
        ['learnConfidence', 'percent', '最低置信度', 'Minimum confidence', '提高阈值会减少误记，也可能漏记。', 'Higher thresholds can reduce errors and miss more notes.'],
        ['maxProposals', 'notes', '每次提炼上限', 'Proposals per extraction'],
      ],
      queue: [
        ['learnTimeoutMs', 'ms', '后台任务超时', 'Background task timeout'],
        ['catchUpMs', 'ms', '等待上轮学习', 'Wait for previous turn', '在下一次提问前最多等待多久。填 0 不等待。', 'Maximum wait before answering a new question. Set to 0 to skip.'],
        ['retryTransient', '', '临时错误自动重试', 'Retry transient errors', '后台模型请求最多重试一次，可能增加用量。', 'Retry a background model call once. This may increase usage.'],
        ['maxPending', 'jobs', '工作区队列容量', 'Tasks per workspace'],
        ['recoveryHours', 'hours', '中断后恢复期限', 'Recovery window', '仅用原提供商和模型恢复已登记的任务。', 'Resume registered tasks only with the original provider and model.'],
      ],
      review: [
        ['autoReview', '', '自动整理', 'Automatic consolidation', '达到轮次、时间或容量条件时合并重复的自动笔记。关闭后仍可用 /memory review。', 'Consolidate duplicate learned notes on a turn, time or capacity trigger. Manual /memory review is still available.'],
        ['reviewInterval', 'turns', '整理轮次间隔', 'Turns between reviews', '只计入成功处理的轮次。', 'Counts only successfully processed turns.'],
        ['reviewHours', 'hours', '整理时间间隔', 'Time between reviews', '超过间隔后，在下一次成功处理时整理，不在空闲时唤醒会话。', 'Review on the next successful task after this interval, never by waking an idle session.'],
        ['undoLimit', 'changes', '撤销记录保留数', 'Undo history', '按工作区计数。调低后，下次学习时会丢弃较早的撤销记录。', 'Per workspace. A lower limit discards older undo records on the next learning task.'],
      ],
      recall: [
        ['recallGlobal', '', '自动召回全局笔记', 'Include global notes', '关闭后，自动召回只使用项目笔记，显式搜索不受影响。', 'When off, automatic recall uses project notes only. Explicit searches are unaffected.'],
        ['fallbackRecall', '', '补充偏好和近期决定', 'Include fallback notes', '允许补充未直接命中的笔记。关闭不影响置顶。', 'Include useful context without a direct match. Pinned notes are independent of this option.'],
        ['maxRecall', 'notes', '每次召回上限', 'Notes per recall'],
        ['recallChars', 'chars', '上下文长度上限', 'Context budget', '包含提示和元数据，按 UTF-16 计。只放入完整笔记。', 'Includes instructions and metadata, in UTF-16 units. Only complete notes fit.'],
        ['modelCandidates', 'notes', '模型候选数', 'Model candidates', '每次重排或提炼最多发给模型的笔记数。', 'Maximum notes sent to the model for ranking or extraction.'],
        ['recallTimeoutMs', 'ms', '检索总超时', 'Retrieval timeout', '向量检索和模型重排共享此时限。', 'Shared by local embeddings and model ranking.'],
      ],
      vectors: [
        ['embeddingUrl', '', '本机服务地址', 'Local endpoint', '留空关闭。支持本机回环地址或经主机授权的 local://embeddinggemma-2（不开放端口）。', 'Leave blank to disable. Use a loopback URL or the host-authorized local://embeddinggemma-2 worker (no listening port).'],
        ['embeddingModel', '', '向量模型名称', 'Embedding model', '自动或只读模式下可检索中英文与代码笔记。EmbeddingGemma 2 优先使用 Vulkan GPU，失败时尝试本机 CPU。不会自动下载。', 'Automatic and read-only modes can search notes in Chinese, English and code. EmbeddingGemma 2 prefers the Vulkan GPU, with a local CPU fallback. No automatic download.'],
        ['embeddingTimeoutMs', 'ms', '向量阶段超时', 'Embedding timeout', '实际等待时间不超过检索总超时。', 'Also bounded by the overall retrieval timeout.'],
        ['embeddingCandidates', 'notes', '向量候选数', 'Candidate notes'],
        ['embeddingBatch', 'texts', '每批文本数', 'Texts per batch'],
        ['embeddingCache', 'notes', '内存缓存容量', 'In-memory cache', '只缓存笔记向量，填 0 禁用缓存。', 'Only note vectors are cached. Set to 0 to disable caching.'],
        ['embeddingSimilarity', 'percent', '最低余弦相似度', 'Minimum cosine similarity'],
        ['embeddingHits', 'notes', '向量结果上限', 'Vector result limit'],
      ],
      history: [
        ['historySessions', 'chats', '最近会话数', 'Recent sessions'],
        ['historyEvents', 'events', '每个会话的末尾事件数', 'Trailing events per session'],
        ['historyHits', 'snippets', '返回片段上限', 'Result limit'],
        ['historyChars', 'chars', '单个片段长度', 'Snippet length', '按 UTF-16 计。', 'In UTF-16 units.'],
        ['historyTimeoutMs', 'ms', '历史检索超时', 'History search timeout'],
      ],
    }
    const fields = Object.values(groups).flat()
    const labels = {
      zh: {
        title: '跨会话记忆', workspace: '工作区设置', select: '选择工作区', current: '当前', none: '没有已登记的工作区。仍可设置下方的配置档默认值。',
        scope: '仅对所选工作区生效，和 /memory 命令同步。', mode: '工作区模式', active: '已生效：{value}', inherit: '跟随默认（{value}）',
        auto: '自动', manual: '手动', readonly: '只读', off: '关闭',
        autoHelp: '助手可以读写笔记，并按下方设置自动学习和召回。', manualHelp: '助手可以读写笔记和本地检索，不自动学习或调用额外模型。',
        readonlyHelp: '助手可以读取和召回，不写入。仍可使用语义重排和本机向量服务。', offHelp: '停止助手访问，不删除笔记或既有对话。',
        historyMode: '允许检索过往会话', consent: '仅当你明确要求时，助手可查找本工作区未归档的其他会话。命中片段会进入模型上下文。', paused: '关闭模式下暂停历史检索。',
        applyWorkspace: '保存工作区设置', workspaceSaved: '工作区设置已保存', workspaceError: '无法读取此工作区的设置。请确认工作区仍存在且你有所有者权限。',
        workspaceConflict: '该工作区已在别处更改。请重新读取再编辑。', reload: '重新读取', reloadDraft: '放弃修改并重新读取',
        profile: '配置档设置', profileHelp: '适用于这个 DSH 配置档的所有工作区。工作区单独设置的模式优先。',
        costs: '自动学习、整理与语义重排会向当前模型发送筛选后的内容，可能消耗额外额度。笔记在主机上明文保存。',
        basics: '常用选项', learning: '学习与复核', queue: '后台任务与恢复', review: '整理与撤销', recall: '召回与上下文', vectors: '本机向量检索', history: '历史检索范围',
        learningOff: '后台自动学习已关闭。相关参数可提前设置。', reviewOff: '自动整理已关闭，整理间隔暂不生效。',
        historyHelp: '仅限制已授权工作区的搜索范围。调整这些数值不会开启历史检索。', vectorsHelp: '本机进程或兼容 OpenAI 的本机服务会收到查询和候选笔记。用 /memory status 查看检索状态。',
        search: '查找配置项', searchHint: '搜索名称或参数名', clear: '清除搜索', noMatch: '没有匹配的配置项。',
        hours: '小时', ms: '毫秒', chars: '字符', notes: '条', percent: '%', turns: '轮', jobs: '项', changes: '条', chats: '个', snippets: '条', texts: '条', events: '个',
        reset: '恢复配置档默认值', resetHint: '已预览继承值。保存后移除配置档的自定义项，不更改工作区覆盖或删除笔记。', resetOne: '重置「{name}」为默认值', resetField: '重置',
        defaults: '默认 {value}', range: '整数 {min}–{max}', enabled: '已启用', disabled: '未启用',
        configured: '已配置',
        invalidNumber: '请输入 {min}–{max} 范围内的整数。', invalidUrl: '使用 local://embeddinggemma-2 或完整的 HTTP(S) 回环路径（localhost、127.0.0.1 或 [::1]），不含凭据或参数。',
        invalidDeviceModel: '本机进程的模型名需为 embeddinggemma-2。',
        invalidModel: '请输入 1–128 个字符的模型名，不含控制字符。', invalid: '请检查「{field}」。', invalidFields: '请检查以下设置',
        discard: '放弃修改', save: '保存配置档设置', pending: '有未保存的修改', saving: '正在保存…', saved: '配置档设置已保存并生效',
        conflict: '配置档已在别处更改，未覆盖新值。请放弃本次修改后重新编辑。', failed: '未能确认保存。请检查连接、权限和配置后重试。',
        loading: '正在读取设置…', unavailable: '无法读取记忆配置。请确认插件已启用且已加载最新版，再刷新页面。', locked: '当前连接只允许查看设置。', retry: '重试',
        status: '在会话中用 /memory status 查看后台进度，/memory recent 查看自动笔记。',
      },
      en: {
        title: 'Cross-session memory', workspace: 'Workspace settings', select: 'Select workspace', current: 'Current', none: 'No registered workspaces. You can still change profile defaults below.',
        scope: 'Applies only to this workspace. Shared with the /memory commands.', mode: 'Workspace mode', active: 'Active: {value}', inherit: 'Use default ({value})',
        auto: 'Automatic', manual: 'Manual', readonly: 'Read only', off: 'Off',
        autoHelp: 'Allow reads and writes, with automatic learning and recall as configured below.', manualHelp: 'Allow assistant reads, writes and local search without background learning or extra model calls.',
        readonlyHelp: 'Read and recall but never write. Ranking and local embeddings may still run.', offHelp: 'Disable assistant access without deleting notes or existing conversations.',
        historyMode: 'Allow past-chat search', consent: 'On your explicit request, the assistant can search other unarchived chats in this workspace. Matches enter the model context.', paused: 'Past-chat search is paused while the mode is Off.',
        applyWorkspace: 'Save workspace settings', workspaceSaved: 'Workspace settings saved', workspaceError: 'Could not load this workspace. Check that it still exists and you have owner access.',
        workspaceConflict: 'This workspace changed elsewhere. Reload before editing.', reload: 'Reload', reloadDraft: 'Discard and reload',
        profile: 'Profile settings', profileHelp: 'Applies to all workspaces in this DSH profile. Explicit workspace modes take precedence.',
        costs: 'Learning, consolidation and ranking send filtered content to the current model and may count toward usage. Notes are stored in plaintext on the host.',
        basics: 'General', learning: 'Learning and verification', queue: 'Background tasks and recovery', review: 'Consolidation and undo', recall: 'Recall and context', vectors: 'Local embeddings', history: 'Past-chat search limits',
        learningOff: 'Background learning is off. Set preferences here for later.', reviewOff: 'Automatic consolidation is off. Intervals are paused.',
        historyHelp: 'Only limits searches in opted-in workspaces. These fields do not grant access.', vectorsHelp: 'The local worker or trusted OpenAI-compatible loopback service receives the query and candidate notes. Check /memory status for details.',
        search: 'Find profile settings', searchHint: 'Search by label or key', clear: 'Clear search', noMatch: 'No matching settings.',
        hours: 'hours', ms: 'ms', chars: 'chars', notes: 'notes', percent: '%', turns: 'turns', jobs: 'tasks', changes: 'changes', chats: 'sessions', snippets: 'snippets', texts: 'texts', events: 'events',
        reset: 'Reset profile to defaults', resetHint: 'Previewing inherited values. Save to remove profile overrides. Workspace overrides and notes will not change.', resetOne: 'Reset {name} to default', resetField: 'Reset',
        defaults: 'Default: {value}', range: 'Integer {min}–{max}', enabled: 'Enabled', disabled: 'Disabled',
        configured: 'Configured',
        invalidNumber: 'Enter a whole number from {min} to {max}.', invalidUrl: 'Use local://embeddinggemma-2 or a full HTTP(S) path on localhost, 127.0.0.1 or [::1], without credentials, a query or a fragment.',
        invalidDeviceModel: 'Set the model name to embeddinggemma-2 for the on-device worker.',
        invalidModel: 'Enter a model name of 1–128 characters without control characters.', invalid: 'Check “{field}”.', invalidFields: 'Check these settings',
        discard: 'Discard changes', save: 'Save profile settings', pending: 'Unsaved changes', saving: 'Saving…', saved: 'Profile settings saved and applied',
        conflict: 'The profile changed elsewhere. Nothing was overwritten. Discard your draft before editing the new values.', failed: 'Could not confirm the save. Check the connection, permissions and settings, then try again.',
        loading: 'Loading settings…', unavailable: 'Cannot read memory settings. Check that the plugin is enabled and up to date, then refresh the page.', locked: 'This connection has read-only access.', retry: 'Retry',
        status: 'Use /memory status in a chat to check progress and /memory recent to review learned notes.',
      },
    }
    for (const [key, , zh, en, zhHelp, enHelp] of fields) {
      labels.zh[key] = zh
      labels.en[key] = en
      if (zhHelp) {
        labels.zh[key + 'Help'] = zhHelp
        labels.en[key + 'Help'] = enHelp
      }
    }

    // Follow General Settings and the Switch/Input/Button primitives without
    // importing private client modules. The shell owns the side gutters.
    const css = `
      .dshm{display:flex;flex-direction:column;gap:28px;width:100%;min-width:0;padding:8px 0;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;overflow-wrap:anywhere;container-type:inline-size}
      .dshm *{box-sizing:border-box;min-width:0}
      .dshm h2,.dshm h3,.dshm p,.dshm form{margin:0}
      .dshm h2{margin-bottom:-4px;font-size:18px;line-height:28px;font-weight:500}
      .dshm h3{font-size:13px;line-height:22px;font-weight:500}
      .dshm .dm-sub,.dshm small{display:block;font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-secondary)}
      .dshm .dm-zone{display:grid;gap:10px;grid-template-columns:minmax(0,1fr)}
      .dshm .dm-card{padding:0 16px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4));background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2));border-radius:var(--dsw-radius-xl,20px)}
      .dshm .dm-row,.dshm .dm-inline,.dshm .dm-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
      .dshm .dm-row{flex-wrap:nowrap;gap:24px;padding:16px 0}
      .dshm .dm-row+.dm-row,.dshm .dm-rule,.dshm details+details{border-top:.5px solid var(--dsw-alias-border-l2)}
      .dshm .dm-label{flex:1;display:grid;gap:4px}
      .dshm .dm-heading{display:flex;align-items:center;flex-wrap:wrap;gap:0 8px}
      .dshm .dm-control{display:flex;align-items:center;gap:8px;max-width:100%;flex:none}
      .dshm .dm-control small{white-space:nowrap;font-size:14px}
      .dshm .dm-wide{display:grid;gap:8px;grid-template-columns:minmax(0,1fr)}
      .dshm .dm-wide :is(select,input){width:100%}
      .dshm :is(input,select,button,summary){font:inherit;color:inherit;scroll-margin-block:16px 144px}
      .dshm :is(button,summary,select){cursor:pointer}
      .dshm :is(button,select,input):disabled{opacity:.4;cursor:not-allowed}
      .dshm :is(select,button,summary,.dm-problems):focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
      .dshm input,.dshm .dm-search{height:34px;border:.5px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-3);border-radius:var(--dsw-radius-md,12px);padding:0 12px;font-size:13px}
      .dshm input::placeholder{color:var(--dsw-alias-label-tertiary)}
      .dshm select,.dshm input[type=number]{height:36px;padding:0 12px;border:0;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-module-platform);font-size:14px;max-width:100%;text-overflow:ellipsis}
      .dshm input[type=number]{width:104px;text-align:center;font-variant-numeric:tabular-nums}
      .dshm .dm-search{display:flex;align-items:center;gap:6px;padding:0 6px 0 10px;background:var(--dsw-alias-bg-layer-1)}
      .dshm .dm-search svg{flex:none;color:var(--dsw-alias-label-secondary)}
      .dshm .dm-search input{flex:1;height:100%;padding:0;background:transparent;border:0;font-size:14px}
      .dshm input:focus,.dshm .dm-search:focus-within{border-color:var(--dsw-alias-state-business-primary);outline:none}
      .dshm input[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-error-primary)}
      .dshm input:is([type=number],[aria-invalid=true]):focus{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-alias-state-business-primary);outline-offset:1px}
      .dshm button{display:inline-flex;align-items:center;justify-content:center;gap:4px;max-width:100%;border:0;border-radius:var(--dsw-radius-md,12px);background:transparent;min-height:36px;padding:0 14px}
      .dshm .dm-outline{box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3)}
      .dshm .dm-submit{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
      .dshm .dm-clear,.dshm .dm-revert{border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;min-height:28px;padding:0 10px}
      .dshm .dm-revert{min-height:22px;padding:0 4px}
      .dshm .dm-search button{width:24px;min-height:24px;padding:0;flex:none}
      .dshm .dm-switch{position:relative;flex:none;width:36px;height:20px;min-height:0;padding:2px;border-radius:999px;corner-shape:round;justify-content:flex-start;background:var(--dsw-alias-border-l3)}
      .dshm .dm-switch:disabled{opacity:.5;cursor:default}
      .dshm .dm-switch span{width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-switch-thumb,var(--dsw-alias-label-primary-foreground))}
      .dshm .dm-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary)}
      .dshm .dm-switch[aria-checked=true] span{background:var(--dsw-alias-label-primary-foreground);transform:translateX(16px)}
      @media(prefers-reduced-motion:no-preference){.dshm .dm-switch span{transition:transform 120ms ease}}
      .dshm .dm-actions{padding:12px 0}
      .dshm .dm-actions .dm-inline{margin-inline-start:auto}
      .dshm .dm-sticky{position:sticky;bottom:0;z-index:1;background:var(--dsw-alias-bg-layer-2);border-top:.5px solid var(--dsw-alias-border-l2)}
      .dshm .dm-actions :is([role=status],[role=alert]){flex:1 1 140px;font-size:12px;line-height:18px}
      .dshm [role=alert],.dshm .dm-error{color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 75%,var(--dsw-alias-label-primary))}
      .dshm .dm-problems{scroll-margin-block:16px 144px;padding:10px 12px;background:var(--dsw-alias-bg-module-platform);border-radius:var(--dsw-radius-md,12px);font-size:13px}
      .dshm .dm-problems button{color:var(--dsw-alias-label-primary);text-decoration:underline;text-underline-offset:3px}
      .dshm .dm-ok{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary)}
      .dshm .dm-ok::before{content:'';flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary)}
      .dshm progress{display:block;width:100%;height:4px;accent-color:var(--dsw-alias-state-business-primary)}
      .dshm details summary{display:flex;align-items:center;gap:8px;list-style:none;padding:14px 8px;margin:0 -8px;border-radius:var(--dsw-radius-md,12px)}
      .dshm details summary::-webkit-details-marker{display:none}
      .dshm summary>span{flex:1}
      .dshm summary small{max-width:55%;text-align:end}
      .dshm summary svg{flex:none;color:var(--dsw-alias-label-secondary)}
      .dshm details[open] summary svg{transform:rotate(180deg)}
      .dshm .dm-info{padding:0 0 12px}
      .dshm .dm-sub+.dm-sub{margin-top:4px}
      .dshm .dm-active{display:inline-flex;border-radius:999px;corner-shape:round;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
      .dshm .dm-empty{padding:16px;text-align:center}
      @media(hover:hover){
        .dshm :is(.dm-clear,.dm-revert,.dm-outline,select,summary):hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
        .dshm .dm-submit:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
      }
      .dshm :is(.dm-clear,.dm-revert,.dm-outline,summary):active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}
      @container (max-width:440px){
        .dshm .dm-row:not(.dm-flag){display:grid;gap:8px;grid-template-columns:minmax(0,1fr)}
        .dshm .dm-row select{width:100%}
        .dshm .dm-flag{gap:16px}
        .dshm .dm-actions{gap:4px;padding:8px 0}
        .dshm .dm-actions .dm-inline{gap:4px;justify-content:flex-end}
        .dshm .dm-actions button{padding-inline:8px;font-size:13px}
      }
      @media(max-height:540px){.dshm .dm-sticky{position:static}}
      @media(forced-colors:active){
        .dshm :is(.dm-outline,.dm-submit,.dm-switch){border:1px solid ButtonText}
        .dshm .dm-switch{padding:1px;forced-color-adjust:none;color:ButtonText;background:Canvas}
        .dshm .dm-switch span{background:ButtonText}
        .dshm .dm-switch[aria-checked=true]{background:Highlight}
        .dshm .dm-switch[aria-checked=true] span{background:HighlightText}
        .dshm input:focus,.dshm .dm-search:focus-within,.dshm .dm-switch:focus-visible{outline:2px solid Highlight}
      }
      @media(pointer:coarse){
        .dshm :is(input,select),.dshm .dm-search input,.dshm input[type=number]{font-size:16px}
        .dshm .dm-control :is(input,select),.dshm .dm-search,.dshm .dm-actions button,.dshm .dm-inline>.dm-clear{min-height:44px}
        .dshm .dm-search button{width:40px;min-height:40px}
        .dshm .dm-revert{min-height:36px;padding-inline:8px}
        .dshm .dm-problems button{min-height:44px}
        .dshm .dm-switch::before{content:'';position:absolute;inset:-12px -4px}
      }`

    const Button = (text, onClick, disabled, className = 'dm-outline') => h('button', { type: 'button', className, onClick, disabled }, text)
    const Info = text => h('p', { className: 'dm-sub' }, text)
    const Busy = text => h('progress', { 'aria-label': text })
    const message = (t, key) => key && h('span', key.endsWith('Saved') || key === 'saved'
      ? { role: 'status', className: 'dm-ok' } : { role: 'alert' }, t(key))

    function Toggle({ value, onChange, ...props }) {
      return h('button', { ...props, type: 'button', role: 'switch', className: 'dm-switch', 'aria-checked': value,
        onClick: () => onChange(!value) }, h('span', { 'aria-hidden': true }))
    }

    function Mode({ t, value, onChange, inherited, ...props }) {
      return h('select', { ...props, value, onChange: e => onChange(e.target.value) },
        inherited && h('option', { value: 'inherit' }, t('inherit', { value: t(inherited) })),
        modes.map(mode => h('option', { key: mode, value: mode }, t(mode))))
    }

    function Search({ t, value, onChange }) {
      const input = useRef(null)
      const clear = () => { onChange(''); input.current?.focus() }
      return h('div', { className: 'dm-search' },
        h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5,
          strokeLinecap: 'round', 'aria-hidden': true }, h('circle', { cx: 7, cy: 7, r: 5 }), h('path', { d: 'm11 11 3 3' })),
        h('input', { ref: input, type: 'text', role: 'searchbox', 'aria-label': t('search'), placeholder: t('searchHint'), value,
          onChange: event => onChange(event.target.value), onKeyDown: event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') event.preventDefault()
            if (event.key === 'Escape' && value) { event.preventDefault(); event.stopPropagation(); clear() }
          } }),
        value && h('button', { type: 'button', className: 'dm-clear', 'aria-label': t('clear'), title: t('clear'), onClick: clear },
          h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5,
            strokeLinecap: 'round', 'aria-hidden': true }, h('path', { d: 'm4 4 8 8m0-8-8 8' }))))
    }

    function Row({ id, title, detail, error, wide, flag, action, children }) {
      return h('div', { className: 'dm-row' + (wide ? ' dm-wide' : flag ? ' dm-flag' : '') },
        h('div', { className: 'dm-label' },
          h('div', { className: 'dm-heading' }, h('label', { htmlFor: id }, title), action),
          h('small', { id: id + '-help' }, detail), error && h('small', { id: id + '-error', className: 'dm-error' }, error)),
        h('div', { className: 'dm-control' }, children))
    }

    function Workspace({ t, rpc, useSessions, useWorkspaces, defaultMode, writable }) {
      const id = useId()
      const session = useSessions(state => Object.values(state.byId).find(row => row.retainedBy?.mainView > 0)?.id)
      const items = useWorkspaces(state => state.items)
      const phase = useWorkspaces(state => state.phase)
      const unavailable = useWorkspaces(state => state.state === 'error')
      const current = session && items.find(item => item.sessionIds.includes(session))?.workspaceId
      const [selected, select] = useState('')
      const [edited, edit] = useState(null)
      const [data, setData] = useState(null)
      const [feedback, notify] = useState('')
      const [pending, setPending] = useState(false)
      const [reload, refresh] = useState(0)
      const request = useRef(null)
      const target = selected || current || (items.length === 1 ? items[0].workspaceId : '')
      const item = items.find(row => row.workspaceId === target)
      const workspaceId = item?.workspaceId
      const prefs = data?.workspaceId === workspaceId ? data : null
      const draft = edited ?? prefs
      const dirty = !!(prefs && edited && (edited.mode !== prefs.mode || edited.history !== prefs.history))
      const disabled = !writable || pending || feedback === 'workspaceConflict'
      const effective = draft?.mode === 'inherit' ? defaultMode : draft?.mode
      const read = () => { edit(null); refresh(n => n + 1) }
      const change = patch => { select(workspaceId); edit({ ...draft, ...patch }); notify('') }
      const transfer = useCallback(async (workspaceId, update) => {
        request.current?.abort()
        const controller = request.current = new AbortController()
        setPending(true)
        notify('')
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])
          const response = await rpc.call('/api', 'dsh-memory.workspace', { workspaceId, ...update }, signal)
          if (controller.signal.aborted) return
          if (response.ok && response.value.workspaceId === workspaceId) {
            setData(response.value)
            edit(null)
            if (update) notify('workspaceSaved')
          } else if (response.error?.code === 'MEMORY_CONFLICT') notify('workspaceConflict')
          else notify(update ? 'failed' : 'workspaceError')
        } catch {
          if (!controller.signal.aborted) notify(update ? 'failed' : 'workspaceError')
        } finally { if (!controller.signal.aborted) setPending(false) }
      }, [rpc])
      useEffect(() => {
        edit(null)
        setData(null)
        setPending(false)
        notify('')
        if (workspaceId) void transfer(workspaceId)
        return () => request.current?.abort()
      }, [workspaceId, reload, transfer])

      const empty = unavailable ? message(t, 'workspaceError') : phase === 'ready' ? Info(t('none')) : Busy(t('loading'))
      return h('section', { className: 'dm-zone', 'aria-labelledby': id },
        h('div', { className: 'dm-inline' }, h('h3', { id }, t('workspace')),
          prefs && h('span', { className: 'dm-active' }, t('active', { value: t(prefs.mode === 'inherit' ? defaultMode : prefs.mode) }))),
        !items.length ? empty : h('div', { className: 'dm-card' },
          h(Row, { id: id + '-ws', title: t('select'), wide: true, detail: t('scope') },
            h('select', { id: id + '-ws', value: workspaceId || '', title: item?.path, disabled: dirty || pending, 'aria-describedby': id + '-ws-help',
              onChange: event => select(event.target.value) },
            !item && h('option', { value: '' }, t('select')),
            items.map(row => h('option', { value: row.workspaceId, key: row.workspaceId },
              (row.workspaceId === current ? t('current') + ' · ' : '') + (row.title ? row.title + ' · ' : '') + row.path)))),
          prefs && h(Row, { id: id + '-mode', title: t('mode'), detail: t(effective + 'Help') },
            h(Mode, { id: id + '-mode', 'aria-describedby': id + '-mode-help', t, value: draft.mode, inherited: defaultMode,
              disabled, onChange: mode => change({ mode }) })),
          prefs && h(Row, { id: id + '-history', title: t('historyMode'), flag: true,
            detail: t('consent') + (effective === 'off' ? ' ' + t('paused') : '') },
            h(Toggle, { id: id + '-history', 'aria-label': t('historyMode'), 'aria-describedby': id + '-history-help', value: draft.history,
              disabled, onChange: history => change({ history }) })),
          pending && Busy(t(dirty ? 'saving' : 'loading')),
          item && h('div', { className: 'dm-actions dm-rule' }, message(t, feedback),
            dirty && !feedback && h('small', { role: 'status' }, t(pending ? 'saving' : 'pending')),
            h('div', { className: 'dm-inline' },
              Button(t(dirty ? 'reloadDraft' : 'reload'), read, pending, 'dm-clear'),
              dirty && Button(t('applyWorkspace'), () => transfer(workspaceId, {
                mode: draft.mode, history: draft.history, revision: prefs.revision,
              }), disabled, 'dm-submit')))))
    }

    function validate(t, key, value, meta) {
      if (typeof meta.default === 'number') {
        if (!/^\d+$/.test(String(value)) || Number(value) < meta.min || Number(value) > meta.max) return t('invalidNumber', meta)
      } else if (key === 'embeddingUrl' && value) {
        if (value === 'local://embeddinggemma-2') return
        if (value.length > 2048 || /[\s\\?#\p{Cc}]/u.test(value)
          || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?\//i.test(value)) return t('invalidUrl')
        try {
          const { pathname } = new URL(value)
          if (pathname === '/' || pathname.startsWith('//')) return t('invalidUrl')
        } catch { return t('invalidUrl') }
      } else if (key === 'embeddingModel' && (!value.trim() || value.length > 128 || /\p{Cc}/u.test(value))) return t('invalidModel')
    }

    function Field({ t, field, meta, base, value, error, overridden, update, reset, disabled, id }) {
      const [key, unit] = field
      const props = { id, name: key, disabled, 'aria-invalid': !!error,
        'aria-describedby': id + '-help' + (unit ? ' ' + id + '-unit' : '') + (error ? ' ' + id + '-error' : '') }
      const flag = typeof meta.default === 'boolean'
      const numeric = typeof meta.default === 'number'
      const wide = key === 'embeddingUrl' || key === 'embeddingModel'
      const help = key === 'defaultMode' ? t(value + 'Help') : field[4] && t(key + 'Help')
      const fallback = key === 'defaultMode' ? t(base) : flag ? t(base ? 'enabled' : 'disabled')
        : key === 'embeddingUrl' ? t(base ? 'enabled' : 'disabled') : base
      const detail = [help, numeric && t('range', meta), t('defaults', { value: fallback })].filter(Boolean).join(' · ')
      const text = t('resetOne', { name: t(key) })
      // Keep the control aligned even when an edit reveals the reset action.
      const action = overridden && h('button', { type: 'button', disabled, 'aria-label': text, title: text, className: 'dm-revert',
        onClick: event => {
          if (event.detail === 0) event.currentTarget.form?.elements.namedItem(key)?.focus()
          reset()
        } }, t('resetField'))
      return h(Row, { title: t(key), id, detail, flag, wide, error, action },
        key === 'defaultMode' ? h(Mode, { ...props, t, value, onChange: update })
          : flag ? h(Toggle, { ...props, 'aria-label': t(key), value, onChange: update })
            : h('input', { ...props, value, autoComplete: 'off', spellCheck: false,
              ...numeric ? { type: 'number', inputMode: 'numeric', step: 1, min: meta.min, max: meta.max }
                : { type: key === 'embeddingUrl' ? 'url' : 'text', placeholder: key === 'embeddingUrl' ? 'http://127.0.0.1:11434/v1/embeddings' : 'bge-m3' },
              onChange: e => update(e.target.value) }),
        unit && h('small', { id: id + '-unit' }, t(unit)))
    }

    function Profile({ t, form, live, schema }) {
      const id = useId()
      const root = useRef(null)
      const problems = useRef(null)
      const [draft, stage] = useState(null)
      const [filter, search] = useState('')
      const [messageKey, notify] = useState('')
      const [busy, setBusy] = useState(false)
      const [expanded, expand] = useState({})
      const [focusKey, focus] = useState('')
      const values = draft?.source ?? live
      const conflict = draft && values.revision !== live.revision && !busy
      const disabled = busy || !live.writable
      const query = filter.trim().toLowerCase()
      const ops = [], errors = {}, resolved = {}, bases = {}
      const edits = draft?.edits ?? {}
      const resets = draft?.resets ?? {}
      for (const [key] of fields) {
        const meta = schema[key].meta
        const initial = values.value[key]
        const base = bases[key] = values.base?.[key] ?? meta.default
        const input = resolved[key] = resets[key] ? base : edits[key] ?? initial
        if (resets[key]) {
          if (Object.hasOwn(values.user ?? {}, key) || base !== initial) ops.push({ op: 'unset', path: [key] })
        } else if (edits[key] !== undefined) {
          const error = validate(t, key, input, meta)
          if (error) errors[key] = error
          const value = typeof initial === 'number' ? Number(input) : typeof input === 'string' ? input.trim() : input
          if (error || value !== initial) ops.push({ op: 'set', path: [key], value })
        }
      }
      if (resolved.embeddingUrl === 'local://embeddinggemma-2' && resolved.embeddingModel !== 'embeddinggemma-2') {
        errors.embeddingModel = t('invalidDeviceModel')
      }
      const dirty = ops.length > 0
      const invalidKeys = Object.keys(errors)
      const invalid = invalidKeys[0]
      const clear = () => { stage(null); notify('') }
      const change = (key, value, reset = false) => {
        notify('')
        stage({ source: values, edits: { ...edits, [key]: value }, resets: { ...resets, [key]: reset } })
      }
      const restore = () => {
        search('')
        stage({ source: values, resets: Object.fromEntries(fields.map(([key]) => [key, true])) })
        notify('')
      }
      useEffect(() => {
        if (!focusKey) return
        const target = focusKey === 'summary' ? problems.current : root.current?.elements.namedItem(focusKey)
        target?.focus()
        focus('')
      }, [focusKey])
      const reveal = key => {
        search('')
        const group = Object.keys(groups).find(name => groups[name].some(([field]) => field === key))
        expand({ ...expanded, [group]: true })
        focus(key)
      }
      const save = async event => {
        event.preventDefault()
        if (disabled || !dirty || conflict) return
        if (invalid) {
          if (invalidKeys.length > 1) focus('summary')
          else reveal(invalid)
          return
        }
        setBusy(true)
        notify('')
        try {
          if (await form.mutate(ops, values.revision)) {
            stage(null)
            notify('saved')
          } else notify('failed')
        } catch { notify('failed') } finally { setBusy(false) }
      }
      const renderField = field => {
        const [key] = field
        const overridden = !resets[key] && (Object.hasOwn(values.user ?? {}, key) || !!errors[key] || String(resolved[key]) !== String(bases[key]))
        return h(Field, { key, field, t, id: id + '-' + key, disabled, meta: schema[key].meta, value: resolved[key],
          error: errors[key], base: bases[key], overridden,
          update: value => change(key, value), reset: () => change(key, undefined, true) })
      }
      let basics
      const advanced = []
      for (const [name, entries] of Object.entries(groups)) {
        const list = query ? entries.filter(([key]) => [key, t(name), t(key), labels.zh[key + 'Help'] && t(key + 'Help')]
          .some(text => text && text.toLowerCase().includes(query))) : entries
        if (!list.length) continue
        if (name === 'basics') {
          basics = h('div', { className: 'dm-card', role: 'group', 'aria-label': t(name) }, list.map(renderField))
          continue
        }
        const hint = name === 'history' || name === 'vectors' ? t(name + 'Help')
          : ['learning', 'queue', 'review'].includes(name) && !resolved.autoLearn ? t('learningOff')
            : name === 'review' && !resolved.autoReview ? t('reviewOff') : ''
        const error = entries.find(([key]) => errors[key])
        const changed = entries.some(([key]) => ops.some(op => op.path[0] === key))
        const open = expanded[name] ?? !!query
        // Settings cycles through explicit tab stops and form controls. Do not
        // leave collapsed inputs in that list; Profile owns their drafts.
        advanced.push(h('details', { key: name, open },
          h('summary', { tabIndex: 0, onClick: e => { e.preventDefault(); expand({ ...expanded, [name]: !open }) } }, h('span', null, t(name)),
            error ? h('small', { className: 'dm-error' }, t('invalid', { field: t(error[0]) }))
              : changed ? h('small', null, t('pending')) : name === 'vectors' && h('small', null, t(resolved.embeddingUrl ? 'configured' : 'disabled')),
            h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5,
              strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'm4 6 4 4 4-4' }))),
          open && hint && h('div', { className: 'dm-info' }, Info(hint)),
          open && h('div', { className: 'dm-rule' }, list.map(renderField))))
      }
      return h('form', { ref: root, className: 'dm-zone', noValidate: true, onSubmit: save, 'aria-labelledby': id },
        h('div', { className: 'dm-inline' }, h('h3', { id }, t('profile')),
          Button(t('reset'), restore, disabled || (!dirty && !fields.some(([key]) => Object.hasOwn(live.user ?? {}, key))), 'dm-clear')),
        h('div', null, Info(t('profileHelp')), Info(t('costs'))),
        h(Search, { t, value: filter, onChange: value => { search(value); expand({}) } }),
        invalidKeys.length > 1 && h('div', { ref: problems, className: 'dm-problems', role: 'alert', tabIndex: -1, 'aria-label': t('invalidFields') },
          h('p', null, t('invalidFields')),
          invalidKeys.map(key => h('button', { key, type: 'button', className: 'dm-clear', onClick: () => reveal(key) }, t(key)))),
        basics, advanced.length > 0 && h('div', { className: 'dm-card' }, advanced),
        !basics && !advanced.length && h('p', { className: 'dm-empty dm-sub', role: 'status' }, t('noMatch')),
        busy && Busy(t('saving')),
        (dirty || messageKey || conflict) && h('div', { className: 'dm-actions dm-sticky' },
          conflict ? message(t, 'conflict') : messageKey ? message(t, messageKey) :
            h('span', { role: 'status' }, busy ? t('saving') : invalid ? t('invalid', { field: t(invalid) }) :
              dirty ? t(fields.every(([key]) => resets[key]) ? 'resetHint' : 'pending') : ''),
          draft && h('div', { className: 'dm-inline' }, Button(t('discard'), clear, busy),
            h('button', { type: 'submit', className: 'dm-submit', disabled: disabled || !dirty || !!conflict }, t('save')))),
        Info(t('status')))
    }

    function useStore(source) {
      return useSyncExternalStore(useCallback(fn => source.subscribe(fn), [source]), () => source.getSnapshot())
    }

    function Section({ t, form, mirror, meta, rpc, useSessions, useWorkspaces }) {
      const live = useStore(form)
      const snapshot = useStore(mirror)
      const schema = useMemo(() => {
        const view = snapshot.view?.namespaces.find(item => item.ns === ns)
        try { return view && meta(view.schema) } catch { return undefined }
      }, [snapshot.view, meta])
      const waiting = live.status === 'loading' && !snapshot.error && !snapshot.view
      const ready = live.status === 'ready' && fields.every(([key]) => schema?.[key]?.meta && live.value[key] !== undefined)
      return h('div', { className: 'dshm' }, h('style', null, css), h('h2', null, t('title')),
        !ready ? h('div', { className: 'dm-zone' }, waiting ? Busy(t('loading')) : message(t, 'unavailable'),
          snapshot.status === 'idle' && snapshot.error && Button(t('retry'), () => mirror.ensure())) : h(React.Fragment, null,
          !live.writable && Info(t('locked')),
          h(Workspace, { t, rpc, useWorkspaces, useSessions, writable: live.writable, defaultMode: live.value.defaultMode }),
          h(Profile, { t, live, form, schema })))
    }

    function Icon({ size }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: 'M7 21a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3h13v12H7a3 3 0 0 0 0 6h13m-1-5v5M9 3v8l2.5-2 2.5 2V3' }))
    }

    return {
      inject: ['slots', 'locale', 'connection', 'configForms', 'settingsSchema'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, labels))
        const t = ctx.locale.bind(ns)
        const props = {
          rpc: ctx.connection.rpc, form: ctx.configForms.get(ns), mirror: ctx.configForms.describe(),
          meta: value => ctx.settingsSchema.rehydrate(value).dict,
        }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: ns, order: 21, label: () => t('title'), locale: ns, registrant: ns,
          inject: () => props,
        }, Section))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: ns, registrant: ns,
        }, Icon))
      },
    }
  },
})
