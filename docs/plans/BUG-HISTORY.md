# Bug 史：难发现的同步/状态问题

> 状态：整理于 2026-12-21。不是所有 `fix:` 提交的索引；只收录**难复现、跨模块、容易回归、或根因反直觉**的 bug。
> 普通打包、图标、样式、测试路径、单行文案之类的小修不单独记录；需要全量清单时直接读 `git log --grep='^fix'`。
> 每个条目都保留原始 `fix:` 提交、现象、根因、修复后的不变量和回归证据，方便以后深挖上下文。

## 索引

| 编号 | Bug 主题 | 修复提交 |
|---|---|---|
| BUG-01 | 幽灵上传与幻影下载（含 2026-12-21 回执回归） | `11c9ad9`、`bf77423` |
| BUG-02 | 共享前缀未校验导致分叉历史被当成增量 | `6f0eb87` |
| BUG-03 | 一个只读冲突拖停整轮安全拉取 | `5903ddf` |
| BUG-04 | 分叉决定跨会话生命周期泄漏 | `9c77266` |
| BUG-05 | 配置数据源/远端工作区清单各说各话 | `18ee6f7` |
| BUG-06 | 拉取进度阶段丢失与映射回填不可见 | `251c927` |
| BUG-07 | 任务模式拉取遗留 pending、本地原生映射被当成未绑定 | `628b34d` |
| BUG-08 | Windows 上 npm 超时后被缓存成“不存在” | `6fe5afe` |
| BUG-09 | 工具链探测把对象输出当字符串、工作目录/沙箱缺失 | `95504db` |
| BUG-10 | 大会话按 64 条分组下载仍超过 8 MiB | `9f8091e` |
| BUG-11 | 插件版本矩阵没有采用 `/v2/peers` 存活结果 | `71953b0` |
| BUG-12 | `note_read` 默认输出把最新笔记重复两次 | `f7b84a2` |
| BUG-13 | 工具链默认列表被旧配置完整快照钉死 | `d255f0f` |
| BUG-14 | 一次 push 炸掉整个元数据缓存，单轮同步 257 次请求 | `770b95a` |

---

## BUG-01 幽灵上传与幻影下载

**原始修复：** `11c9ad9 fix: 幽灵上传与幻影下载`（2026-11-09）  
**后续回归：** `52f0600` 引入本地补 `end-seed`；2026-12-21 回执回归修复 `bf77423 fix: 幽灵上传和幻影下载`

### 现象

- **幽灵上传**：所有会话都还在列表里，但下一轮突然出现一批“待上传/本地领先”任务，实际没有新事件；执行时才发现远端已是最新。
- **幻影下载**：刚推送完的事件，下一轮又被计划成“待下载”；拉取一次后才自愈。

两者都是一轮自愈，容易误以为是 UI 残留或被后续正常同步掩盖。

### 根因（多层叠加）

1. 历史代际会话的本地 `revision` 末尾带“整个存储根的语料指纹”。别的会话一写，很多老会话的 revision 都会变；规划器误以为本地有新事件，把整批会话判成“本地领先”，触发幽灵上传。
2. 推送回执用了规划阶段的 `localLastSeq` 估算值，而实际推送可能把多出来的 `end-seed` 一并推上去；回执落后一格，下一轮就把已上传事件当成远端新事件，触发幻影下载。
3. 推送/拉取后远端摘要缓存没有立即失效；缓存过期窗口内会按旧方向再规划一轮。

### 修复后的不变量

- `localUnchanged()` **优先比 `localSizeBytes`**；没有大小信息时才退回 revision / eventCount。
- 推送回执用 `report.lastSeq` 与 `report.headChainHash`（实际推送位置），不用规划估算。
- push 的后 `remote-ahead` / `up-to-date` 和 pull 完成后清 `remoteInventory`；规划诊断写入 `last-plan.json`，便于复核方向误判。

### 2026-12-21 回归

`52f0600` 增加“推送前在本地补 `end-seed` marker”后：

- push 执行时 `appendTailMarker()` 真的往本地日志追加一条事件，本地 `sizeBytes/revision` 改变，`report.lastSeq` 也更新了；
- 但宿主写回执时仍使用规划时的 `entry.local.sizeBytes/revision`（marker 之前），下一轮 `revisionSame=false`、大小不等，出现 `push/local-ahead` 幽灵任务；
- 现场已验证：`localLastSeq === remoteLastSeq === 52765`，却出现 1 个 push 任务，`hasReceipt=true`、`revisionSame=false`；
- pull 路径还发现一个条件触发问题：引擎按执行时最新远端拉到新位置，宿主回执却写规划时的 `safeThroughSeq / remote.lastSeq / headChainHash`；如果远端在规划后前进（任务队列等待时更容易），本地已到新位置但回执还在旧位置，下一轮会再规划一次 pull（幻影下载），执行时返回 up-to-date 后自愈。

**修复不变量：**

- push 完成重新 `stat` 本地会话，回执的 `localRevision/localSizeBytes/localEventCount` 用补 marker 后的实际本地快照；
- `PullSessionReport` 带实际执行使用的 `lastSeq/remoteLastSeq/headChainHash/formatVersion`，宿主回执优先用报告，不用规划快照；
- 回归测试：`receipts.test.mjs` 覆盖两种退化形态；`engine.integration.mjs` 断言补 marker 后的 `lastSeq/headChainHash` 和 pull 实际远端字段。

**相关文件：** `packages/plugin/src/receipts.ts`、`sync-plan.ts`、`index.ts`、`engine.ts`、`state.ts`、`request-observer.ts`。

---

## BUG-02 共享前缀未校验导致分叉历史被当成增量

**修复：** `6f0eb87 fix: 加强拉取合并前校验`（2026-10-21）

### 现象

本地和远端 header 一致、序号看起来能接上，但相同 seq 的事件内容已经不同；旧逻辑只比较会话头和最后一帧，可能把两段不同历史拼在一起，或把分叉历史当增量推送/拉取。

### 根因

同步早期只检查 header hash 和远端帧引用；没有逐批对本地 raw 事件重算 `eventBatchHash`。本地末尾停在远端批次中间时也需要比较重叠段，旧路径会跳过。

### 修复与不变量

- 新增 `verifySharedPrefix()`：按远端批次边界逐个校验本地 raw 事件哈希；本地末尾落在批次中间时下载该批次并逐事件比较重叠段；
- push 和 pull 在真正合并前都调用；
- 分叉错误映射为 `kind: 'diverged'`；
- 回归覆盖：远端 120、本地 120 但第 50 条被改 → 拒绝；本地只到 59 且第 50 条被改 → 拒绝；本地只到 59 且一致 → 成功拉到 119（跨界批次）。

---

## BUG-03 一个只读冲突拖停整轮安全拉取

**修复：** `5903ddf fix: 拉取时跳过冲突会话并继续安全会话`（2026-10-21）

### 现象

一条会话在只读阶段（例如分叉/格式错误）失败后，整轮 pull 直接返回，后面的安全会话全都不拉取；用户看到大量会话“待处理”。

### 根因

旧 `pullOnce()` 在任何单会话错误后立即 `return`，本意是避免后续 `beforeApply` 覆盖唯一一条 durable `pending` 恢复记录，但它把只读校验失败和已经进入 apply 的失败混在了一起。

### 修复与不变量

- 只有已经调用 `beforeApply`、留下 pending 的失败才必须停轮；
- 只读失败记录 error 后 `continue`，安全会话继续；
- 有任意只读错误时本轮不推进主 cursor/revision；
- 新增 `applyStarted` 标记区分“进入过 apply”；
- 回归测试：一条 diverged + 一条安全会话，diverged 记 error、安全会话成功拉取且 revision 不回退。

---

## BUG-04 分叉决定跨会话生命周期泄漏

**修复：** `9c77266 fix: 分叉决定严格绑定会话生命周期`（2026-10-21）

### 现象

同一 sessionId 被重建（`createdAt` 或 `formatVersion` 变化）后，用户之前对旧生命周期选择的“忽略/强行写入”仍被复用，新分叉不再拦；父会话未恢复时，子代理还可能绕过根会话 blocked 状态。

### 根因

- `blocked` / `blockedDecisions` 只按 sessionId 存，没有 `(sessionId, createdAt, formatVersion)` 生命周期维度；
- 子代理闭包检查只查 `ctx.sessions.get(parent)`，父会话未 live 就提前 `break`。

### 修复与不变量

- `blocked`、`blockedDecisions`、Host API 请求和 `resolveBlocked()` 全部携带并校验 `createdAt + formatVersion`；
- 同 ID 新生命周期不继承旧决定；
- 父会话未恢复时用 `sessionPersistence.stat(parent)` 读持久化 header，继续检查祖先；
- 回归测试覆盖同 ID 不同生命周期、父子闭包和 API 参数。

---

## BUG-05 配置数据源/远端工作区清单各说各话

**修复：** `18ee6f7 fix: 配置数据源混乱`（2026-10-25）

### 现象

首启、设置页、气泡各自读取配置/状态，显示的上传白名单、远端工作区和环境变量覆盖来源不一致；部分页面还显示只有名字、没有真实会话数的“幽灵工作区”。

### 根因

- `/setup`、`/status`、`/workspaces` 分散拼装状态，远端工作区列表只来自 Vault label 或上次未映射结果，没把当前远端会话清单合并进来；
- 没有区分 serverUrl/deviceName 是环境变量还是设置，前端无法给出一致提示；
- 前端可能把旧选择状态写回设置，造成“看不见的配置来源”。

### 修复与不变量

- 新增统一 `/api/session-cloudsync/config` 快照（setup + status + workspaces + selection）；
- 拉取 `/v2/sessions` 远端清单并按 workspaceKey 汇总，工作区对象带真实 `sessionIds` 和会话数；
- `serverUrlSource` / `deviceNameSource` 明确标记 env/settings；
- 上传白名单 `syncSessionIds` 与拉取范围解耦（拉取只看绑定工作区）；
- 详见 [CONFIG-SNAPSHOT.md](../sync/CONFIG-SNAPSHOT.md)。

---

## BUG-06 拉取进度阶段丢失与映射回填不可见

**修复：** `251c927 fix: 拉取下载进度丢失`（2026-10-25）

### 现象

下载过程中逐批进度回调不带 `stage`，controller 用 `stageOfStatus` 得到空值覆盖上一帧，界面从“下载中/写入中”突然退化成只有“同步中”；映射回填拉取则完全不出现在运行状态里。

### 根因

- `SyncProgress` 的批次进度没有 stage；旧 `updateProgress()` 在查上一帧之前就计算了 stage，丢失继承；
- 回填走独立 `pullWithDeps()`，没有经过 controller 的 running/lifecycle，进度和并发互斥都缺失。

### 修复与不变量

- 批次进度无 stage 时沿用同会话同方向上一条 live stage；
- 回填要有 `beginBackfill()` / `endBackfill()` 的显式 running 生命周期；
- 主同步正在跑时拒绝回填；异常也 `endBackfill()`；
- 回归测试覆盖进度保留、回填状态可见与并发保护。

---

## BUG-07 任务模式拉取遗留 pending、本地原生映射被当成未绑定

**修复：** `628b34d fix: 本地映射与锁定清理遗漏问题`（2026-11-07）

### 现象

- 新任务模式拉取成功后，会话还一直显示“正在应用云端写入”，durable pending 不消失；
- 删掉本机 bindings 后，本机原生 workspaceKey 的会话被当成未绑定，已有本地会话不再参与校验/拉取；
- 设置页为没有映射的工作区生成幽灵行。

### 根因

- `pullSessionTask()` 直接调用 `pullSession()`，漏掉旧 `pullOnce` 在外层统一做的 `afterApply()` 收口；成功后 pending 永不清；
- 映射集合只读 `bindings.json`，没把本机工作区自身派生的 key 视为已映射；
- pull 范围复用了上传白名单 `syncSessionIds`，未选上传的本地根就不会被校验/拉取；
- setup 列表只按绑定/旧未映射拼装。

### 修复与不变量

- `pullSessionTask` 在 `pulled/partial/up-to-date/tombstone/local-ahead` 后都调用 `afterApply` 清 pending；
- 本机 workspace 派生的 key 计入 bound；
- 拉取根集合 = 上传选中根 ∪ 已绑定工作区的本地根；随后再过滤掉未选中的 push 条目（只允许拉取）；
- scan 时若 pending 会话已经 up-to-date，主动 `endApply`；
- 列表不再为没有真实绑定/会话的 key 造幽灵行。

---

## BUG-08 Windows 上 npm 超时后被缓存成“不存在”

**修复：** `6fe5afe fix: 幽灵npm`（2026-11-24）

### 现象

同一台机器，`get_env` 有时列出 node/pnpm 却突然没有 npm；刷新或重启后又会回来。看起来像 npm 被卸载了。

### 根因

Windows 上 npm 经 PowerShell `npm.ps1` shim 启动，首次启动可能超过 1.5 秒探测超时；旧实现一次超时就当命令不存在，并把失败结果缓存 10 分钟（工具链 TTL），整个会话里都看不到 npm。

### 修复与不变量

- 探测超时从 1.5s 提到 3s；
- 版本探测失败且 signal 未中止时再给一次机会；不存在的命令稳定失败，不会拖长成功路径；
- 含超时错误的缓存标记 `transient`，30 秒后自动重试，不把一次抖动藏 10 分钟；
- 回归验证：连续两次超时仍可跳过，30 秒后恢复列出；`refresh` 能立即恢复。

---

## BUG-09 工具链探测把对象输出当字符串、工作目录/沙箱缺失

**修复：** `95504db fix: 环境工具工具链探测`（2026-11-19）

### 现象

环境工具明明能跑，但工具链结果为空/版本带命令名前缀、在工作区外找不到工具；DSH 版本显示 `unknown`；部分错误被静默吞掉。

### 根因

- DSH shell 的 `stdout/stderr` 是 `{ text, truncated }` 对象，旧代码按字符串拼模板，结果变成 `[object Object]`；
- 探测没有带会话 cwd 与 sandboxPolicy，工具解析和可用性受当前进程环境影响；
- 版本前缀（`git version ...` / `Python ...`）没规范；
- DSH 没有直接暴露版本服务，旧逻辑只读 `DSH_VERSION` 环境变量。

### 修复与不变量

- 兼容字符串与 `{text}` 输出；保留每个命令的错误原因；
- 探测带 `workdir`（会话 cwd）与 `sandboxPolicy`；
- 版本字段去掉重复命令名前缀；
- `detectDshVersion()` 从运行入口向上找 `@deepseek-ai/dsh/package.json`，环境变量优先；
- 回归覆盖对象输出、workdir/sandbox、版本前缀、错误记录。

---

## BUG-10 大会话按 64 条分组下载仍超过 8 MiB

**修复：** `9f8091e fix: 大会话下载超限`（2026-12-07）

### 现象

大会话拉取时报“批量 blob 超过上限”；会话小一点时又正常。问题取决于二进制大小，不是事件数量或会话损坏。

### 根因

下载事件批次/附件索引时只按 `MAX_BATCH_BLOBS`（64 条）切片；64 个较大的 sealed frame/附件密文可能远超服务端 8 MiB 批量响应限制。发送端有按字节预算切分，接收端漏了同样约束。

### 修复与不变量

- 新增 `groupBlobDownloads()` 按编码后实际字节数 + 条数预算分组；
- 单个条目本身就超限时单独成组走单 blob 接口；
- `downloadBlobs()` 遇到旧调用未带大小信息、服务端明确报超限时二分递归重试；
- 回归覆盖大事件/大附件下载；事件批次与附件索引都走同一预算规则。

---

## BUG-11 插件版本矩阵没有采用 `/v2/peers` 存活结果

**修复：** `71953b0 fix: 设备列表未消费peers请求结果`（2026-12-07）

### 现象

插件版本表里出现已经吊销/清空的设备列，或者把只有 Vault 空档案的设备当成活跃设备；服务端 `/v2/peers` 已经能返回在线设备但没有影响矩阵。

### 根因

版本矩阵只读 Vault 里的 `device/profile` 快照；`/v2/peers` 请求结果没有被上层消费。Vault 是历史快照集合，不是当前存活集合；空 profile 会生成幽灵列。

### 修复与不变量

- 抽出 `readPeerDevices()` 并做 10s 缓存；
- 新增 `selectPluginVersionPeers(vault, active)`：`/v2/peers` 可用时它是权威存活集合，不在列表的档案不进矩阵；活跃但无插件快照的设备只计入空设备提示并显示名称；
- 旧服务端无该能力时仍回退 Vault 全量；
- 回归覆盖吊销/空档案/能力缺失。

---

## BUG-12 `note_read` 默认输出把最新笔记重复两次

**修复：** `f7b84a2 fix: 修复 note_read 重复输出最新笔记`（2026-12-20）

### 现象

模型调用默认 `note_read` 时，工具输出里 `latest` 字段已经是完整最新正文，`notes` 数组又放了一份相同内容，token 翻倍且容易让模型误以为有两个版本。

### 根因

笔记 thread 历史和最新条目共用一个 `thread.notes` 列表；旧实现直接返回：

```ts
return { ...thread, versions, notes: history ? thread.notes : [thread.latest] }
```

默认模式 `latest` 和 `notes:[latest]` 同时出现。

### 修复与不变量

- 默认模式只返回 `latest`，不返回 `notes`；
- `history: true` 返回 `latest` + 仅历史版本（不含 latest）；
- [VAULT.md](../sync/VAULT.md) 契约同步更新，`notes-tool.test.mjs` 覆盖单版本/多版本。

---

## BUG-13 工具链默认列表被旧配置完整快照钉死

**修复：** `d255f0f fix: 用增删覆盖跟随工具链默认值`（2026-12-20）

### 现象

代码把默认工具链从 6 项扩到 16 项后，老用户仍然只探测原来的 6 项；点“恢复默认”后，又把当时的 16 项完整列表写进配置，以后新增默认项依然不会生效。

### 根因

旧配置 `toolchainCommands` 是非空数组，`sanitizeCommandList` 把它当完整白名单原样采用；默认列表只对没有配置的新用户有效，且用户增删和版本默认值混在同一个数组里。

### 修复与不变量

- 配置只存相对当前默认的 `toolchainAddedCommands` / `toolchainRemovedCommands`；旧 `toolchainCommands` 仅作 legacy 输入；
- 用旧默认种子（node/npm/pnpm/git/python/uv）推导旧列表的 removed，不能拿当前 16 项反推，否则会把后来新增默认项误标成用户删除；
- 三个数组字段缺失时保持 `undefined`（不能自动变 `[]`），否则无法区分旧配置和用户已清空覆盖；
- 后续新增默认项自动进入未排除它的旧配置；
- 设置页、Host、导入/导出共用同一 resolver；回归覆盖旧 6/8 项、自定义删除/新增、round-trip。

---

## BUG-14 一次 push 炸掉整个元数据缓存（请求雪崩）

**修复：** `770b95a fix: 接入读接口降低同步请求`（2026-12-20，和 P1 读接口接入一起修）
**现场记录：** [BASELINE-2026-12-19.md](0.1.x/BASELINE-2026-12-19.md)、[READ-API-ADOPTION.md](0.1.x/READ-API-ADOPTION.md)

### 现象

单设备、单次同步的实测基线是 **257 次请求 / 83 个选中会话**，70 秒窗口峰值
**109 次/秒**；其中：

- 119 次 manifest 对应 62 个不同会话，59 个成功会话中有 57 个被读取两遍；
- 116 次单 blob GET 对应 59 个不同哈希，其中 57 个被读取两遍；
- 两波请求重复读取合计约 114 次，占总请求 44%；
- manifest + 单 blob 下载占 235/257 请求，约 91%。

看起来像“每个旧子代理的元数据都没缓存”，但实际上不是缓存没写，而是**一次普通 push 把全局缓存清空了**。

### 根因

1. push/拉取完成后需要丢 `remoteInventory`（远端会话摘要列表），代码写的是
   `remoteInventory = undefined`；
2. 下一次读摘要时，旧逻辑用：

   ```ts
   if (remoteInventory?.identity !== identity) {
     remoteMetaCache.clear()
     remoteLastSeq.clear()
   }
   ```

   判断“服务地址/token 是否切换”。但 `remoteInventory` 刚被置空时，可选链结果是
   `undefined`，`undefined !== identity` 恒为真 → 整个 `remoteMetaCache`（以及
   `remoteLastSeq`）被清空；
3. 因此任意一次会话 push 后，下一轮规划/状态查询都无法复用旧子代理的树元数据，
   重新下载 manifest/header blob；同时历史读接口 `/summary`、`/batches` 早已在
   服务端可用，却一直没有接上客户端调用点，放大了请求数和单请求成本。

### 修复与不变量

- `remoteMetaCache` 使用独立的 `remoteMetaIdentity`（服务地址 + token）；
  只有这个身份真的变化时才清空；
- `remoteInventory = undefined`（push 后的摘要失效）不再连带清空元数据缓存；
- 接入 `/summary` + `/batches` 读取 header 引用，批量下载 header blob；
- 合并相同服务地址/token 的并发 `/health` 能力检查；
- 同轮 header 引用补读加局部并发上限 4（不是全局请求限速）；
- 后续 receipt v2 用已验证批次位置按需读取尾部，不再稳定路径拉完整 manifest。

### 结果

缓存命中时单次同步从 **257 次**降到 **10 次以内**；热态手动 run 实测 **6 次**
（engine 5 次 + status 1 次）。这个结论只适用于缓存命中的稳态，不代替完全冷启动
或首次全量推送的请求量。

### 为什么单列

它和 BUG-01 的方向误判是两类问题：BUG-01 让一轮同步**做错方向/多做一轮**，
BUG-14 让一轮同步**重复读对所有会话的元数据**——是缓存身份判定写法把一次正常的
摘要失效放大成全局缓存清空。只看“某会话是否待上传/待下载”完全发现不了，必须看
WAF 请求曲线和单会话重复次数。

---

## 维护约定

- 新增疑难 `fix:` 时优先记录：现象能否稳定复现、是否一轮自愈、哪个不变量被破坏、如何用一个最小场景测出来。
- 如果修复后续被重构/重写，在条目里追加**回归历史**而不是覆盖旧根因；例如 BUG-01 的回执回归。
- 纯打包、图标、样式、测试路径、单行文案修复不收录；可在 `git log --grep='^fix'` 中查。
- 涉及真实会话内容的日志、截图、sessionId 不写进本文；只保留脱敏后的序号/聚合统计和提交信息。
