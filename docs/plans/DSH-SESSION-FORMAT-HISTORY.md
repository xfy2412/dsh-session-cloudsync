# DSH `formatVersion` 升级史与云同步影响

> 调研日期：2026-12-29。事实来源：本地 `D:\git-repo\deepseek-harness`（0.4.0-rc.1，HEAD `a27af8b272`）的持久化规则、历史格式文档、迁移包与提交记录。本文只记录影响云同步设计的 DSH 事实与推论，不修改 DSH。

## 结论

1. `SessionHeader.version`（`SESSION_FORMAT_VERSION`，当前为 4）是**日志写入格式/表示的代际**，会随 DSH 对已发布日志的代际升级而改变。
2. DSH 的格式迁移保持逻辑会话不变：`id` 与 `createdAt` 保留；迁移会改写 header 的 `version`（V3 还会改预设标识），并改写事件、序号引用、载荷结构与事件数量。读取旧格式是内存迁移；写打开时会把当前代际发布为同一会话目录下的新 generation 文件。
3. 因此 `formatVersion` **不属于**云同步层的会话生命周期身份。当前云同步把 `createdAt + formatVersion` 当作生命周期不变量（见下节），会让 DSH 的格式升级表现为“历史分叉”，这是错误归类。
4. 但也不能简单忽略 `formatVersion`：新旧代际的事件数量、序号、载荷和 header 都可能不同，旧 DSH 也拒绝更新代际。云同步需要把 `formatVersion` 作为**强于兼容代的日志表示升级因素**单独设计升级/分支流程；短期至少应把它从身份/决定绑定中移除，并用独立的显式状态拦截未实现的格式升级，而不是误报分叉或自动重传。

## DSH 历代 `SESSION_FORMAT_VERSION`

| 代 | 证据/时间 | 升级原因与主要变化 | 迁移特征 |
|---|---|---|---|
| V0 | `dsh-v0.1.2-rc.1` | 首个已发布预发布格式；无迁移前身 | 旧版 DSH 无受支持的迁移链，遇到不同版本拒绝 |
| V1 | PR #3349；提交 `d1521ea783`（2026-08-31） | 建立已发布格式迁移机制；日志结构保持近恒等，仅把版本从 0 升到 1，并做 V0 已接受的有限旧格式规范化（如 `steering/message`→`user/message`、`compact/*`→`compaction/*`、旧 id/包装补齐等） | **故意做成近恒等边**，先演练不可变后继代际的发布流程；不改变主要逻辑内容 |
| V2 | `dsh-v0.1.3-alpha.2`；提交 `f99b06eaed`（2026-09-01） | 把顶层 `assistant/chunk` 流嵌入 `assistant/message`，为无消息终态的尝试引入 `assistant/attempt`，移除消息上的 chunk 引用，重映射所有受影响的序号引用；修复有限旧恢复模式（goal 来源拆分、缺失的 interrupted turn end） | **改变事件数量/序号**；必须通过 V1→V2 有状态 Stage 折叠 |
| V3 | PR #4320；提交 `f7a6221158`（2026-09-06） | 系统提示词从请求头提升为消息历史中的 `system/message` 头节点；PTC 事件与插件归属/预设标识更名（`tools-ptc`/`ptc`）；surface `surfaceOp` 引用改规范名；部分请求头和工具错误规范化 | **插入系统事件、重映射本地引用与继承切点**，事件数量可变 |
| V4 | 提交 `669b724a78`（2026-09-16）；当前 0.4.0-rc.1 仍为 4；发布记录证据 `dsh-v0.2.0-rc.2` | 一等 tool 角色结果（`tool/result` 改为 tool 消息）；生产者拥有的 source 取代旧 plugin wrapper；developer 消息、工具 schema 绑定、forked turn end；补齐父会话子代理目录事实；多个事件根 schema 变化 | V3→V4 相邻迁移，改写事件结构、角色、source 并补齐目录；旧 V3 读取器拒绝 V4 |

说明：

- 普通新增事件**不自动升格式**，依靠逐事件 `ignorable` 标记与已知事件集；只有既有判别信息无法阻止不安全解释时才升版本（见 `docs/cookbook/adding-a-session-format-version.zh.md`、`.agents/notes/implemented/architecture/2026-08-10-session-log-version-mechanism.zh.md`）。
- V1 没有独立的发布 tag 证据；历史格式参考把它绑定到 PR #3349。其余版本的发布证据见 `docs/persistence-changes/historical-formats/README.zh.md` 与 `docs/session-format-status.zh.md`。
- 同一个整数版本内也允许经兼容性评审的 schema 演进，所以“版本未变”不等于格式字节永远相同；不能把 `formatVersion` 当作每个事件形状的完整指纹。

## DSH 在升级时怎么处理

依据 `docs/session-format-status.zh.md`、`.agents/notes/implemented/architecture/2026-08-10-session-log-version-mechanism.zh.md`、`.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.zh.md` 和 `docs/cookbook/adding-a-session-format-version.zh.md`：

1. **版本方向分读/写处理**
   - 比当前读取器旧：事件正文操作先在内存执行完整相邻迁移链，得到当前逻辑表示；仅读不写盘。
   - 比当前读取器新：抛 `SessionFormatUnsupportedError`（带原日志路径），明确提示升级方向，不当作损坏；旧读取器没有降级保证。
   - 同版本：走当前格式快路径。
2. **仅头部操作不迁移**
   - `list`/`stat` 等只读 header 时返回规范文件名中数值最高的 generation 的 descriptor，不打开正文、不发布后继文件。
3. **写打开时发布当前代际后继**
   - 解析旧代际时创建同目录的新文件（`session.vN.jsonl[.zstd]`），只发布最终 current target；中间代只在内存存在。
   - 源文件路径、字节、inode 保持不变；不覆盖/删除已提交代际；运行时之后选择最高规范 generation，低代际不是自动 fallback，也不承诺旧 runtime 能降级。
   - 之后 append 写到新的当前代际文件。
4. **迁移保持逻辑身份**
   - 各相邻迁移的 `migrateHeader` 都是 `{ ...header, version: next }` 形式；V2→V3 另把预设标识 `code` 改为 `ptc`，但保留 `id`、`createdAt`、`isSeeded`、`delegationDepth` 以及已接纳的可选 `cwd`/`parentSession`/`origin`。
   - DSH 的子会话目录迁移校验也明确以 `header.id`、`createdAt`、`parentSession`、`origin`、`cwd` 等语义字段检查源未变，**没有把 `version` 作为会话身份**。
5. **升级只单向可行**
   - 新 DSH 能读取并迁移旧格式；旧 DSH 读到更高版本会拒绝。跨设备混合 DSH 版本时，已由新版写过的会话不能安全交给只支持旧格式的设备。

## 对 dsh-session-cloudsync 当前实现的影响

当前同步层把 `formatVersion` 当作生命周期身份的一部分：

- `packages/plugin/src/sync-plan.ts`：远端 `createdAt` 或 `formatVersion` 与本地 header 不同即 `blocked` / `plan.history-diverged` / 错误“生命周期或格式代际不一致”。
- `packages/plugin/src/engine.ts`：追加前再次比较 `current.createdAt` / `current.formatVersion`，不同即要求重新同步。
- `packages/plugin/src/controller.ts`：`blocked` / `blockedDecisions` 以 `(sessionId, createdAt, formatVersion)` 绑定；`status.ts`、`host-api.ts`、`replace.ts`、客户端弹窗/恢复按钮也携带这两个字段。
- 服务端 manifest/header 与 `sessions.format_version` 保存的是实际的 DSH 日志格式；manifest 比较当前也按 header 内容判断分叉。

因此 DSH 把既有会话从 V3 迁移为 V4 时（DSH 尚未到 V5，但机制已成立），同一逻辑会话的 `id`、`createdAt` 不变而 `version` 改变；云同步会将其判为 `history-diverged` 并阻断，不会自动更新远端，更不应该要求用户把它当作新会话重传。

## 需要修改的方向（设计约束，尚未实现）

1. **身份与表示分离**
   - 逻辑会话身份：`sessionId + createdAt`（DSH 跨格式迁移保持的两项）。
   - 日志表示代际：`SessionHeader.version`（DSH `formatVersion`），只表示该逻辑会话当前采用的日志格式 generation；它必须在 manifest/header 里保留，但不能参与“是不是同一会话”的判断或 blocked 决定的绑定。
   - 兼容代：我们设计的 `compatEpoch`/`requiredFormat`，解决同一 DSH 日志代际内的新事件兼容；与 DSH `formatVersion` 也不是同一维度。
2. **移除生命周期判定中的 `formatVersion`**
   - `sync-plan`、`engine` 的追加前检查不再因同 `id + createdAt` 的 formatVersion 不同而判 `history-diverged`。
   - `controller` 的 blocked/decision、Host API 的 resolveBlocked、状态展示/恢复操作不再要求 `formatVersion` 作为生命周期键；必要时随任务/状态附带显示，但不用于身份匹配。
   - `replace` 重建脚本仍需要目标格式版本等真实写入元数据；需逐项区分“重建所需的数据字段”与“生命周期匹配键”，不能机械删除。
   - 旧状态文件/旧客户端 Blocked 记录的兼容迁移需要单独处理。
3. **格式升级不是普通 append，必须单独建模**
   - 迁移可能改变事件数量、序号、引用、载荷与 header；同一逻辑会话的旧、新 DSH 日志不能当作一条 append-only 链直接续写。
   - 服务端应把逻辑会话的日志表示按格式 generation 处理（至少记录当前/历史格式以及哪一代可读）；一个设备把本地会话迁移成新格式后，需要明确的“格式升级/重新基线”流程而不是普通 append 或伪造新 `sessionId`。
   - 兼容性上，`formatVersion` 是比 `compatEpoch` 更强的单向升级：新 DSH 可读/迁移旧代；旧 DSH 拒绝新代。若服务端要同时服务不同 DSH 格式，必须按客户端可读的日志格式做与 `compatEpoch` 类似但独立的可见性门控，或者明确要求会话升级后旧设备停用该会话。
   - 在格式升级同步流程实现前，短期安全行为应是**独立、明确的“DSH 日志格式升级待处理/不受支持”状态**（可以 fail-closed），而不是 `history-diverged`，也不是静默当作同一条 append-only 日志续写。

## 下一步需要拍板

- 格式 generation 是保留旧代供旧 DSH 继续读写（分支），还是升级后旧格式只保留历史快照、旧设备不再同步该会话；
- 新 DSH 只读旧会话时是否保持远端旧代际不动；首次写入触发升级时如何取得全局写租约、如何上传新的完整基线；
- 服务端/云同步的接口是否增加 `formatVersion` 兼容查询（与 `compatEpoch` 分开）以及升级后的世代选择规则；
- 移除生命周期 `formatVersion` 后，blocked/decision、旧状态迁移、replace 脚本应保留哪些字段；是否需要保留 `formatVersion` 仅作诊断。
