# 三层会话状态与错误清理计划

> 状态：已实施，2026-12-28。
> 范围：插件客户端与 `packages/plugin/src` 的状态投影/错误展示；不改服务端协议、不改数据加密格式。
> 边界：插件 Host 与 Client 同一个包发布，只支持“前后端同版本运行”，不为旧版 Host/Client 同时在线保留运行时双轨状态。

## 1. 已确认的决策

1. **继续使用手写 client 分块**：不迁移到 DSH 的 `tsdown.client.ts` 打包器。
2. **保留旧 DSH 宿主的加载兼容**：
   - `engines.dsh` 继续支持 `>=0.2.1-rc.1 <0.4.0-0`；
   - 入口继续用 `deps` 预登记 + `require.async` 加载分块；
   - 分块之间的依赖继续由入口按拓扑序组装 `imports`，不使用 0.2.3 才有的同步兄弟 `require`；
   - `client-hmr` watcher 继续保留，用来给手写分块 stamp 入口。
3. **业务状态不保留旧兼容层**：前端和后端一起清理旧 `status.sessions` push/pull 路径、旧式 phase 抽象、旧详情卡片/旧错误条等死代码和回退分支。
4. **保留规范化的整轮错误摘要**：仅在整轮 `status.lastError` 没有对应的会话行错误时显示；显示 `kind` 文案 + 重试次数，不显示原始 message（原始错误放 `title`/tooltip 和详情卡技术细节）。
5. **持久化状态不是前后端协议兼容层**：既有 `state.json` 中的用户决定/阻塞/未映射等记录仍应能读取；字段重命名或格式迁移另行单独验证，不在这次清理中静默丢弃用户状态。

## 2. 三层会话同步模型

| 层 | 字段 | 回答的问题 | 是否直接是错误 |
|---|---|---|---|
| 计划层 | `relation` | 本地与远端是什么关系 | 否；`plan.history-diverged` 是分叉条件，不是 error kind |
| 执行层 | `execution.phase / outcome / stage` + `execution.error.kind/message` | 这一轮正在做什么、结果如何 | `outcome` 决定主状态；`error.kind` 只说明原因 |
| 用户决定层 | `resolution` | 用户是否选择了仅本地继续/接受远端 | 否；`resolution.local-only` 是决定，不是错误 |
| 设备租约 | `deviceLease.state / errorKind` | 另一台设备是否持锁，或本机为何没拿到租约 | 独立租约状态，不能复用到会话错误上 |
| 整轮最后错误 | `status.lastError.kind/message` | 整轮失败的最后原因 | 是；只作整轮摘要 |

### 2.1 展示优先级

1. `resolution.local-only`：显示“仅本地”，不显示分叉错误或失败；提供恢复同步/接受远端入口（在详情卡片）。
2. `execution.outcome`：
   - `exec.write-owned` → “会话已被 DSH 打开”，说明关闭/切换无效、需退出并重启 DSH；
   - `exec.blocked` + `plan.history-diverged` → “历史分叉”；
   - `exec.blocked` / `exec.failed` → 对应错误摘要；
   - `exec.partial` → “已拉取到安全边界，尾部待继续”；
   - `exec.succeeded` → “已完成”。
3. `execution.phase === 'exec.running'` 且有 `stage`：用阶段文案。
4. 没有执行结果时按 `relation` 推导等待/准备状态。
5. `error.kind` 只选择标题、人类说明、重试与操作，不独自决定主状态。

### 2.2 条件类型与错误类型分开

- `SyncErrorKind`（原因）：
  `auth / forbidden / not-found / lease-held / diverged / gone / quota / rate-limited / server / network / crypto / format / config / attachment / write-owned / unknown`
- 条件/状态类型（UI/Condition，不放进 `SyncErrorKind`）：
  `diverged`（可由 `plan.history-diverged` + `exec.blocked` 推导）、`write-owned`、`unmapped`、`cwd`、`local-only`、`partial`、`done`。
- `unmapped`、`cwd` 来自规划/会话条件与 `cwdPending`；`local-only` 来自 `resolution`；`partial` 来自 `outcome`。
- `unknown` 的 UI 文案固定为“同步需要处理”，原始错误只在技术细节/tooltip，不直接拼到主说明。

## 3. 展示面规则

| 位置 | 显示内容 | 规则 |
|---|---|---|
| 气泡标题 | 整体状态 | 失败 / 需要处理 / 只读同步 / 正在同步 / 等待处理 / 同步完成 |
| 气泡副标题 | 一行原因 | 按租约、整轮错误或任务的 kind 文案；不拼原始异常 |
| 气泡整轮错误摘要 | `kind` 文案 + 重试次数 | 仅 `lastError` 未被任何会话行覆盖时显示；原始 message 放 tooltip；使用新样式，不再使用旧 `.dssync-error` 原始消息条 |
| 气泡会话行 | 标题、阶段、进度/状态 | 不显示错误原文、不显示处理方法/按钮；点击行打开详情卡片 |
| 详情卡片 | 人类说明、关键数据、推荐操作、原始错误技术细节 | 条件由三层状态推导；按 kind 给说明；分叉/write-owned/仅本地/cwd 等有对应操作 |
| 设备租约 | 头部标题/副标题 | `foreign` 说“另一台设备持有全局同步锁”；`lost` 按 `errorKind` 区分网络/鉴权/服务端/配置 |
| Toast | 用户操作即时结果 | 简短，失败带分类原因 |
| 日志 | `kind: message (status/code)` | 保留原始信息 |

## 4. 当前代码盘点

### 4.1 已确认不存在的地方

`packages/plugin/client` 中已没有直接读取旧字段：

- `session.phase`、`session.push`、`session.pull`
- `session.remoteAhead`、`session.unmapped`、`session.decision`、`session.blocked`
- 旧 `status.sessions` 的 push/pull 双轨分支

### 4.2 前端已清理

- `client.bubble.js`：删除旧 `.dssync-error` 原始错误条与重复租约条；整轮错误改为新样式摘要（`kind` 标题 + 重试次数，原始 message 只在 tooltip），仅在会话行错误未覆盖时显示。
- `client.bubble-view.js`：
  - `waitingStageOf` 与 `issueFromState` 全部改用 `relation/execution/resolution/kind` 结构化字段，删除 message `indexOf`/regex 分类；
  - 新增 `partial` 阶段（尾部待继续）；`issue.actions` 已删除；
  - 修正顶部注释：任务行来自 `status.run.tasks`，条件补充读取会话新字段。
- `client.helpers.js`：
  - 新增统一的 `conditionOf` / `conditionTitleOf` / `conditionExplainOf`（16 种 `SyncErrorKind` + UI 条件），`unknown` 文案固定，不拼原始异常；
  - 删除 `sessionPhase()` 旧式抽象和 `statusTasks()` 的旧回退；
  - `statusDot` 只读任务表与会话新状态字段。
- `client.detail.js`：
  - 删除未注册的 `SessionDetailCardLegacy`；
  - `detailCondition*` 统一委托 helpers；删除 message regex 兜底；
  - 内容按人类说明 + 技术细节呈现，原始错误只在技术细节/复制诊断/tooltip。
- `client.bar.js`：`view.blocked` 读取 `/session-status` 的新 `SessionSyncView` 字段，不是旧 `status.sessions[].blocked`；本轮保持不动。
- `client.index.js`：订阅刷新键继续使用新 `relation/execution` 字段，无旧字段回退。

### 4.3 后端已清理

- `controller.ts` 已删除任务模式前的 `SyncDirectionStatus`、`SyncDirectionPhase`、`live`、`stableViews`、`sessions`、`PlannedSyncSession`、旧 push/pull `run()` 分支、`updateProgress`、`seedList`、`reconcileLocal`、`beginBackfill/endBackfill/recordBackfill`、`collectPush/collectPull` 及旧视图转换函数；生产与测试唯一走任务模式。
- `SyncControllerOptions.tasks` 现为必填；`snapshot().run.tasks` 始终来自当前任务表。
- `controller.executionOf`：异常捕获保留 `kind: classified.kind`；`exec.write-owned` 与 `plan.history-diverged` 稳定投影为对应错误分类，不落回 `unknown`。
- 任务结果新增 `cwdNonPortable` / `workspaceKey`，由 controller 合并到既有 `cwdPending` / `unmapped` 持久状态；成功任务清理该会话的 blocked/决定。`blockedDecisions` 等既有 `state.json` 字段仍按原格式读写。
- `status.ts`：保留新 `SyncSessionStatus/SyncTaskView` 投影，删除对已移除旧类型的注释引用。
- 测试已从旧 push/pull 用例改写为任务模式用例，保留校验顺序、进度、退避、分叉、用户决定、pending、cwd/unmapped 持久化等覆盖。

## 5. 实施顺序（已执行）

1. **设计文档定稿**：本计划 + 更新 `docs/architecture/ERRORS.md`；实现完成后同步更新 `docs/guides/OPERATIONS.md` 与 `FILE-SPLIT.md` 的当前状态。
2. **统一错误/条件映射**：让客户端和后端只依赖结构化字段；删除 message regex/`indexOf` 分类；`unknown` 不把原始 error 当主文案。
3. **清理气泡展示**：移除旧 `.dssync-error` 原始条和重复租约条；保留单行规范整轮错误摘要；会话行只保留状态/进度。
4. **清理详情卡与旧组件**：删除 `SessionDetailCardLegacy` 和重复 title/explain 映射；分叉/仅本地/write-owned/unmapped/cwd/unknown 全部由三层状态推导。
5. **清理前端 helper**：删除 `sessionPhase` 旧式抽象与 `statusTasks` 旧回退；`statusDot` 只读新状态/任务模型。
6. **清理后端旧路径**：删除未被生产路径使用的 legacy run/session 分支和私有旧类型；保留持久化状态读取/迁移所需字段。
7. **全量验证**：
   - `typecheck:plugin`、`test:plugin`、`test:integration`、客户端 `node --check`；
   - 旧 DSH 宿主加载测试（`client-chunks.test.mjs`、`client-open-guard.test.mjs` 双模式）保持通过；
   - HMR：`tests/client-hmr.test.mjs` + dev:panel 观察分块变化自动 reload；
   - MCP fresh 窗口手动核对：气泡无旧红色条、分叉/写入占用/仅本地详情卡片和全局摘要去重。

## 6. 持久化边界（已确认）

- 持久化状态文件中的旧字段名是否要重命名/迁移，需单独看 `state.json` 的实际内容和升级路径；没有迁移方案时不删除已有用户状态读取。
- 本次不重命名 `blockedDecisions` / `action: 'ignore'`，也不批量迁移 `state.json`；它们是当前仍生效的用户状态。旧 receipt 的可选字段由现有解析器继续读取。

## 7. 实施结果（2026-12-28）

- 控制器：约 1500 行缩到 929 行，净减约 570 行旧 push/pull/回退路径及重复视图转换；只保留任务模式、持久状态和用户决定。
- 前端：统一错误/条件文案到 `client.helpers.js`；气泡无旧红色错误条、无行内处理按钮，详情卡片无旧组件；`unknown` 主说明不再直接显示原始 message。
- 文档：`docs/architecture/ERRORS.md` 标记已实施，本计划记录清理结果，`docs/guides/OPERATIONS.md` 同步气泡/详情展示规则。
- 自动化：`typecheck:plugin`、`test:plugin`（274 项）、`test:integration`（35 项）、`tests/client-hmr.test.mjs`（2 项）与客户端全部 `node --check` 通过。
- 页面回归：MCP fresh 页面加载新分块后，原「同步失败」行只显示会话/阶段与计数，旧 `.dssync-error` 原始消息条消失；点击分叉行打开新详情卡片，显示「历史分叉」、人类说明、技术细节与操作按钮。旧样式规则已从页面样式表消失，新 `.dssync-round-error` 规则存在。
