# 0.1.x 请求瘦身、变更发现与批量聚合

> 状态：设计稿，2026-12-19；2026-12-31 范围调整：P1 读接口接入、批量 header 读取、receipt v2、`remoteAttachmentCount` 快速路径与请求观测已随 plugin 0.1.9 发布；服务端 0.1.7 只实现 `flags` 表与批量 manifest（`POST /v2/sessions/manifests`），代码已实现待发布。`/v2/changes`、设备游标/ack、30 天保留与 `/chain` 均取消，不进入 0.1.x；0.2.0 会话发现改用 `/v3/me` 明文层 + 盒子水位。
> 范围：保持 `/v2`、`PROTOCOL_VERSION = 3` 和旧客户端兼容的增量改动。本文的“changes”是新增的会话变更发现能力，不是设备 API `/v3`；capability 名实现时冻结，暂称 `session-changes`。
> 关联：[INCREMENTAL-VERIFY](INCREMENTAL-VERIFY.md)、[0.2.0 请求预算增量](../0.2.0/REQUEST-BUDGET.md)、[PROTOCOL](../../architecture/PROTOCOL.md)。

## 1. 目标

1. 稳定状态下，一个同步周期只产生一次轻量发现请求，不为每个会话拉 manifest；
2. 只有真正变化的会话才按需读取批次引用和密文；
3. 首次同步、游标过期和手动刷新用快照或分页 bootstrap；
4. 多会话需要完整清单时使用显式批量 manifest，不把完整历史塞进发现响应；
5. 发现和批量响应有明确的数量、字节和时间上限，请求能通过常见反向代理/WAF；
6. 新插件在旧服务端上能回退，旧插件在新服务端上不受影响。

非目标：帧表迁移、盒子、keybox、独立附件索引、主密钥迁移、旧客户端退役。

## 2. 会话变更发现（已取消，仅保留历史设计）

> 2026-12-31 决策：不做 append-only changes、全局 revision cursor、设备确认游标或保留清理。0.2.0 通过 `/v3/me` 的明文权威状态和盒子密文中的会话水位完成发现。以下 §2.1–§2.3 只保留早期设计记录，不是实现计划。

服务端维护账号级（当前自部署为单账号/单 dataset）的单调变更顺序。发现流与内容事件 `seq`、批次序号、receipt 校验位分离；同一次会话状态变化在同一个事务内写完数据行和变更行。

### 2.1 变更行内容

`session` 行只描述服务端可见的会话状态：

- 会话创建、追加、尾帧替换、归档、恢复、移除、重置、重置状态变化和彻底清理；
- 字段：不透明会话 ID、revision、变更类型/时间、生命周期状态、`headChainHash`（尾批的 chainHash）、批次数量、格式版本、末序号、`safeThroughSeq`、`tailOpen` 等摘要；
- 不包含 `workspaceKey`、会话标题、工作区名称、父子/子代理关系、`origin`、`delegationDepth` 或本机 DSH `SessionId`。这些仍由旧接口/客户端本地状态承载，0.2.0 再决定盒子和语义字段的去留。

当前附件索引仍随批次保存，因此附件索引随 append/尾帧替换一起变化，由 `session` 行覆盖；0.1.x 不新增独立的附件索引变更行。服务端控制台执行的操作也必须写会话变更行。

> 草案表名/字段名待冻结：`session_changes`、`device_changes_cursors`。`revision` 与快照中的会话 revision 共用同一单调序，不能与事件 `seq` 混用。

### 2.2 游标规则

- 客户端只持久化不透明游标，不自行拼接 revision；
- `nextCursor` 只推进到本页最后一行，不能把服务器当前水位当下一页起点；
- `highWater` 只用于展示/诊断，不能直接作为下一游标；
- 客户端在状态落地并确认消费后才推进服务端记录；服务端返回过一页不等于客户端已消费；
- 服务端保留窗口至多 30 天，并受最老存活设备已确认消费游标约束：
  `保留起点 = max(最老存活设备已确认消费游标, 30 天前 revision)`；
- 吊销设备不参与水位计算；吊销后重新上线视为新设备，从空游标开始；
- 游标早于保留起点返回 `stale`；客户端丢弃游标，拉取会话快照，再从快照对应的 revision 继续；
- 删除/重置后的状态由服务端生命周期和客户端既有闸门处理，不把会话内容或墓碑全文放进发现行。

游标确认的具体传输方式（单独 ack、后续请求带确认游标或同步接口扩展）与清理任务实现时冻结；无论采用哪种方式，都必须把“返回”和“确认消费”分开。

### 2.3 Bootstrap

- 0.1.x 的 bootstrap 仍是 `GET /v2/sessions` 分页快照 + 单会话 summary/batches；
- 快照响应补出与变更流一致的 revision，客户端用它衔接首次 changes；
- 0.1.x 不引入盒子/keybox bootstrap，也不把 `boxVersion`/`keyboxVersion` 放进发现响应；
- 快照和 changes 的衔接必须无漏、不重复；游标过期后重新拉快照即可恢复。

## 3. 单会话与多会话读取

- changes 只提供 head/状态/计数等摘要，不提供批次引用或 blob 内容；
- 单会话读取批次引用使用现有分页接口 `GET /v2/sessions/:id/batches?from=&limit=`，客户端按需翻页；
- 完整 manifest 只在客户端显式需要做完整校验/导入时读取；
- `GET /v2/sessions/:id/manifest` 在 0.1.x **保持现有完整形状**，不改为默认 head-only；新插件避开它，旧插件继续依赖它；
- 多会话完整清单使用显式批量 manifest，按会话分别指定分页参数、逐项返回状态和 `hasMore`；不把一个会话的完整历史塞进批量摘要；
- 附件索引引用在 0.1.x 继续跟随批次字段读取；0.2.0 改为独立索引后再增加批量附件索引引用接口。

## 4. 批量聚合

### 4.1 原则

同一同步阶段若需要对 N 个同类对象发起 N 次请求，应提供一次有界批量接口；批量不等于事务：

- 按同步阶段、权限域聚合，不跨内容与元数据、不跨读与写、不混不同租户/账号；
- 必须有总对象数、单项条数、总字节数和处理时间上限；超限按项边界截断并返回每项独立的分页位置，不得静默丢数据；
- 每项有独立状态（ok/missing/gone/forbidden 等），默认不做跨项原子；客户端只重试失败项；
- 批量读若要求同一视图，应固定 revision 或使用一致读事务；否则只保证单项一致；
- 批量写仍受全局写租约、CAS 和幂等约束，不能因为批量就绕过，也不默认回滚其他项；
- 服务端用批量查询避免 N+1；逐项鉴权；按项/字节限流；
- 客户端保留单条接口作为回退；服务端能力通过 `/health` 或协议发现。

### 4.2 0.1.x 要做的批量接口

- **批量 manifest**：`POST /v2/sessions/manifests`（capability `batch-manifests`）。
  - 请求体 `{ items: [{ sessionId, from?, limit?, expectedManifestDigest? }] }`，`items` 1–64 项；`from` 默认 0；`limit` 默认 64、最大 256；
  - 每项返回 `sessionId`、`status`（`ok`/`missing`/`conflict`/`deferred`）、`summary`（存在时）、`batches`、`batchCount`、`revision`、`manifestDigest`、`hasMore`、`nextFrom`；
  - 单次响应最多返回 256 个帧引用；预算用完后后续项为 `deferred`，`nextFrom` 指向该项起始位置，客户端应从该项重试；
  - 每项可带 `expectedManifestDigest`；摘要不符返回 `conflict`（不返回该页）；单项失败不影响其他项；
  - 只返回引用，不返回 blob 内容；禁止用长 GET query 传任意长度 ID 列表。
- **批量 blob**：沿用现有上传/下载接口，按现有总字节和条数上限执行；附件、索引和帧密文都走这套。
- **单条回退**：批量接口失败或服务端无 capability 时，逐会话调用现有摘要/批次接口。

### 4.3 测量后再决定

以下候选不阻塞 0.1.x 基础实现：

- 批量会话摘要（`POST /v2/sessions/summaries`，限制 ID 数）；
- 批量 blob 存在性查询；
- 单会话元数据包（摘要 + 批次引用页，分别分页）；
- changes 长轮询/SSE；
- 写入聚合（首次创建与首次 append 合并）。

只有埋点显示请求数仍是瓶颈时才加入。批量附件索引引用、索引登记和盒子更新属于 [0.2.0](../0.2.0/REQUEST-BUDGET.md)。

### 4.4 明确不做

- 把完整 manifest 放进 changes 或批量摘要；
- 跨会话批量 append 或跨项原子提交；
- 跨会话内容批量下载；
- 用 GET 长 URL 传 ID 列表；
- 用批量接口替代增量发现。

### 4.5 请求节奏与并发

2026-12-19 的单设备全量同步基线显示：一轮同步在 70 秒内产生 257 次请求，单秒峰值 109 次，57 个会话在几秒内被重复读取。除减少总量外，还要控制突发：

- 同一轮同步内同一会话的 manifest、header blob、会话头只读取一次，规划和执行共享结果；
- 客户端限制总并发和同类请求并发；批量接口按批发送，不把批量拆成并发单条；
- 多个 header blob 用现有批量 blob 接口读取，不再逐个 GET；
- 429 后遵守 `Retry-After` 并退避，禁止重试风暴；
- 验收同时看请求数、字节数、单轮重复读取比例和 1 秒/10 秒峰值，不只看总请求数；
- WAF 限流由部署侧负责；插件侧不能假设通过提高 WAF 阈值解决突发。

基线记录见 [BASELINE-2026-12-19](../../records/0.1.x/BASELINE-2026-12-19.md)，阶段顺序见 [实施顺序](../IMPLEMENTATION-ORDER.md)。

## 5. 预算目标

- 稳定无变化：继续使用现有 `/v2/sessions` 快照与 receipt v2，不引入 changes；
- 单会话变化：会话摘要/批次引用页 + 按需批量 blob；不读取完整 manifest；
- 多会话导入：批量 manifest + 批量 blob；
- 批量 manifest 受 64 项、单次最多 256 个帧引用和现有请求体限制；其他单页批量响应按下文通用批量原则限制；
- 限流/配额仍按请求和设备/账号执行，批量按项计数。

## 6. 公开服务请求约束

- 只用标准 HTTP：读用 `GET`，批量读写用 `POST` + JSON；token 放 `Authorization: Bearer`，不放 URL；
- cursor 不透明且短；路径只用 URL-safe 会话 ID；不把 token、明文、附件内容或 ID 列表放 URL；
- 请求体超限返回 JSON 413，限流返回 429 并带 `Retry-After`；客户端指数退避 + jitter；
- 设备 API 默认 `Cache-Control: no-store`；只有无认证公开探测可短缓存；
- 服务端按 endpoint 记录请求数/字节、429/413/5xx、changes 游标落后/stale 和慢查询；
- WAF 前置时实际 body 上限、限流阈值和超时由压测确认；客户端能识别反向代理返回的 403/413/429/5xx。

## 7. 兼容与实施顺序（摘要）

> 完整阶段、门禁和 0.2.0 顺序见 [实施顺序](../IMPLEMENTATION-ORDER.md)；本次基线已记录在 [BASELINE-2026-12-19](../../records/0.1.x/BASELINE-2026-12-19.md)。

1. 基线与埋点：已建立 2026-12-19 单轮全量同步基线；保留每轮 runId 和 endpoint 模板计数；
2. 插件侧 P1 已完成：同轮去重、`/summary` + `/batches`、receipt v2 与请求观测，随 plugin 0.1.9 发布；
3. 服务端 0.1.7 已实现 `flags` 表（schema v7）与 `POST /v2/sessions/manifests`，不修改现有接口默认形状；
4. 插件 0.1.10 只接入批量 manifest 与旧服务端回退；
5. 测试覆盖批量 manifest 的分页、逐项缺失/冲突、总帧预算、参数校验和旧服务端回退；不覆盖已取消的 changes/chain。

## 8. 待定

- 批量 manifest 的后续上限调整（当前 64 项、每项默认 64/最大 256、单次总预算 256 已实现）；
- 批量摘要、blob 存在性、单会话元数据包、长轮询是否进入 0.1.x；
- 限流阈值、压缩策略（服务端或反代）与 WAF 联调范围；
- 多 dataset 场景（当前单 dataset）。
