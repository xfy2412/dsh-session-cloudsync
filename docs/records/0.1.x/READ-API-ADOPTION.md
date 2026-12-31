# 读接口接入与同步请求优化记录（2026-12-20）

> 状态：P1 的读接口接入、header 批量读取、receipt v2、尾部批次读取和 `remoteAttachmentCount` 快速路径已随 plugin 0.1.9 发布；2026-12-31 范围调整：服务端 0.1.7 只做 flags 表与批量 manifest（已实现待发布），不做 changes/chain。
> 相关计划：[请求预算](../../plans/0.1.x/REQUEST-BUDGET.md)、[增量校验](../../plans/0.1.x/INCREMENTAL-VERIFY.md)、[实施顺序](../../plans/IMPLEMENTATION-ORDER.md)。

## 结论

优化前，某测试环境一次全量同步的 WAF 基线为 **257 次请求 / 83 个选中会话**
（约 3 次/会话；按 62 个实际远端会话约 4 次/会话），70 秒窗口内峰值为
**109 次/秒**。主要成本是同一批旧子代理被重复读取完整 manifest 和 header blob。

经过本次修复与优化，**缓存命中时单次同步请求数降到 10 次以内**：热态手动同步的
插件 run 实测为 6 次，其中 engine 实际 5 次、状态查询 1 次。

该结论只适用于缓存命中的稳态单次同步。首次全量推送/拉取没有 receipt、元数据或
附件计数缓存时，请求数仍取决于具体选中的会话数、附件数量和远端变化量。

## 旧问题

### 读接口长期没有客户端调用点

服务端早在 `b6be10d`（2026-10-27）就加入了：

- `GET /v2/sessions/:id/summary`
- `GET /v2/sessions/:id/batches`
- `session-summary` / `batches` capability

它们随 `server-v0.1.0`（2026-10-28）发布。但从 `plugin-v0.1.0` 到
`plugin-v0.1.8` 的发布标签都只调用 `/v2/sessions/:id/manifest`，没有在客户端
接上 `/summary` 或 `/batches`。这不是旧服务端不兼容造成的，而是读接口一直没有
客户端调用点。

### 每会话约 3–4 次请求的来源

旧子代理的摘要缺少 `parentSession` / `origin` / `delegationDepth` 时，插件需要
下载并解密会话头来补树元数据。实际请求被放大成：

- `sync-plan` 一次完整 manifest + 一次 header blob；
- `status-plan`/状态查询又做一遍同样的读取；
- 历史附件检查还会逐帧读取附件索引 blob。

此外，同步 push 后会把 `remoteInventory` 置空，而旧代码用
`remoteInventory?.identity !== identity` 判断是否切换了服务地址/token；当
inventory 为 `undefined` 时也会误清空 `remoteMetaCache`，导致状态查询无法复用
刚读过的摘要。

## 本次改动

### 读接口接入与缓存

- `remoteMetaCache` 用独立的服务地址 + token 身份记录；inventory 被 push 置空
  不再清空它，只有服务地址/token 真正变化时清空；
- `RemoteSessionSummary` 保留 `manifestDigest`；
- 规划补读会话头时，若摘要已有 `manifestDigest` 且服务端声明 `batches`
  capability：
  1. 用 `/v2/sessions/:id/batches?from=0&limit=1&expectedManifestDigest=…`
     取 header 引用；
  2. 只下载并解密 header blob；
  3. 批量补读时，多个唯一 header blob 通过 `/v2/blobs/batch/read` 合并下载，
     失败项回退单条；
- 旧服务端或缺少 `manifestDigest` 时回退完整 manifest；
- 合并同一服务地址/token 的并发 `/health` 检查，避免多个补读同时穿透缓存；
- 规划补读 header 引用的并发上限为 **4**。这是目前唯一的同步并发限制，
  只作用于 `readRemoteSessionMetas()` 的 `/batches` 首页请求，不是全局 HTTP
  并发上限；其他同步任务按会话顺序执行，blob 走批量接口。

### receipt v2 与按需尾部读取

- receipt v2 保存 `verifiedThroughSeq`、`verifiedThroughBatchIndex`、
  `remoteBatchCount`，详见 [INCREMENTAL-VERIFY](../../plans/0.1.x/INCREMENTAL-VERIFY.md)；
- 有可信 receipt v2 时，用 `/summary` + 从已验证帧开始的 `/batches` 尾部页
  构建远端视图，不再拉完整 manifest；
- 远端 head 和批次数量不变时跳过前缀校验；远端只追加或替换尾帧时，校验从
  receipt 帧开始的重叠帧和新增帧；
- 推送或拉取成功后写回检查点；仅规划/状态查询不会把旧 receipt 升级；
- 无 receipt、旧 receipt、本地截断/不匹配、旧服务端等路径继续回退完整 manifest。

### 附件计数快速路径

receipt v2 增加可选字段 `remoteAttachmentCount`，只记录上一次完整附件检查确认的
服务器**去重附件数量**，不保存附件 ID 列表：

- push 时计算本地去重附件数 `L`；
- receipt v2 有效且 `L <= remoteAttachmentCount` 时，跳过历史附件索引覆盖扫描；
- 字段缺失、`L` 超过缓存值、receipt 无效或扫描失败时，清除/忽略计数，回退
  完整 manifest 的原始 `remoteAttachmentCoverage()` 检查；
- 原始检查确认本地附件全部被覆盖后，才把实际覆盖数量写回 receipt；
- 这是简化近似缓存，不保证集合完全相同；命中失败时由原始检查自愈。

### 旧子代理元数据回填

某测试环境 83 个活跃会话中：

- 22 个带 `workspaceKey`；
- 61 个不带 `workspaceKey`，其中 57 个旧子代理缺少
  `parentSession/origin/delegationDepth`；
- 用插件相同的 header 解密逻辑恢复这 57 个会话的树字段，然后由一次性维护脚本
  写入服务端 manifest 的缺失位置；没有改 frames、链头、`manifestDigest`、
  `revision`、`updated_at` 或 `workspaceKey`。

回填后 61 个子代理树字段完整，进入补读形状的会话从 57 降到 **0**。管理台仍把
这些子代理显示为“未归属”，因为子代理本来没有 `workspaceKey`；回填只消除插件的
header 补读，不改变工作区归属。

后续不计划在 server 0.1.7 做自动回填：树字段在端到端加密的 header 里，服务端
不能自行解密，新增客户端写接口也不划算。当前测试环境已手工完成；其他环境里
活跃旧会话在下一次真实 append 时自然补齐，静止旧会话继续走 header 补读回退，
直到 0.2.0 盒子机制取代这些服务端树字段。server 0.1.7 只预留通用
[flags 表](../../plans/0.1.x/SERVER-FLAGS.md) 供 0.2.0 迁移阶段记录完成标记，不绑定旧子代理回填。

## 实测

> 注意：WAF 窗口、插件进程累计 `host.requests` 和单次 run 的
> `latest.requests` 统计口径不同，不能把不同表里的数字直接相减。

### 12 月 19 日 WAF 基线

- 窗口：13:36:12–13:37:22，70 秒；
- 请求：257（254 个 200，3 个旧 manifest 404）；
- 峰值：109 次/秒（13:37:21）；
- 客户端 IP：4 个（多 WAN 出口；请求数 69/66/66/56）。

| 端点 | 数量 |
|---|---:|
| `GET /v2/sessions/:id/manifest` | 119 |
| `GET /v2/blobs/:sha256` | 116 |
| `POST /v2/blobs/batch` | 5 |
| `POST /v2/blobs/batch/read` | 1 |
| `POST /v2/sessions/:id/append` | 5 |
| `GET /v2/sessions` | 4 |
| 其他（lease/me/vault/health） | 7 |

116 次单条 blob GET 中，**114 次是 57 个旧子代理的 header blob 各读两次**
（`sync-plan` 和 `status-plan`），另外 2 次是较大的附件索引 blob。峰值秒
（13:37:21）的 109 次请求中有 57 次 manifest 和 48 次单条 blob GET；批量上传
在 70 秒内总共只有 5 次，因此高并发来自重复的 manifest/header 读取，不是批量
blob 接口。

### 读接口优化的过程值

下表都是某测试环境同一天的启动自动同步快照，进程累计请求数；各轮上传 workload
和状态查询次数不同，只用于定位成本来源，不是严格同负载对比。

| 状态 | 进程累计请求 | 关键变化 |
|---|---:|---|
| 只有请求观测 | 243 | `sync-plan` 57 manifest+header、`status-plan` 57 manifest+header |
| 修复 metadata 缓存身份 | 143 | `status-plan` 的 57×2 读取消失 |
| 合并 `/health` 能力检查 | 130 | `/health` 从 12 次降到 1 次 |
| 批量 header blob | 75 | 57 次单条 header blob GET 消失，改为 1 次批量读取 |
| header 引用并发限制 4 | 73 | 57 次 `/batches` 仍存在，但不再同时突发；累计耗时约 7.85s→0.73s |

回填旧子代理树字段后，这 57 次 `/batches` 首页补读也消失。此后当前测试环境不再
需要走旧子代理的 header 补读分支。

### receipt v2 与附件计数的热态验证

- **首轮补齐**：receipt 还没有 `remoteAttachmentCount`，push 时回退完整
  manifest，并下载 4 个附件索引 blob；检查确认覆盖 58 个附件后，写回
  `remoteAttachmentCount=58`。
- **下一次热态推送**：本地去重附件数仍为 58，命中 `58 <= 58`；该 run 的
  `latest.requests` 只有 6 次：

  ```text
  GET  /v2/sessions                  1  （status-plan）
  GET  /v2/sessions/:id/summary      1
  GET  /v2/sessions/:id/batches      1
  GET  /health                       1
  POST /v2/blobs/batch               1
  POST /v2/sessions/:id/append       1
  ```

  没有 `/manifest`，没有单条历史附件索引 blob GET；verify 操作耗时约
  1616.9ms → 18.1ms。

### DSH-only 重启与 WAF 复核

只重启 DSH（内存缓存清空，但磁盘 receipt v2 和 `remoteAttachmentCount` 保留）后，
18:20:05–18:20:44 的 WAF 窗口共 **15 次请求 / 39 秒 / 峰值 3 次/秒**，全部 200：

- 同步主路径约 6 次：`/v2/sessions`、`/summary`、`/health`、`/batches`、
  `/v2/blobs/batch`、`/append`；
- 其余 9 次为 `/v2/me`、lease、Vault（stream/cursor/batch/read）和状态查询；
- 没有 `/manifest`，没有单条历史附件索引 blob GET；
- WAF 记录到 3 个客户端 IP（请求数 8/5/2），是 X2411 的多 WAN 出口，不是
  3 台设备。

这说明进程内存缓存清空后，磁盘上的 receipt v2 和附件计数仍然生效；“没有任何
receipt、元数据或附件计数缓存”的完全冷启动是另一种口径，请求数仍取决于选中
会话数和附件数量。

## 仍未完成（留给 server 0.1.7 / plugin 0.1.10）

- server 0.1.7 的 `flags` 表已实现（schema v7），只用于 0.2.0 迁移阶段标记；旧子代理
  树字段不做 server 0.1.7 自动回填（当前测试环境已用一次性维护脚本完成）。
- `/chain`、`/chain-digests` 不做；全量校验复用 `/batches` 分页。
- 批量 manifest 已实现（`POST /v2/sessions/manifests`，`batch-manifests` capability，待发布）；其他没有回填树字段的旧环境仍可能为每个旧子代理发
  一次 `/batches` 首页，接入批量 manifest 后可减少总量。
- `/v2/changes`、设备确认游标/ack、30 天保留取消，不进入 0.1.x；0.2.0 使用 `/v3/me` 明文层 + 盒子水位。
- 完整全局请求节奏控制未做，作为实测驱动的后续项：当前只有 header 引用补读的
  局部并发 4；热态 WAF 峰值 3 次/秒、blob 走批量接口，0.1.9 不以此作为发布门槛。
- 完全冷启动（含 receipt 也清空）的请求取决于选中会话数和附件数量，不能用热态
  稳态的个位数请求数代替。
- `GET /v2/sessions` 快照已经包含摘要字段；规划阶段不需要逐会话调用 `/summary`，
  它留给单会话条件刷新场景。

## 版本节奏

插件 `0.1.9` → 服务端 `0.1.7`（flags + 批量 manifest）→ 插件 `0.1.10`。

- 插件 0.1.9 包含全部插件侧工作：P1 读接口/receipt v2 请求优化，以及随同发布的
  [会话状态分层与重构](../../architecture/SESSION-STATE.md)（hold/composer/前端阶段聚合）；
  验收必须在 server 0.1.6 上通过，不依赖 server 0.1.7 API。
- 服务端 0.1.7 提供 `flags` 表与批量 manifest API，并保持旧插件兼容。
- 插件 0.1.10 只接入必须消费 server 0.1.7 API 的批量 manifest；新接口做 capability 门控与回退，不混入纯插件侧改动。
- 0.2.0 只保留必须依赖盒子/keybox/独立附件索引等破坏性新机制的切换。

## 经验

- 服务端读能力要在同一次改动里接上客户端调用点、能力门控、回退、测试和实测；
- 有端点不等于有收益；未接入的能力要么马上落地，要么写明触发时点；
- 缓存失效要用稳定的身份条件，不能用 inventory 是否为空代替；
- 复测按 endpoint 模板、来源标签和时间戳归因，并区分同步内请求、状态查询和
  Vault/身份等外围请求。
