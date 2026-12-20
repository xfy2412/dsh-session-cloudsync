# 读接口接入记录与教训（2026-12-19）

> 状态：已实现读接口接入增量、能力检查合并、批量 header blob、规划批次引用并发上限与旧子代理元数据回填。
> 相关计划：[请求预算](REQUEST-BUDGET.md)、[增量校验](INCREMENTAL-VERIFY.md)、[实施顺序](../IMPLEMENTATION-ORDER.md)。

## 事实

服务端的两个读接口很早就存在：

- 提交 `b6be10d`（2026-10-27）：`feat: v2协议第一批数据读取接口`，同时加入
  `GET /v2/sessions/:id/summary`、`GET /v2/sessions/:id/batches` 和
  `session-summary` / `batches` 等 capability；
- 首次随正式版发布：`server-v0.1.0`（2026-10-28 12:58，+08:00）；
- `plugin-v0.1.0` 在同一天稍晚发布，已经要求 v2 服务端；从 `plugin-v0.1.0`
  到 `plugin-v0.1.8` 的 9 个发布标签都只调用 `/v2/sessions/:id/manifest`，
  没有调用 `/summary` 或 `/batches`。

这不是旧服务端不兼容造成的：`plugin-v0.1.0` 发布时 `server-v0.1.0` 已经存在，
但插件 v2 改造仍把完整 manifest 读取集中在 `readManifest` 路径，后续一直没有
补上这两个读接口的客户端逻辑。

## 2026-12-19 实测

启动自动同步一次、无手动同步的插件性能快照，进程累计 **243 次请求**：

| 来源 | manifest | header blob | 说明 |
|---|---:|---:|---|
| `sync-plan` | 57 | 57 | 启动同步规划阶段补读旧会话的加密树元数据 |
| `engine` | 1 | 1 | 实际执行只有 1 个会话需要 manifest/header |
| `status-plan` | 57 | 57 | 同步完成后约 13.7 秒，状态查询再次补读同一批摘要 |

两批规划读取合计 **228/243（约 93.8%）** 的请求。

### 第一轮修复后的复测

同一日、下一次重启后的启动自动同步快照：

- 进程累计降到 **143 次**（之前 243 次）；
- `status-plan` 的 57 manifest + 57 blob 读取消失；
- `sync-plan` 不再请求 manifest，改为 57 次 `/batches` 首页 + 57 次 header blob GET；
- `engine` 实际执行仍请求 2 次 manifest、1 次 blob，说明执行路径没有受影响。

同时发现一个由新快路径放大的问题：57 个并发补读同时发现
capability 缓存为空，共发出 **12 次 `/health`**。已把同一服务地址/token
的能力检查合并成单个 in-flight Promise，并加集成测试验证并发调用只发一次
`/health`。这次合并后的最终数值还需下一轮重启复测。

### 能力检查合并后的复测

同一日再下一次启动自动同步快照：

- 进程累计 **130 次请求**，实际 run 为 121 次；
- `/health` 从 12 次降到 1 次；
- `status-plan` 只剩 1 次 `/v2/sessions`，**没有 manifest/blob**，元数据缓存命中；
- `sync-plan` 的 57 次 `/batches` 和 57 次 header blob GET 仍在；
- `engine` 仍为 2 次 manifest、1 次 blob、1 次批量上传、1 次 append。

### 批量 header blob

随后把规划补读改为批量接口：先并发取各会话的 `/batches` 首页 header 引用，
再把唯一 header blob 通过现有 `POST /v2/blobs/batch/read` 合并下载；批量下载
失败或个别项缺失时回退单条 blob。新增集成测试验证两个会话只发一次批量 blob
读取、不读 manifest。最终请求数待重启复测。

### 批量 header blob 后的复测

同一日再下一次启动自动同步快照：

- 进程累计 **75 次请求**，实际 run 为 64 次（最初为 243 / 120 同级观测）；
- `sync-plan` 的单条 header blob GET 降到 **0**，改为 1 次
  `POST /v2/blobs/batch/read`（约 3.8 KB 请求、13.7 KB 响应）；
- `status-plan` 只剩 2 次 `/v2/sessions`，没有 manifest/blob；
- `sync-plan` 仍有 **57 次 `/v2/sessions/:id/batches`**，全部在约 20 ms 内发出；
- `engine` 仍是 1 次 manifest、1 次 blob、1 次批量上传、1 次 append。

随后把规划阶段批次引用的并发限制为 4（`readRemoteSessionMetas` 的有界并发），
避免 57 个请求同时突发。并发限制后的最终请求数和峰值待下一轮重启复测。

### 并发上限设为 4 后的复测

同一日再下一次启动自动同步快照：

- 进程累计 **73 次请求**，实际 run 为 64 次；
- 57 次 `/v2/sessions/:id/batches` 仍全部存在，但开始时间从约 20 ms 的
  突发拉长到约 **181 ms**；累计耗时从约 7.85 秒降到 **0.73 秒**，
  单次最大耗时从约 165 ms 降到 **34 ms**；
- run 墙钟为 **3.815 秒**，上一轮为 3.52 秒；两轮实际上传量不同
  （约 180 KB 对 83 KB），不能把约 0.3 秒差异全部归因于并发上限；
- 本次没有再出现 57 个请求同时在途造成的 1 秒级长尾，说明有界并发
  在实测中没有带来估算的约 2 秒额外耗时，单个请求的排队延迟也一起下降；
- `status-plan` 在本次观测窗口内没有额外请求；元数据缓存仍然有效。

结论：并发 4 可以暂留为 P1 的保守默认值；它仍有 57 个请求在约 0.18 秒内
开始的突发，是否需要更低并发/速率整形或提前 P4 批量 manifest，需结合
WAF 开启冒烟和后续请求数目标再决定。

### 旧子代理树字段回填

某测试环境的数据如下；它不指向某个线上部署，只用于记录本次回填：

- 83 个活跃会话中，22 个带 `workspaceKey`，管理台归入工作区分组；
- 61 个不带 `workspaceKey`，管理台显示“未归属（子代理/较早版本）”；
- 其中 4 个已有完整 `parentSession/origin/delegationDepth`，其余 57 个旧子代理只有
  空 manifest 树字段，进入插件补读分支。

用插件相同的 `/batches` 首页 + header blob 逻辑解密这 57 个会话头后，57 个全部可
恢复 `parentSession`、`origin=subagent`、`delegationDepth`；它们的 `workspaceKey`
本来就为空。一次性维护脚本把这 57 个字段补进服务端 manifest 的缺失位置，不改
frames、链头、`manifestDigest`、`revision`、`updated_at` 或 `workspaceKey`，并在
写入前生成数据库备份。

回填后只读检查：

- 83 个活跃会话中，61 个子代理树字段完整，22 个根会话带 `workspaceKey`；
- 会进入补读形状的会话从 57 降到 **0**；
- 插件侧重新读取 `/v2/sessions` 后 `unattributedWithoutTree=0`、`pendingCount=0`，
  只读分类脚本不再发出任何 header 补读请求；
- 管理台仍会把这 61 个子代理显示在“未归属”，因为它们没有 `workspaceKey`；
  回填只消除插件的 header 补读，不改变工作区归属。

### 回填后的手动同步复测

回填后的两次手动同步（不是启动自动同步）：

| 运行 | 总请求（该 run） | 上传 | `sync-plan` 内容 |
|---|---:|---:|---|
| 第一次 | 11 | 约 383 KB | 1 次 `/v2/sessions`；**0 次 `/batches`、0 次 `/blobs/batch/read`** |
| 第二次 | 9 | 约 1.9 KB | 1 次 `/v2/sessions`；**0 次 `/batches`、0 次 `/blobs/batch/read`** |

两次运行都没有再进入旧子代理的 header 补读路径。请求只剩必要部分：

- `sync-plan`：1 次 `/v2/sessions`；
- `engine`：实际任务的 `/manifest`、blob 读取、blob 批量上传和 append；
- 少量 `/health`。

同一次进程的 `status-plan` 累计了 33 次 `/v2/sessions`，全部只有列表请求，
没有 manifest、批次或 header blob 读取；累计里的 lease/Vault 请求来自两次
手动同步之间的空闲等待，不要把它们当成单次同步请求数。

## 根因

1. **规划补读是必要的兼容路径**：摘要里的 `workspaceKey` / `parentSession` /
   `origin` / `delegationDepth` 缺失时，规划需要从加密会话头补树元数据；
   旧 manifest 可能没有这些字段，不能简单把摘要的 `null` 当成“字段完整”。
2. **缓存失效条件过宽**：同步执行中有 push 后会把 `remoteInventory` 置空。
   下一次 `readRemoteSummaries` 用 `remoteInventory?.identity !== identity`
   判断，`undefined !== identity` 也被当成服务地址/token 改变，顺手清空了
   `remoteMetaCache`。未变化会话也随之丢失，状态查询只能再次读取。
3. **服务端读接口没有客户端调用点**：`/summary` 和 `/batches` 虽然已经
   随首个 v2 服务端发布，但插件没有落地 ETag、批次分页或 header 快路径。

## 本次改动

- `remoteMetaCache` 使用独立的服务地址 + token 身份记录；同步 push 导致的
  inventory 失效不再清空它，只有真正切换服务地址/token 才清空；
- `RemoteSessionSummary` 保留 `manifestDigest`，供条件分页使用；
- 规划补读会话头时，如果摘要已有 `manifestDigest` 且服务端声明 `batches`
  capability：
  1. 从已有摘要取 `manifestDigest`；
  2. 调 `GET /v2/sessions/:id/batches?from=0&limit=1&expectedManifestDigest=<digest>`；
  3. 只下载并解密首页 header blob，不再为读 header 拉整份 manifest；
- 旧服务端或缺少 `manifestDigest` 时保留原 manifest 回退路径；
- 合并同一服务地址/token 的并发 `/health` 能力检查，避免多个补读同时穿透缓存；
- 规划补读的多个 header blob 使用 `/v2/blobs/batch/read` 合并下载，失败项回退单条；
- 规划阶段 `/batches` 首页引用的补读并发上限为 4；
- 集成测试覆盖“有摘要时读 `/batches` 首页、不读 `/manifest`”。

## 现在仍未完成

- 规划阶段仍会为 57 个会话各发 1 次 `/batches` 首页；并发上限只能压峰值，不能减少总量，后续按测量考虑提前 P4 批量 manifest。
- 客户端对引擎执行/其他读写的总并发和请求节奏尚未统一收口。
- receipt v2 与按需尾批读取仍待实现；`/chain` 全量校验待 server 0.1.7 → plugin 0.1.9。
- `GET /v2/sessions` 快照已经包含摘要字段；本轮不需要逐会话调用
  `/summary`。它保留给单会话条件刷新场景，不能为了“用了接口”而增加请求。

## 教训

**服务端读能力要在同一次改动里接上客户端调用点、能力门控、回退、测试和实测。**

- 有端点不等于有收益：客户端不调用就不会减少请求；
- 未接入的能力要么马上落地，要么在计划里写明负责人和触发时点，不能连续多个版本
  留在服务端“看起来已经支持”；
- 兼容回退要配缓存身份和失效条件，不能用 inventory 是否为空代替身份比较；
- 复测要看 endpoint 模板、来源标签和时间戳，并把同步内请求和同步后的状态查询分开。
