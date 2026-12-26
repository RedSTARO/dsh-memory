# 跨会话记忆 · DSH Memory

在工作区会话里说「记住，这个项目用 pnpm，提交前跑 pnpm test」。看到助手成功调用 `memory` 后，在同一工作区另开会话问「本地怎么跑测试？」。召回时可以展开对话里的 `dsh-memory` 上下文行查看依据。

默认由当前助手在对话中选择保存长期偏好、用户纠正和已确认的项目决定。**想确保保存，用 `/memory add`**。插件不会另外请求模型，不会把历史聊天、文件或工具日志批量导入记忆。需要翻查较早的约定时，也可以让助手搜索记忆。

## 在输入框管理

命令直接在 DSH 主机执行，不需要模型调用。`ID` 从 `/memory list` 复制，不含括号。

| 命令 | 作用 |
| --- | --- |
| `/memory help` | 查看用法 |
| `/memory list`、`/memory list 2` | 查看当前项目和全局记忆，每页 8 条，标出置顶、最后编辑者和 ID |
| `/memory search 测试` | 按关键词检索。翻页示例：`/memory search --page 2 测试` |
| `/memory add 本项目用 pnpm` | 只在当前工作区保存 |
| `/memory global 默认用中文回复` | 在当前配置档的所有启用记忆的工作区共享。不要放项目内部信息 |
| `/memory edit ID 本项目改用 bun` | 原地纠正，不改变共享范围 |
| `/memory pin ID`、`/memory unpin ID` | 置顶、取消置顶。置顶优先召回，仍受上下文预算限制 |
| `/memory forget ID` | 删除一条。删除全局项影响所有项目 |
| `/memory clear project`、`/memory clear global` | 先预览范围和数量。使用返回的确认命令在本会话 5 分钟内清空；条目有变需重新预览 |
| `/memory status` | 查看当前工作区模式和自动召回是否可用，不显示记忆原文 |
| `/memory readonly` | 允许助手自动召回、查询；只有用户可用命令增删改 |
| `/memory off`、`/memory auto` | 关闭或恢复本工作区内助手的记忆功能，包括全局项。模式随工作区保存，关闭后仍可用命令管理 |

## 保存和召回规则

- 同一工作区的独立会话共享项目记忆。工作区按 DSH 的登记 ID 区分，不按名称、仓库地址或临时工作目录推断。移除后重建工作区会分配新 ID；需要删除旧项目记忆时请先清空再移除工作区。
- 模型可在所有者直接发起的对话中调用 `memory` 的 `list`、`search`、`save`、`update`、`forget`。默认只保存到项目。要让助手更改全局项，请明确说「全局记住…」「在所有项目…」或直接使用命令。助手新增或更改全局项、修改手动笔记、删除任意条目，均需要用户逐次确认。未得到确认不会执行。模式和批量清空只开放给用户命令。
- 每次直接提问时，插件在本地按置顶、关键词相关性、中英文词项和更新时间选取少量笔记。无关键词命中时也会考虑通用偏好和最多两条近期项目笔记。相同的连续召回不重复加入上下文。召回是参考信息，当前要求和已验证事实优先。不是向量搜索，不保证同义词命中。
- 每条最多 480 个 UTF-16 单元。相同范围内去除大小写、全半角及空白差异后去重；相似但不同的内容由助手或用户决定是否合并。达到容量不会悄悄淘汰旧条目。助手更新和删除时必须带回 ID 和当前版本号，避免覆盖并发修改。
- 需要 DSH 已登记工作区内未归档的顶层会话。不会为子 Agent、侧边会话、访客提问、其他 Agent 转发或单独的定时任务自动加载记忆。主助手收到本轮子 Agent 回报后仍能查询，但写入需要确认。继承或分享原对话仍可能带出对话里已有的内容。自动召回还要求当前预设直接提供 `memory` 工具。

## 隐私和存储

默认 JSON 后端把 `web` 配置档的记忆保存在 `$DSH_HOME/storages/dsh_memory_web.json`，首次写入才创建。使用 DSH 的 `storageDomain`，不同配置档分别保存，不往代码仓库写入。请勿同时用多个进程写同一配置档或在运行中直接修改文件。

**不是密码库。** 本地数据未加密。插件会拒绝部分常见的密码、令牌和私钥格式，但不能识别所有敏感数据。召回内容和工具调用会进入模型上下文与 DSH 会话历史。命令不以聊天消息发送，结果（包括列出的笔记）仍会写入 DSH 会话日志，受其日志、共享和同步设置影响。依赖宿主限制 `commands/execute` 仅供所有者使用，不要向访客开放该权限。

删除、停用、卸载都不会改写历史对话或备份，也不能撤回已准备的请求；需要干净上下文请关闭记忆后新建会话。卸载前如需删数据，请先逐项目清空并清空一次全局项。若存储状态无法确认，插件会暂停读写，请先排查磁盘或权限问题，重启 DSH 后核对列表。

## 安装与验证

面向 DSH `0.3.0-rc.2` 的 Web / Desktop 工作区配置档。仓库根目录执行 `npm ci --ignore-scripts`，然后在「插件 → 添加插件」选择该目录。目录以链接方式安装，请保留源码和依赖。插件只用 Host 接口，不需要修改系统提示文件或预设。

可选配置项（插件行 `dsh-memory`）：`defaultMode` 默认 `auto`，可改为 `readonly` 或 `off`，仅在工作区未单独选择模式时生效。`maxEntries` 默认 200（每个项目及全局分别计数，1–500）；`maxRecall` 默认 5（1–12）；`recallChars` 默认 1600（含提示和元数据，800–8000）。

运行 `npm test`。在 DSH 提供 `DSH_INSTALL_DIR` 的环境中，还可以用当前安装的宿主模块运行隔离集成测试；使用本地测试模型，不发送真实请求。

## Quick start

In a workspace chat, use `/memory add Use pnpm for this project` or ask the assistant to remember a convention. Use `/memory global Prefer concise replies` for a preference shared across the profile. Review with `/memory list`, edit with `/memory edit ID new text`, and delete with `/memory forget ID`. `/memory readonly` permits recall but prevents assistant writes; `/memory off` disables both for this workspace. Command feedback is in Chinese. Notes are plaintext and can appear in conversation history. Deleting a note does not erase previous conversations.
