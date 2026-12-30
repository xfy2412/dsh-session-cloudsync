<!-- 本文件由 scripts/dsh-format-history.mjs report 自动生成；请改规则/脚本后重新生成，勿手工编辑。 -->
# DSH 破坏性会话变更新增表

检查范围：`dsh-v0.2.1-rc.1` → `dsh-v0.4.1-alpha.1`（共 28 个标签，按 SemVer 排序）。

说明：兼容代按**实际会话内容**判定，不按 DSH 版本号或插件版本号授予；下表的 DSH 标签只说明该标记最早在哪个发布中出现。没有命中标记的会话仍是最低兼容代；扫描器遇到未知且非 `ignorable` 的必需事件必须 fail-closed。

## 需要提升兼容代的会话变更

| 兼容代 | 最早出现标签 | 变更类型 | 会话扫描标记 | 对旧读取器的影响 | 证据 |
|---:|---|---|---|---|---|
| 2 | `dsh-v0.2.2-rc.2` | 必读事件新增 | event.type === 'team/mode' | 旧读取器拒绝未知的必需事件，整份日志无法读取。 | `2026-10-19-session-team-mode.zh.md` |
| 2 | `dsh-v0.2.2-rc.2` | 载荷版本新增 | subagent/catalog 事件记录的 catalog payload version >= 3（具名子代理） | 较早 V4 读取器拒绝未知载荷版本；父会话目录投影/恢复明确失败。 | `2026-11-02-subagent-catalog-names.zh.md` |
| 2 | `dsh-v0.2.2-rc.2` | 旧投影 schema 扩展 | team/task 事件记录带 ownerName | 旧 Team 投影使用严格 schema，拒绝该记录并报告投影失败（不是整份日志格式拒绝）。 | `2026-11-02-team-task-owner-names.zh.md` |
| 3 | `dsh-v0.2.3-alpha.1` | 必读事件新增 | event.type === 'action-cards/decision' | 旧读取器拒绝未知的必需事件，整份日志无法读取。 | `2026-11-17-action-card-decision-event.zh.md` |
| 3 | `dsh-v0.2.3-alpha.1` | 必读事件新增 | event.type === 'workspace-root/change' | 旧读取器拒绝未知的必需事件；旧 working-directory/change 的目录语义也在该版本改变（新读取器改为忽略它）。 | `2026-11-13-workspace-root-change.zh.md` |
| 4 | `dsh-v0.2.3-alpha.3` | SessionHeader 值新增 | header.origin === 'side' | 旧 V4 JSONL/SQLite 读取器在 header 校验时拒绝 side，无法读取该会话。 | `2026-11-20-side-session-origin.zh.md` |
| 5 | `dsh-v0.3.0-alpha.1` | SessionHeader 值新增 | header.origin === 'rewind' | 早期 V4 格式校验只接受 subagent/side，拒绝 rewind。 | `2026-12-03-session-origin-rewind.zh.md` |
| 5 | `dsh-v0.3.0-alpha.1` | 事件字段语义新增 | workspace-root/change 事件记录带 host | 旧读取器忽略 host，将执行主机选择误读为在本机移动到未变化的目录。 | `2026-12-07-workspace-root-change-host.zh.md` |

### 备注

- `subagent/named` 只在未发布的中间提交中出现，发布标签的 `KNOWN_SESSION_EVENT_TYPES` 中没有它，因此不计入。
- `working-directory/change` 的语义变化属于读取器行为变化，旧日志仍可被新旧 DSH 打开；它不是需要新增标记的事件，新的目录移动由 `workspace-root/change` 表达。
- `workspace-root/change.environment`（0.2.3-alpha.4）及 0.2.3-alpha.4–0.4.1-alpha.1 间其余新增可选字段/未知来源种类经文档说明旧读取器可忽略或安全保留，不单独提升兼容代；逐项兼容性摘录见下表。
- DSH `formatVersion` 在 0.2.1-rc.1–0.4.1-alpha.1 一直为 4；格式版本升级由独立的日志表示代流程处理，不通过本表兼容代表达。

## 已知事件类型新增（自动检出）

| 最早出现标签 | 新增事件类型 |
|---|---|
| `dsh-v0.2.2-rc.2` | `team/mode` |
| `dsh-v0.2.3-alpha.1` | `action-cards/decision`, `workspace-root/change` |
| `dsh-v0.4.0-alpha.1` | `environment/change` |

> 注意：已知事件词汇表只覆盖顶层事件 type；事件载荷版本、字段语义、SessionHeader 值变化不会出现在此表，必须结合下方持久化变更文档与 `persistence-schema.json` 根差异核对。

## 其他持久化变更文档（未列入上表的自动摘录）

| 最早出现标签 | 文档 | 兼容性摘要（自动截取） |
|---|---|---|
| `dsh-v0.2.1-rc.2` | `2026-10-13-deepseek-search-thinking.zh.md` | 已有记录仍然有效：缺失表示请求省略了该字段，由 DeepSeek 使用默认值。该事件仅用于日志；没有读取方为行为回放或解释请求体，提供方在每个新请求中写入该成员。 |
| `dsh-v0.2.2-alpha.2` | `2026-10-13-liveshare-share-viewer-principal.zh.md` | 只有 LiveShare 分享读者的 Peer 提交提示词时才写入 share-viewer 变体；所有者的提示词仍不写 principal，因此其来源与所有已有会话日志都不变。该值含分享 ID 和 Relay 断言的 provider、tenant、subject ID；Relay 断言了显示名时还包含可选的 displayName，仅供展示。凭据与头像永不持久化，授权仍只使用身份三元组；不认识该可选字段的读取方继续显示持久化的 su… |
| `dsh-v0.2.2-alpha.2` | `2026-10-22-action-card-status.zh.md` | 已有消息和记录不变。没有操作卡片插件的读取方保留新的 action-cards 来源类型及其 JSON 元数据，并把记录的文本当作普通上下文。只有写入方使用 through 序号确认已送达的决定；它不授予任何权限，也不改变回放的解释。 |
| `dsh-v0.2.2-alpha.2` | `2026-10-25-skill-catalog-incomplete.zh.md` | 已有目录不含此标记，仍按完整目录读取。新读取方同时比较条目与完整性。旧读取方接受未变的来源判别值与条目字段，保留消息正文中已渲染的发现警告，并忽略可选标记。不改变事件判别值、必填字段或 Session 格式版本。 |
| `dsh-v0.2.2-rc.2` | `2026-10-27-retry-control-input.zh.md` | retry 来源是现有空 UserMessage 表示中的生产方元数据。AgentLoop、模型历史派生与 SDK 提示词行为保持不变。旧读取方保留可扩展来源元数据，并按普通用户消息准入消费；旧界面可能显示空上下文行。更新后的读取方保留历史普通消息，Chat 仅隐藏空重试消息。现有事件判别标签与当前 Session 版本不变，不新增必读事件。 |
| `dsh-v0.2.2-rc.2` | `2026-10-27-subagent-settlement-attribution.zh.md` | 新读取方接受缺少 stopReason 的历史通知，不得从英文摘要推断该字段。写入方始终记录已捕获执行的确切 stopReason。旧读取方保留额外的 source 元数据，继续使用已有 kind、notice form、summary、senderSessionId 和未改变的内容；原生 V4 source 准入校验生产方 kind，不拒绝额外归属字段。新元数据只影响展示，不影响回放、权限或恢复。无需迁移或提升 Session 版本。 |
| `dsh-v0.2.3-alpha.1` | `2026-10-21-system-section-admissions.zh.md` | 已有未归属消息仍可读取。不解释来源归属的读取方仍可保留段元数据对应的模型可见文本。延迟重建使用开放步骤内已有的 system/message 事件和已有的单节点替换操作。不需要额外事件、消息投影或关系校验例外；已发布的 V4 读取方可以接受这些写入。Session 格式版本仍为 V4。系统准入投影状态版本递增，以从日志恢复待执行的压缩重建及当前头节点。 退役记录按名称移除来源，不读取 order；包含 order 的旧退役记录仍可读取。 |
| `dsh-v0.2.3-alpha.1` | `2026-11-05-timeline-priority-notice.zh.md` | 已有消息保留原有来源和含义。时间线通知包含普通文本和来源标签。未加载时间线的读取方可保留未知来源并读取文本，无需应用任务更新。时间线将任务树、报告和讨论保存为会话日志中可忽略的 `plugin:timeline/*` 记录。未加载时间线的读取方会跳过这些记录。 |
| `dsh-v0.2.3-alpha.1` | `2026-11-09-sdk-prompt-time-zone.zh.md` | kind 仍为 'user'，字段可选，因此所有既有 Session 日志都不变；没有可用时区的 SDK prompt 仍写入与之前相同的 { kind: 'user' } 来源。写入方在提交前规范化时区，请求准备阶段仍拒绝非规范值。当前读取方读取旧日志时，SDK prompt 上没有 clientTimeZone，与之前一样报告时区不可用。早于本更改的读取方忽略不带 rpcId 的 clientTimeZone，同样报告时区不可用；已… |
| `dsh-v0.2.3-alpha.1` | `2026-11-18-cua-activity-context.zh.md` | cua-activity 增加来源判别值，不修改已有消息载荷。已发布的 V4 读取器保留未知来源的元数据和消息正文，当前读取器继续接受已有来源。活动提示属于 user 角色的参考上下文，不增加控制事件，因此 Session 格式版本保持不变。 |
| `dsh-v0.2.3-alpha.1` | `2026-11-19-cua-input-notices.zh.md` | 保持 Session 格式 V4。新读取器保留此前所有来源种类和事件字段。已发布的 V4 读取器允许用户或开发者消息使用非空的未知来源种类，保留其元数据和文本，并已支持 notice 摘要。收件箱排队消息和已记录的标题请求消息使用相同的来源对象。这两个种类描述输入状态；恢复或派生 Session 不会重放原生输入，也不会重新建立持有状态。事件判别字段、文件头、消息角色和既有来源含义均不改变。 |
| `dsh-v0.2.3-alpha.3` | `2026-10-19-plugin-reference-source.zh.md` | 已有记录仍然有效。消息 source 是开放映射；不认识 plugin-reference 的读取方按角色和内容处理该消息，不需要读取其元数据。写入方只在引用插件的用户消息后追加一条上下文消息，不改变任何已有记录的含义。 |
| `dsh-v0.2.3-alpha.3` | `2026-10-28-im-message-source.zh.md` | 该来源只携带 `kind` 与 `relay` 上下文形式。新读取方按非空、由生产方拥有的 `kind` 接纳持久化消息来源，会话重放无需加载 IM 生产方即可派生消息。旧读取方保留未知生产方来源类型及其 JSON 元数据。任何读取方都不得从该来源推断权限：访问决策仍由运行中的 IM 服务负责，不含 IM 输入的日志不受影响。 |
| `dsh-v0.2.3-alpha.3` | `2026-11-24-todo-reminder-source.zh.md` | 本变更仍保持 Session 格式 V4。当前读取器保留所有既有来源类型和事件字段。已发布的 V4 读取器接受用户消息和开发者消息中的非空未知生产者类型，保留其 snapshot 元数据与文本内容，并正常推导模型历史。相同的来源对象也可能出现在队列收件箱或标题请求消息中，不会改变事件判别字段、头部或既有来源语义。 |
| `dsh-v0.2.3-alpha.4` | `2026-11-24-session-auto-resume-source.zh.md` | 已有记录仍然有效，现有变体均未改变。MessageSource 可通过声明合并扩展，所有读取方都会对未知类型走默认分支：模型请求重建把该消息作为用户输入保留，Web 对话界面把它显示为标题为“收到执行请求”的通用回合触发行。因此旧读取方可以安全解读新日志，新读取方读取旧日志的方式不变。 |
| `dsh-v0.2.3-alpha.4` | `2026-11-27-workspace-root-change-environment.zh.md` | 已有记录不含 `environment`，含义不变：不含该字段的事件选择本地环境。每个事件中的 `cwd` 仍是 Session 的本地工作目录，因此只认识 `cwd` 的读取方（工作目录 projection、workspace-changes、sandbox-policy-git 以及变更请求面板）仍然读到本地路径。较旧的读取方忽略这个额外属性；唯一写入 `environment` 的实验插件 dsh-tool-environmen… |
| `dsh-v0.3.0-alpha.1` | `2026-11-25-latest-reminder-source.zh.md` | latest-reminder 来源新增一个判别变体，不改变已有消息载荷。已发布的 V4 读取方保留未知生产方的来源元数据和消息内容；当前读取方继续接受已有来源。这一行是建议性的 user 角色上下文，使用 time-context 已在使用的快照形式，不是新的控制事件，因此 Session 格式版本保持不变。 |
| `dsh-v0.4.0-alpha.1` | `2026-12-10-environment-change-event.zh.md` | 这是新事件，已存储的记录都不变：`workspace-root/change` 的字段及其含义保持原样。日志里没有 `environment/change` 的会话不跟随任何已保存环境，也没有其余目录，更早的日志都按这个含义读取。这个事件读取时是必需的，没有标记为可忽略。不认识这个类型的读取方会拒绝整个日志，而不是丢掉这条记录：按 0.2.3-alpha.4 版本的源码（本记录没有实际运行它），`validateStoredEvents… |
| `dsh-v0.4.0-alpha.1` | `2026-12-13-compaction-summary-request-omissions.zh.md` | 已有记录仍然有效：只要摘要请求原样带上了整个被替换范围，这两个属性就不出现，本次变更之前写入的记录都是这种情况。没有读取方用它们派生消息、价格或 surface；`shadowedRange`、`shadowedSeqs` 与紧随其后的替换含义不变，因此忽略新属性的旧读取方回放出相同的 surface。需要重建这次摘要请求的读取方用它们还原实际发出的请求；属性缺失表示请求完整带上了 `shadowedSeqs` 中的每个节点。 |
| `dsh-v0.4.0-alpha.1` | `2026-12-21-response-identifiers.zh.md` | 已有记录仍然有效。缺少某个标识表示日志没有记录它：响应没有携带，或写入该记录的版本不为这类响应记录标识。两个标识可以只出现一个。没有读者依据这些字段改变行为：请求组装、回放、恢复、重试决策和投影都不读取它们。旧版本读者把它们当作不透明数据保留：`expandAssistantStream` 只检查原始 `chunk` 记录的键，不检查其中流块的键；`BlockAssembler` 只从 finish 流块读取 `reason` 和 `r… |
| `dsh-v0.4.0-alpha.1` | `2026-12-23-max-tokens-lowered-cap.zh.md` | 已有记录仍然有效。缺少该值表示适配器收到的是请求自身的上限，或者写入该记录的版本不报告调低后的上限。没有任何读取方从日志里的这个字段推导行为：请求组装、回放、恢复和投影都不读取它，`dsh-compaction-basic` 只从刚结束的那次尝试的实时 `agent/request-finish` 负载里读取它。旧读取方把它当作不透明数据保留：`expandAssistantStream` 原样返回原始 `chunk` 记录里的流块，a… |
| `dsh-v0.4.0-alpha.2` | `2026-12-16-browser-screenshot-css-viewport.zh.md` | 旧版读取方可以忽略可选字段 `coordinateSpace`，照常显示图片。新版读取方遇到缺少该字段的引用时会省略换算提示。图片标识和存储的字节保持不变。 |

> 摘录仅用于复核；上表未列入的文档不代表已自动判定为兼容，需阅读原文档。

## 复核方式

```powershell
node scripts/dsh-format-history.mjs scan --dsh-repo dsh-upstream --from dsh-v0.2.1-rc.1 --to dsh-v0.4.1-alpha.1 --docs --compat
node scripts/dsh-format-history.mjs find-event team/mode action-cards/decision workspace-root/change environment/change --dsh-repo dsh-upstream --from dsh-v0.2.1-rc.1 --to dsh-v0.4.1-alpha.1
```
