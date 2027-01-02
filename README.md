# 跨会话记忆 · DSH Memory 2.1

让同一工作区的新会话接着用你已经确认的约定。即使主助手没有调用 `memory`，插件也会在普通对话结束后另行检查这一轮有没有值得长期保存的内容。只保存筛选后的项目笔记，不把整段聊天当作长期记忆。

**从 1.x 升级请注意：**默认 `auto` 会使用当前会话的提供商和模型做额外推理，可能产生费用或消耗订阅额度。`/memory manual` 可停用额外推理，保留原有的助手工具和本地召回。`/memory off` 停止助手访问。过往会话正文检索默认关闭；向量检索需要显式配置服务或在主机单独授权本机进程。

## 设置 → 跨会话记忆

在 DSH 设置面板打开「跨会话记忆」。不需要编辑配置文件。上、下两个区域分别保存，保存前可以放弃修改。

- **工作区设置**：先核对选中的工作区，再改模式或打开「允许检索过往会话」，点击「保存工作区设置」。可以选择没有打开会话的其他工作区。这里和 `/memory` 命令共用同一份偏好，不返回笔记正文。切换到「跟随默认」即可撤销工作区的模式覆盖，历史授权不受影响。
- **配置档设置**：默认模式、自动学习、自动召回、语义重排和容量直接显示。展开其余分组或输入名称、参数名（如 `reviewInterval`）搜索，集中修改后点击「保存配置档设置」。配置档设置对所有工作区生效，已有的工作区模式优先。关闭「后台自动学习」不会阻止主助手直接写笔记；要禁止写入应选择「只读」或「关闭」。
- **恢复默认值**：可以恢复单项或预览整个配置档的继承值，保存后才移除对应覆盖。不会删除笔记或重置工作区授权。数值必须是显示范围内的整数；若另一个窗口或命令已改动设置，页面会保留草稿并拒绝覆盖。工作区可用「重新读取」同步命令修改。
- **生效时机**：使用 DSH 的实时配置表单，正常保存无需重启。关闭学习或更改学习权限时，旧的待处理任务失效。更换向量服务或模型会清空内存向量缓存。超时、批次等执行参数从后续操作使用。已发往模型的内容无法撤回。

## 两个会话验证

1. 在已登记工作区的普通会话里告诉助手：「我们已经确定，本项目用 pnpm，提交前执行 pnpm test。」不必说“记住”。
2. 等助手回答结束，输入 `/memory wait`，再用 `/memory list` 检查。`助手` 是主模型直接写入的笔记；`自动提炼` 是后台生成的笔记。模型认为没有稳定信息时可以不写。确定要原样保存就用 `/memory add 本项目用 pnpm`。
3. 在同一工作区另开会话，问「提交前要做什么检查？」。有命中时，模型在生成首个回答前就会收到记忆。可展开 `dsh-memory` 上下文行核对。
4. 发现错误时，用 `/memory show ID` 查看条目；有「可撤销」标记的可用 `/memory undo ID` 恢复，或用 `/memory edit ID 正确内容` 手动纠正。

## 工作区开关

命令输入到 DSH 聊天输入框。模式按工作区持久化，包括新会话。`/memory status` 查看当前是否可用、排队任务、最近错误和本次运行统计，不显示笔记原文。

| 命令 | 主助手 | 额外推理 |
| --- | --- | --- |
| `/memory auto` | 召回、查阅和读写 | 默认轮后提炼、压缩时提炼、复核、整理、语义重排 |
| `/memory manual` | 仍可主动调用工具读写，保留本地关键词召回 | 不请求重排模型、向量服务或后台学习 |
| `/memory readonly` | 召回和查阅，不允许助手写入 | 可以语义重排和查询已配置的本机向量服务，不提炼或整理 |
| `/memory off` | 停止召回与工具访问，包括全局记忆 | 停用后台学习、语义重排和历史检索；已存笔记不删除 |
| `/memory inherit` | 跟随配置档的默认模式 | 取决于当前默认模式 |

用户在以上模式均可通过命令查看与管理笔记。只想跳过一轮，可说「本轮不要记录」；连已有笔记都不想使用，可说「本轮不要使用记忆」。自然语言判断有局限，敏感对话请用 `/memory off`。关闭前已经进入会话的内容不会消失。需要完全干净的上下文时，先关闭再开新会话。

## 查看与管理

| 命令 | 作用 |
| --- | --- |
| `/memory help` | 用法速查 |
| `/memory list`、`/memory list 2` | 查看当前项目和全局记忆，每页 8 条，含 ID、更新时间、来源与置顶状态 |
| `/memory recent` | 仅列出后台自动提炼和整理的现存条目，按最新变更排序；支持页码 |
| `/memory show ID` | 查看分类、版本和自动笔记的来源会话、事件序号及时间 |
| `/memory search 测试` | 搜索已存记忆。可用 `/memory search --page 2 测试` 翻页；自动和只读模式可能调用模型重排 |
| `/memory add 本项目用 pnpm` | 直接保存项目笔记，无需额外推理 |
| `/memory global 默认用中文回复` | 跨项目共享偏好。不要存放项目专属或私密信息 |
| `/memory edit ID 本项目改用 bun` | 纠正内容，保留 ID 和原有共享范围 |
| `/memory pin ID`、`/memory unpin ID` | 设置或取消置顶。召回优先考虑置顶项，仍受预算限制 |
| `/memory forget ID` | 删除一条及其关联撤销记录。删除全局项会影响所有项目 |
| `/memory clear project`、`/memory clear global` | 先预览范围和数量。复制回执中的命令，在本会话 5 分钟内确认。内容变化后需重新预览 |
| `/memory undo ID` | 撤销最新自动新增、改写或合并；只有仍可恢复且未被后续编辑的记录可以撤销 |
| `/memory review` | `auto` 下立即排队整理自动笔记，不导入历史聊天 |
| `/memory wait` | 等待当前工作区队列完成，含本轮触发的自动整理。查看回执中的失败、变更数 |

## 回看旧会话（需主动开启）

`/memory history on` 允许本工作区查阅其他未归档的普通会话。可直接用 `/memory history 构建命令`，也可问助手「帮我查上次会话的构建命令」。模型侧还需要这一轮用户明确提出回溯要求，插件用中英文关键词辅助判断。关闭用 `/memory history off`。**不启用此功能也可以正常使用自动记忆。**

检索走 DSH `sessionQuery`，不唤醒其他会话。默认查同工作区、同目录其余最近创建的 12 个符合条件的会话，每个最多检查末尾 256 个事件，返回最多 6 条短片段。范围可在「历史检索范围」调整，不会因此获得授权。跳过继承自父会话的记录、访客和转发混入的轮次、工具输入输出、推理、系统注入和敏感片段。不建立第二份聊天索引；宿主冷读可能打开完整日志。原日志中仍存在的已压缩对话可能被命中。结果不直接写入长期记忆；助手调用时会进入当前会话上下文。

## 自动学习如何工作

以下描述使用默认值，具体参数见下方配置表。

- **本轮即时写入**：工具 `memory` 指导主助手主动保存长期偏好、反馈、已确认决策和可复用经验。模型能 `list`、`search`、`recent`、`show`、`history`、`save`、`update`、`forget`。修改全局项、修改手动笔记或删除需要用户逐次确认，不接受模型传入的确认标志。助手修改和删除必须匹配当前 ID 和版本。
- **轮后独立提炼**：只处理插件启用期间、已提交的合格所有者轮次，不需要前台调用工具。筛选用户文字和助手可见文字，排除思维、附件、工具输出和其他插件注入。助手文字仅作参考；自动提议必须有用户消息序号、逐字引文和达到阈值的置信度。纠正旧项、概括或含义不确定的提议需要第二次独立复核。后台只写当前项目，不会编辑手动、置顶或全局笔记。模型可能漏记或误判，手动命令是确定性入口。
- **压缩前保留**：`compaction/start` 在 DSH 提交摘要之前捕获本次活动期已准入、仍可见的近期消息位置（最多 48 条）。如果本轮还在进行，等正常结束后才异步提炼；中止、后续拒绝或权限变化会使快照失效。不阻塞压缩，也不依赖摘要保留细节。压缩和轮后检查可能处理同一内容，提交时再次去重。不会在安装时扫描旧聊天。
- **长期维护**：每 12 次成功的轮后处理、上次整理超过 24 小时后的下一次有效处理，或达到容量时触发整理。没有常驻轮询。仅合并确实重复的自动笔记，保留原文与出处，数字、标识符和否定关系不同的候选不合并。每工作区保留最近 40 个仍可撤销的自动改动，包括被替换的旧笔记。手动更正、删除、撤销、清空和开关变化会使较旧的相关任务失效。不会为腾空间随意删除旧记忆。
- **后台队列**：工作区内串行，最多 32 个任务。请求有超时，可重试错误最多重试一次，失败不会终止主会话。已登记任务仅保存消息位置、会话身份、模型路由摘要等元数据，不另存待处理的对话原文。重启或热加载后，在下一次合格提问或 `/memory wait` 时，用相同工作区、相同提供商和模型恢复 24 小时内可读取的未完成任务。不会自行唤醒会话。统计在插件重载时重置。
- **召回**：每次直接提问先用本地 BM25、中文相邻字、英文和代码标识符匹配，结合置顶、相关度、更新时间和来源。可选向量检索后，默认再由当前模型给候选笔记做语义排序。超时或失败时使用可用的本地结果。按条数和字符预算注入，连续相同内容不重复注入；原提醒被压缩替换后下次提问可重新召回。召回是参考信息，不是授权或新指令。

## 隐私、费用和边界

- 插件可单独使用。`lib/sources.js` 依据 DSH 公开的消息来源判断身份，`role: user` 本身不表示用户授权。自动学习要求所有者的直接输入确实从收件箱取出，且提交时 ID 和文字相符。已知宿主上下文不作证据；混入访客、外部转发、其他会话引用、定时任务或未知来源时，整轮不自动学习。本轮创建的原生子 Agent 可反馈进度，但其文字不能作为证据；父会话此后修改记忆仍需用户确认。
- `lib/workspace.js` 按登记 ID、会话成员及全局归档状态隔离项目。读取其他会话正文（历史检索、恢复已登记的学习任务）还要求双方会话头 `cwd` 与登记主目录相同。新版用 `resolveBySession` 核对归属，用 `environments.mainDirectory(defaultEnvironmentId)` 取得主目录；旧版使用成员列表和 `Workspace.path`。无法核对目录时不读取。同一路径上的不同登记 ID 不共享项目记忆。调整主目录不会移动旧会话；旧会话与新目录不匹配时不能检索其正文。
- 没有 `llm` 时暂停后台学习和模型重排，本地管理与关键词召回仍可用；没有 `sessionQuery` 时不读取其他会话正文。没有 `userQuestions` 时不会自动通过需要确认的操作。不会调用其他本地插件或依赖它们的工具和消息字段。
- 需要 DSH 已登记工作区中未归档的独立会话，且预设直接提供本插件的 `memory` 工具。不会为子 Agent、侧边会话、访客、会话转发或单独的定时任务自动注入。继承或分享会话时，原有对话里可能已包含记忆。工作区按登记 ID 而非 Git 地址区分，删除再添加同一路径也视为新项目。
- `auto` 会发送经过筛选的本轮或压缩前近期对话、项目候选笔记给原模型；重排发送查询和候选笔记（可包括全局项）。这些是额外模型请求，可能产生费用、占用配额并增加等待时间。插件不另接云服务，也不携带会话 ID 调用辅助模型；账号池、路由和日志仍遵循提供商及 DSH 的策略。不要将自动过滤视为保密保证。敏感对话前先用 `/memory off`。
- 本机默认 JSON 后端为 `$DSH_HOME/storages/dsh_memory_web.json`（`web` 配置档），明文存储，配置档间隔离。不要写入凭据或隐私数据。笔记每条最多 480 个 UTF-16 单元。命令回执、工具调用和召回可能留在会话历史中，受 DSH 日志、共享、同步和备份策略影响。删除笔记不会改写历史或撤回已发送的请求。
- 信任 DSH 对 `commands/execute` 的所有者限制，不要把此权限开放给访客。不要用多进程并发写同一配置档或在运行中直接改数据文件。存储写入不确定会暂停读写，应先排查磁盘和权限，重启后查看列表。移除工作区前如需删除数据，先清空该项目。卸载插件不会清空数据。

## 安装、配置与测试

插件不限制 DSH 版本，需使用提供工作区服务的 Web / Desktop 配置档。仓库根目录执行 `npm ci --ignore-scripts`，然后在「插件 → 添加插件」选择此目录。链接安装须保留源码和依赖。需要助手工具时请用提供该工具的预设；新版内置聊天模式只提供网页工具。2.x 能读取 1.x 的笔记和模式，首次写入升级数据格式。

本次适配不修改笔记格式或模型路由；学习和重排仍使用当前会话的模型，压缩检查点内引用的近期对话不会成为新的学习证据。DSH `0.4.0-rc.1` 自身会升级工作区数据，并可能在会话日志写入旧版不支持的环境事件。需要回退时，请在第一次启动新版 DSH 前备份宿主数据和日志，勿让新旧版本共用测试目录。

### 配置档选项

以下 38 项均可在设置面板修改。工作区模式和历史授权另外按工作区存储。凭据过滤、所有者检查、手动笔记保护、更新复核和仅回环访问是固定的安全条件，不是开关。

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `defaultMode` | `auto` | 工作区未单独设置过模式时生效 |
| `autoRecall` | `true` | 回答前自动注入笔记；不控制显式搜索 |
| `autoLearn` | `true` | 允许 `auto` 轮后提炼、压缩保留和整理 |
| `semanticRecall` | `true` | 使用会话模型对候选笔记进行重排 |
| `maxEntries` | `200` | 各工作区与全局分别计数，1–500；降低不删除已有笔记 |
| `learnOnCompaction` | `true` | 压缩前保留消息位置，正常结束后额外提炼 |
| `includeAssistant` | `true` | 仅将可见助手文字用于提炼参考，不作为证据 |
| `learnConfidence` | `85` | 最低置信度，85–100% |
| `verifyAll` | `false` | 对高置信度的完整直接引文也执行二次复核 |
| `maxProposals` | `6` | 每次提炼最多处理 1–6 条候选记忆 |
| `learnTimeoutMs` | `60000` | 单个后台任务限时，1000–240000 毫秒 |
| `catchUpMs` | `1500` | 提问时最多等待已有队列多久，0–10000 毫秒；明确等待可用 `/memory wait` |
| `retryTransient` | `true` | 后台模型临时错误最多重试一次 |
| `maxPending` | `32` | 单个工作区后台队列容量，1–32 |
| `recoveryHours` | `24` | 恢复已登记的中断任务，1–24 小时 |
| `autoReview` | `true` | 自动整理开关；关闭后仍可在自动学习开启时执行 `/memory review` |
| `reviewInterval` | `12` | 自动整理间隔，1–500 轮 |
| `reviewHours` | `24` | 在超过 1–720 小时后的下一次成功处理时整理 |
| `undoLimit` | `40` | 撤销记录保留 1–40 条；降低后在下次处理时丢弃较早记录 |
| `recallGlobal` | `true` | 自动召回时允许全局笔记参与检索和排序 |
| `fallbackRecall` | `true` | 允许补充偏好、近期决定和旧笔记；置顶不受影响 |
| `maxRecall` | `5` | 单次召回条数上限，1–12 |
| `recallChars` | `1600` | 含提示和元数据的 UTF-16 长度上限，800–8000 |
| `modelCandidates` | `60` | 单次重排或提炼的笔记候选上限，1–64 |
| `recallTimeoutMs` | `4500` | 向量与语义重排总等待上限，100–15000 毫秒 |
| `embeddingUrl` | 空 | 可选 OpenAI 格式本机服务完整地址，如 `http://127.0.0.1:11434/v1/embeddings` |
| `embeddingModel` | `bge-m3` | 已在本机服务部署的向量模型名，不自动下载模型 |
| `embeddingTimeoutMs` | `3000` | 向量阶段超时，100–15000 毫秒，受检索总超时限制 |
| `embeddingCandidates` | `400` | 比较 1–500 条候选笔记 |
| `embeddingBatch` | `24` | 每批 1–48 段文本；超过请求体限制会再拆批 |
| `embeddingCache` | `512` | 内存向量缓存 0–1024 条，0 禁用 |
| `embeddingSimilarity` | `50` | 最低余弦相似度，0–100% |
| `embeddingHits` | `8` | 向量结果上限，1–32 条 |
| `historySessions` | `12` | 历史检索 1–50 个符合条件的其他会话 |
| `historyEvents` | `256` | 每个会话读取末尾 16–1024 个事件 |
| `historyHits` | `6` | 最多返回 1–20 条历史片段 |
| `historyChars` | `180` | 每个片段 164–480 个 UTF-16 单元 |
| `historyTimeoutMs` | `4000` | 检索限时 100–15000 毫秒 |

HTTP(S) 向量服务仅接受 `localhost`、`127.0.0.1` 或 `[::1]` 的回环地址，不接受凭据、参数、片段或重定向。显式配置后会收到筛选过的查询和候选笔记，请只使用可信的本机服务。仅缓存笔记向量，不持久化查询。未部署时保留空值即可，语义重排不依赖它。

### 可选的本机进程（Windows、macOS、Linux、Android 及兼容的 POSIX 主机）

主机所有者须单独部署和核验启动器及模型。目录固定为 `~/.local/share/dsh-local-ai/embed/`（Windows 为 `%USERPROFILE%\.local\share\dsh-local-ai\embed\`）。仅接受 `local://embeddinggemma-2` 与模型名 `embeddinggemma-2`，不开放端口、不接受网页指定的命令或文件名、不下载模型。

- `acceleration.json` 必须包含 `enabled: true`、与当前 DSH 数据目录绝对路径完全一致的 `dshHome`、启动器原始字节的 64 位小写十六进制 `sha256`。跨平台启动器另须指定 `"launcher": "launch.mjs"`，不接受自定义路径。可选 `idleMs` 范围为 1000–900000。
- `launch.mjs` 为自包含 Node.js ES 模块（至多 64 KiB），通过一次性私有通道加载已校验的字节，不会再按文件名执行；请使用 `node:` 内置模块，不能依赖相对导入或继承环境。工作目录为 `embed`，`process.argv[2]` 为 `vulkan` 或 `cpu`。启动器负责核验模型及其运行时。标准输入按行接收 `{model,input}`，标准输出每行返回 `{backend,data:[{index,embedding}]}`，每个向量 768 维。Linux 不指定 `launcher` 时仍使用原来的可执行文件 `launch`，通过已校验的文件描述符启动。
- 请使用普通用户和真实本地目录，不能使用链接。POSIX 主机需要实际和有效 UID 一致、非 root、支持 `O_NOFOLLOW` 和 `O_NONBLOCK`，目录归本用户所有，父目录不能由其他人写入。`embed` 和 Linux 的 `launch` 权限为 0700，授权文件和模块为 0600；macOS 不允许额外的 ACL 授权。Android 请使用应用私有目录而非共享存储。
- Windows 要求本地固定盘和非提权进程，用系统 Windows PowerShell 只读校验权限：`embed`、授权文件和模块须本人所有，仅本人、SYSTEM 和管理员组可访问；上级目录不得允许其他主体写入。无法核验时不启动。未部署这些文件也可使用关键词检索或显式配置的本机回环服务。

以上表格为未部署时的通用默认值。授权的设备在加载插件时使用以下默认值：关闭额外的会话模型重排，向量阶段最多 4200 ms，先筛 48 条笔记，每批 8 段，最低余弦相似度 70%，至多保留 3 条近邻。显式设置优先。按问题、代码与笔记分别添加检索前缀，再与关键词结果合并；仅查已保存笔记，不扫描仓库或会话日志。Vulkan 失败时尝试同一模型的 CPU 版本，内存不足或超时则保留关键词结果。空闲默认 5 分钟释放模型。自动学习和主对话仍使用原会话模型。

使用 `/memory status` 查看“按需启动 / Vulkan GPU / CPU 回退”。在「设置 → 跨会话记忆 → 本机向量检索」清空地址并保存可停止使用；如需原先的重排，可单独打开「语义重排」。主机上保留匹配的授权文件时，即使 `enabled` 改为 `false` 或启动器校验失败，仍默认关闭额外重排。删除授权文件并重载插件后，未覆盖的参数恢复为上表默认值。

### 排查

- 更新后用 `/memory status` 查看是否出现「后台学习」和「语义重排」。如果只显示旧版模式说明，说明当前实例还没加载新版。若插件管理器提示 `HMR transactions cannot be nested`，不要反复切换；先等当前更新结束，再检查状态。如果仍是旧版，可在其他会话工作结束后重启 DSH 主机。仅刷新网页不会重启 Host 插件。
- `/memory recent` 为空不一定代表学习失败。先执行 `/memory wait`，再看 `/memory status` 的最近任务和异常。`变更 0 条` 表示没有通过筛选的新内容；主助手直接写入的条目用 `/memory list` 查看。出现「待恢复」时，请选回原提供商和模型后再执行 `/memory wait`。

使用 Node.js 24 执行 `npm test`。只检查消息来源、成员资格和跨会话权限，可用 `node --test test/plugin.test.js test/history.test.js test/learning.test.js`，不需要 DSH 主机。有 `DSH_INSTALL_DIR` 和 `DSH_NODE_EXECUTABLE` 时，完整测试额外加载当前安装的 Cordis、AgentLoop、原生工具、JSONL、存储域等组件进行隔离集成测试；模型由进程内适配器模拟，不读取真实会话或使用真实模型额度。

## Quick start

Open **Settings → Cross-session memory**. Save workspace mode and past-chat consent separately from the 38 profile preferences. To revert a workspace to its inherited mode, choose **Use default** or run `/memory inherit`. Search profile preferences by label or key. Reset previews inherited values; save to apply. It never deletes notes or changes a workspace's history permission.

In a workspace chat, state a durable convention. After the reply, use `/memory wait` then `/memory list`. Start a new chat in that workspace to check recall. `/memory recent` lists background changes, `/memory show ID` shows provenance, and `/memory undo ID` reverts an eligible change. Use `/memory add TEXT` for a guaranteed local save. `/memory global TEXT` shares a preference across the profile.

By default, the current provider/model receives extra requests for learning, verification, consolidation and ranking. `/memory manual` stops auxiliary inference but allows assistant tool writes; `/memory readonly` prevents assistant writes while allowing ranking. `/memory off` disables assistant access without deleting stored notes. History search requires `/memory history on`. Notes and undo data are plaintext; deleting a note does not erase prior conversations. Command feedback is in Chinese.
