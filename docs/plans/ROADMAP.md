# 当前状态与路线图

> 当前真值：2026-12-30。本文只区分已发布、未实现计划和暂缓/非目标。
> 不再把历史工作分解编号当作当前能力、版本或验收口径。

## 1. 当前版本

- 已发布插件：`0.1.9`
- 已发布服务端：`0.1.6`
- 当前开发目标：服务端 `0.1.7`；后续为插件 `0.1.10`、`0.2.0`。
- 发布边界：
  - 插件 `0.1.9` 已发布，包含全部插件侧工作，已在 server `0.1.6` 上完成验证；
  - 服务端 `0.1.7` 只提供兼容增量 API；
  - 插件 `0.1.10` 只消费必须依赖 server `0.1.7` API 的能力；
  - `0.2.0` 做盒子/keybox/独立附件索引等破坏性机制切换，并与 DSH 0.4 接入一起实现兼容代门控。

## 2. 已实现能力

| 领域 | 当前已具备 |
|---|---|
| 同步核心 | 事件批次传输、端到端加密、推送/拉取、单会话推送、手动与自动同步、幂等 append、批量 blob 与 zstd、断网降级 |
| 同步安全 | 开放尾与 `safeThroughSeq`、apply journal 与启动补完、历史分叉检测、`accept-remote`/`local-only` 用户决定、跨设备 raw 共享前缀校验 |
| 客户端防护 | 同步气泡、底部会话状态条、详情卡片、composer 与列表打开保护、侧栏行标记、同步设置与配置导入导出 |
| Vault 与设备协作 | 设备台账与令牌、工作区 profile/绑定/上传白名单、设备级插件版本快照与版本矩阵、对端设备列表、安装/升级逐项确认（降级/移除仍为手工命令） |
| 本机环境 | `get_env`（含后备名）、`authored` 工具链、工具链增删覆盖模型、设备切换提示、本机工具链与路径不上传台账 |
| Agent 笔记 | 右侧栏笔记 tab、session/workspace/global × device/vault 四种 scope/storage、笔记注入、`note_write` / `note_search` / `note_read`；保留策略暂缓 |
| 附件 | 端到端加密附件同步、批次索引、拉取前补齐、「检查附件」修复、历史 `no-index` 附件补传与附件面板 |
| 服务端 | 自部署服务端、设备 token、blob/manifest/租约、墓碑、会话快照、批量 blob、zstd、配额、管理员初始化与管理台；设备 API v2-only（`PROTOCOL_VERSION=3`） |

### 已随插件 0.1.9 发布

**同步请求与增量校验**

- 读接口接入：`/summary` + `/batches` 分页、批量读取 header blob、元数据缓存、规划补读并发上限 4；
- receipt v2 持久化与按需尾部批次读取；稳定远端跳过前缀校验，无 `/chain` 时回退完整 manifest；
- `remoteAttachmentCount` 热态快速路径；
- 每轮 runId 与 endpoint 模板的请求数/阶段观测计数；
- 清理已移除 `/v2/changes` 的旧 `pullOnce` / `readCursor` 游标与 cursor-only 类型；
- 修复幽灵上传与幻影下载：规划后远端推进不再用旧回执水位误判方向。

**会话状态、并发与恢复**

- 三层会话状态：`plan.*` / `exec.*` / `resolution.*`，客户端切换与状态 `schemaVersion` 升版；
- 接通写句柄 hold / release：规划判定需要拉取后立即尝试 `open('write')` 预占，失败显式返回并保持远端领先与 composer 禁用；
- pull 任务优先于 push，pull 任务完成立即按会话释放写句柄并恢复 composer；
- 清理旧状态双轨、旧错误条和过期错误文案；整轮错误摘要仅在无对应会话行错误时显示；
- 修复拉取预热前未释放写句柄、投影补热被计入同步任务、自动上传误告警。

**客户端与热重载**

- `client/index.js` 拆为 15 个包内分块（均 `<1500` 行），保留旧 DSH 分块加载兼容；
- 重做逐会话同步气泡视图：会话行只显示阶段与进度，错误处理与操作集中到详情卡片，按错误 kind 给出说明；
- 恢复客户端分块热重载；气泡设置按钮直接跳转插件设置；
- 底栏状态修正：区分实际未配置、网络/认证/服务端错误、读取中、未纳入上传和仅本地；上传开关即时反馈、与推送互斥；上传范围切换后立即使规划缓存与旧会话状态响应失效。

**运行时兼容闸门（0.1.9 骨架）**

- `package.json` 增加私有运行时支持范围 `dshRuntimeSupport`；`engines.dsh` 仍是加载硬边界；
- Host 极简入口先判定 DSH 版本，不兼容时只注册 `/api/session-cloudsync/compatibility`，不加载完整实现；
- 客户端入口只预登记闸门分块，通过兼容性检查后才加载业务分块；版本未知/读取失败/接口失败均失败关闭；
- 闸门弹窗每次页面加载/刷新出现，关闭只隐藏本次弹窗；0.2.0 再将软下限切到 `0.4.0-alpha.1`。

**工具链、笔记与设备**

- 默认探测更多工具链命令；配置改为 added/removed 覆盖，旧 `toolchainCommands` 仅作兼容输入；
- `note_read` 不重复返回最新笔记正文；压缩上下文后不立即注入笔记摘要；
- 缓存设备身份并即时注入设备切换提示；环境变量覆盖时设置页显示生效的服务端连接信息。

**开发与测试**

- 双实例开发控制台支持会话场景夹具、分阶段准备和 DSH 版本管理；
- 新增/更新读接口、receipt、状态分层、客户端分块、气泡/详情、底栏和 HMR 等测试。

## 3. 未实现 / 计划

### 服务端 0.1.7（代码已实现，待发布）

- 通用 `flags(key, value, updated_at)` 表，供 0.2.0 迁移阶段标记；不做旧子代理树字段自动回填；
- `POST /v2/sessions/manifests` 批量 manifest（逐项摘要与批次引用页、逐项状态、总量上限、`batch-manifests` capability）；
- 保持旧插件兼容，不改现有接口默认形状和 `/v2` 协议版本。

### 插件 0.1.10（计划中，只消费 server 0.1.7 API）

- 接入批量 manifest（多会话导入/首次同步）；
- 所有新接口做 capability 门控，旧服务端回退现有路径。

### 0.2.0（计划中，破坏性机制切换）

- 账号盒子成为工作区名称、会话标题、父子/子代理关系和本机映射的索引；
- 工作区名称不再写入 Vault `workspace/profile`，服务端会话语义不再使用 `workspaceKey`；
- keybox、恢复码、旧主密钥复用或新主密钥重加密，以及一次性迁移脚本；
- 独立附件索引表、旧帧绑定索引转换和旧索引清理；
- 自部署服务端管理台在浏览器内解锁账号盒子；
- 支持 DSH 0.4：运行时支持从首个包含 `environment/change` 的 `0.4.0-alpha.1` 起，旧 DSH 保留最小可加载闸门和兼容性弹窗；盒子保留轻量远端工作区节点；服务端 0.2.0 因盒子/索引取代旧会话清单字段而启用 `/v3`，并停止支持无法使用 `/v3` 的旧插件，不维护逐会话最低版本。详见 [DSH 0.4 支持计划](0.2.0/DSH-0.4-SUPPORT.md)。
- 会话发现采用 `/v3/me` 明文层（服务端权威状态）+ 盒子密文层（会话树及水位），不再引入独立的 session changes 日志、游标或 ack；独立附件索引的发现方式与附件索引表一起后续设计。

### 暂缓或非目标

- 完整全局请求节奏控制：按实测决定，不作为 0.1.9 发布门槛（当前仅有规划补读局部并发 4）；
- 完全冷启动（无 receipt、元数据与附件计数缓存）的请求量：取决于选中会话和附件数，不按热稳态个位数要求；
- Agent 笔记压缩/保留策略；
- 附件内容损坏修复与分片；
- 服务端解密预览（需允许服务器解密，当前未实现）；
- 停止旧客户端或升级旧插件：0.1.x 不做；0.2.0 按已定的 `/v3` 硬边界执行；
- 公共多租户公益服：不在当前仓库范围，独立部署只共享插件对接协议；同一协议内需要并存多个插件/DSH 世代的服务端（公益服是可能场景）的能力上报与逐会话格式门控见 [跨版本会话兼容](../dsh/SESSION-FORMAT-COMPATIBILITY.md)。该能力与 DSH 0.4 接入绑定在 0.2.0 实现，不进入 0.1.x，也不改变 0.2.0 服务端只使用 `/v3` 的决定。
- 会话变更流 `/v2/changes`、设备游标/ack/保留清理、`/v2/sessions/:id/chain` 与 `/chain-digests`：0.1.x 不实现；0.2.0 改用 `/v3/me` 明文层 + 盒子水位，独立附件索引的发现方式随附件索引表设计。

## 4. 当前优先级

1. 实施服务端 `0.1.7` 的兼容增量 API；
2. 由插件 `0.1.10` 只接入必须依赖这些 API 的能力；
3. 按 [0.2.0 计划](0.2.0/README.md) 做盒子/keybox/附件索引切换，并接入 DSH 0.4 与兼容代门控；
4. 暂缓项按实测和需求单独排期。

## 5. 历史编号对照（查旧资料和代码注释用）

历史编号不再是当前版本、功能状态或验收口径，但仍出现在旧文档、测试目录、源码注释和部分迁移/设计记录中。下面按旧文档还原它们的原义，并标出当前对应能力。

### 5.1 M0–M5：插件早期里程碑

| 编号 | 原始含义 | 当前对应 / 遗留位置 |
|---|---|---|
| **M0** | 外部写入会话 + `attachSession` 的免重启可见性实验，含全链路刷新验证 | 同步引擎写入后仍走 `sessionPersistence`、`attachSession`、投影预热与客户端刷新；实验和独立控制台留在 `tests/m0/`，可用 `pnpm dev:console` 启动 M0 控制台；结论见 [tests/m0/README.md](../../tests/m0/README.md) |
| **M1** | 骨架 + `shared`：帧/封帧/加密、协议类型、真实会话夹具、官方校验器 | shared 帧工具与校验器仍在；同步链后来改为“事件批次”，帧工具保留给本地导出/兼容 |
| **M2** | 自部署服务端：设备 token、blob/manifest、租约、append、墓碑、会话快照、批量 blob、zstd、配额、管理台与首次初始化 | 现行服务端基础；设备 API 为 v2-only（`PROTOCOL_VERSION=3`）；旧 `/v2/changes` 已移除，0.1.x 不恢复，0.2.0 使用 `/v3/me` 明文层 + 盒子水位 |
| **M3** | 插件同步 MVP：枚举、推送/拉取、免重启 ingest、手动触发/状态、断网降级、开放尾与 `safeThroughSeq`、apply journal | 现行同步核心；持久化边界探针留在 `tests/m3/`，结论见 [tests/m3/README.md](../../tests/m3/README.md) |
| **M4** | 设置、可靠性与客户端防护：A–E 工作项（见 5.4） | 主要项已实现；历史清单与推理见 [M4-PLAN](../legacy/plans/M4-PLAN.md)；其中 A1–A5 是 Host/控制器可靠性，B1–B5 是配置/凭据/设置与首启，C1–C6 是客户端防护与气泡，D1–D5 是故障演练，E1–E3 是收口 |
| **M5** | 公共多租户公益服 | 不在当前仓库范围；独立 package/部署只共享插件对接协议 |

### 5.2 V0–V4 / V2.1：Vault 与设备协作阶段

| 编号 | 原始含义 | 当前对应 |
|---|---|---|
| **V0** | Vault 密钥域、记录信封、AES-GCM/AAD、记录链与篡改/重放测试 | `shared/vault.ts` 的 vaultKey/workspaceKey 派生、确定性封帧、recordHash 与链校验 |
| **V1** | Vault 服务端 append/cursor/stream、最小设备台账、`workspace/profile` | 现行 `/v2/vault/*` 路径与设备/工作区 profile |
| **V2** | 会话 manifest 增加 `workspaceKey`、本机一次性绑定、未映射阻断与映射 UI | 现行工作区映射、`workspaceKey` 与会话落点 |
| **V2.1** | 根会话级同步白名单（默认不选、新会话不自动加入、子代理继承）、`workspace/profile` label 读取、映射候选与二次确认、未映射持久化 | 现行会话选择、工作区绑定与映射界面 |
| **V3** | 设备级 `plugins` 快照、插件版本检测、跨设备版本矩阵、registry 最新版本/图标、安装/升级逐项确认 | 现行插件版本匹配；降级/移除仍给手工命令，不做会话 producer |
| **V4** | 本机工具链采集 + agent 笔记 + 压缩/保留策略 | 工具链（含当前 added/removed 覆盖模型）与 agent 笔记首版已发布；笔记压缩/保留策略暂缓 |

原始阶段表与验收见 [VAULT.md](../sync/VAULT.md) 第 11 节。

### 5.3 L1–L3：数据分层旧简称

| 旧简称 | 含义 | 现在的写法 |
|---|---|---|
| **L1** | 会话数据：会话事件、附件，以及设计中曾列出的工作区配置文件同步 | 现称“会话数据”；配置/项目文件同步仍未实现 |
| **L2** | 设备台账：`device/profile`、工作区 `workspace/profile`（不含本机工具链/路径） | 现称“设备台账” |
| **L3** | agent 笔记（append-only） | 现称“agent 笔记”；部分源码注释与笔记工具仍保留 `L3` 字样 |

### 5.4 M4 文档中的 A–E 分组

这些字母是 [M4-PLAN](../legacy/plans/M4-PLAN.md) 的工作项分组，不是版本号：

- **A**：Host/控制器可靠性（持久状态/apply journal、错误分类与退避、手动触发与状态、客户端状态通道、子代理闭包）；
- **B**：配置与凭据、插件设置页、Host↔Client 控制通道、首启引导；
- **C**：客户端防误操作（状态投影/拦截/行标记）、GUI 回归、同步进度气泡；
- **D**：5xx/超时/租约/分叉/格式代际/口令/配额等故障演练与文案；
- **E**：收口（`frames → batches` 更名、根会话选择、文档与测试更新）。

历史进度：A/B 主要项、C1–C4/C6 已完成；C5 GUI 回归、D5 逐类故障演练与 E3 文档收口在归档时仍属待验证/收口项。M4 的 A–E 与下面的会话恢复批次 A/B、以及 `0.1.x` 请求优化里的 P0–P5 都不是同一套编号。

### 5.5 会话恢复批次 A/B

- **批次 A**：0.1.x 会话救援批次 A1–A8，修复真实用户撞到的分叉/附件问题，已随插件 0.1.8 发布；见 [会话恢复批次 A](../records/0.1.x/SESSION-RECOVERY-BATCH-A.md)。
- **批次 B**：与 A 同晚写下的原“0.2.0 会话状态重构”计划，使用 `SessionRelation` + `SessionExecution` 两维模型，没有单独实施；现已提前为已随插件 0.1.9 发布的现行三层重构（`plan.*` / `exec.*` / `resolution.*`）。原文归档在 [legacy/plans/0.2.0-STATE-REFACTOR.md](../legacy/plans/0.2.0-STATE-REFACTOR.md)，现行设计见 [会话状态分层与重构](../architecture/SESSION-STATE.md)。

## 6. 文档地图

- [DESIGN.md](../architecture/DESIGN.md)：范围、数据分层、传输单位、并发、加密、兼容边界。
- [VAULT.md](../sync/VAULT.md)：设备台账、工作区映射、插件版本匹配与 agent 笔记。
- [PROTOCOL.md](../architecture/PROTOCOL.md)：`/v2` 端点、批量传输、压缩、错误码与兼容边界。
- [SEALED-FRAME.md](../architecture/SEALED-FRAME.md)：封帧字节布局、密钥层次、AAD 与版本规则。
- [SYNC-SAFETY.md](../sync/SYNC-SAFETY.md)：开放尾、安全边界、拉取原子性、写句柄占用与客户端防护。
- [RECONCILE.md](../sync/RECONCILE.md)：会话身份、raw 前缀校验、默认不选的根会话白名单与冲突/忽略流程。
- [CWD.md](../architecture/CWD.md)：header canonical、事件 raw、接收端 cwd 修正。
- [0.1.x 计划](0.1.x/README.md)：请求瘦身与批量 manifest（兼容 v2）。
- [READ-API-ADOPTION.md](../records/0.1.x/READ-API-ADOPTION.md)：读接口接入、receipt v2 与热态验证记录。
- [INCREMENTAL-VERIFY.md](0.1.x/INCREMENTAL-VERIFY.md)：receipt v2 与增量前缀校验设计。
- [SERVER-FLAGS.md](0.1.x/SERVER-FLAGS.md)：一次性服务端动作标记与 0.2.0 迁移复用。
- [会话状态分层与重构](../architecture/SESSION-STATE.md)：随插件 0.1.9 发布的 plan/exec/resolution 分层、hold 与前端阶段聚合。
- [0.2.0 计划](0.2.0/README.md)：账号盒子、keybox/迁移、独立附件索引与 workspace/Vault 语义切换。
- [实施顺序](IMPLEMENTATION-ORDER.md)：0.1.x → 0.2.0 的阶段、依赖和门禁。
- [ATTACHMENT-SYNC.md](../architecture/ATTACHMENT-SYNC.md)：附件同步、索引与修复设计。
- [SESSION-BAR.md](../architecture/SESSION-BAR.md)：会话底栏、附件面板与历史附件索引补传。
- [会话恢复批次 A](../records/0.1.x/SESSION-RECOVERY-BATCH-A.md)：恢复接受远端、仅本地继续、统一详情卡片与本地附件预检。
- [会话恢复批次 B（历史原文）](../legacy/plans/0.2.0-STATE-REFACTOR.md)：2026-12-13 的 `SessionRelation` + `SessionExecution` 两维模型；已被“会话状态分层与重构”取代。
- [GLOSSARY.md](../reference/GLOSSARY.md)：术语表。
- [BUG-HISTORY.md](../records/BUG-HISTORY.md)：难发现的同步/状态 bug 历史、根因与回归记录。
- [OPERATIONS.md](../guides/OPERATIONS.md)：使用、排障与已知限制。
- [USAGE-AGREEMENT.md](../reference/USAGE-AGREEMENT.md)：使用协议与风险告知。
- [DECISIONS.md](../reference/DECISIONS.md)：关键决策记录。
- [0.1.x 请求基线](../records/0.1.x/BASELINE-2026-12-19.md)：单设备全量同步的 WAF 访问日志基线（脱敏）。
- [legacy 文档](../legacy/README.md)：已归档的历史设计、旧编号和旧结论。
