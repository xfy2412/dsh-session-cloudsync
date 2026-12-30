# 客户端错误规范

> 状态：已实施（2026-12-28，按三层会话状态模型；实施记录见 [STATE-ERROR-CLEANUP](../records/0.1.x/STATE-ERROR-CLEANUP.md)）。
> 约束插件在浏览器、状态条、详情卡片和日志中如何表达同步错误，避免把「网络连不上」说成「租约丢失」这类误导。

## 1. 原则

1. **先分类，再展示**：错误先归入稳定 `kind`，UI 文案由 `kind` 决定，不直接拼底层异常。
2. **状态与原因分开**：`relation / execution / resolution` 决定主状态和可用操作；`error.kind` 只决定原因文案、重试和操作建议。
3. **区分“谁的问题”**：配置 / 网络 / 鉴权 / 租约 / 服务端 / 数据冲突 / 本地状态，分别给不同的动作建议。
4. **可重试性只由分类决定**：自动重试只看 `retryable`，不靠 UI 字符串匹配。
5. **日志保留原文**：UI 给一行结论，日志保留 `kind + 原始 message + HTTP 状态`；原始错误只在 tooltip 和详情卡片技术细节展示。
6. **租约状态不是错误分类**：`lost` 只是“本机当前没有租约”，必须带 `errorKind` 说明原因。
7. **运行时不做旧状态双轨**：插件 Host 与 Client 同包发布；气泡、状态条、详情卡片和 controller 投影只读三层状态与任务表，不再读旧 `session.phase/push/pull/decision/remoteAhead`。

## 2. 同步错误种类（`SyncErrorKind`）

实现入口是 `classifySyncError`（`packages/plugin/src/engine.ts`）；当前 union 共 16 种：

| kind | 触发 | 自动重试 | 含义与动作 |
|---|---|---|---|
| `auth` | HTTP 401 | 否 | 设备 token 无效或已吊销；重新签发 token |
| `forbidden` | HTTP 403 | 否 | 当前 token 无权执行该操作；检查设备角色 |
| `not-found` | HTTP 404 | 否 | 会话/blob 不存在；若服务端版本过旧，提示升级 |
| `lease-held` | HTTP 409，错误码 `lease-held` | 是 | 另一台设备持有全局同步锁；等待对方释放 |
| `diverged` | HTTP 409 `diverged`，或分叉执行失败 | 否 | 本地与远端历史已分叉；按分叉流程处理 |
| `gone` | HTTP 410 | 否 | 远端会话已删除或存档；停止同步，需要时重置 |
| `quota` | HTTP 507 | 是 | 服务端存储配额已满；扩容/清理 |
| `rate-limited` | HTTP 429 | 是（退避） | 请求过于频繁；稍后重试 |
| `server` | HTTP 5xx | 是（退避） | 服务端错误；查看服务端日志 |
| `network` | fetch 失败、超时、DNS、连接错误 | 是（退避） | 无法连接服务端；检查地址/网络/服务端 |
| `crypto` | 可识别的 keyId/口令/盐/解密/哈希错误 | 否 | 同步口令、服务端地址或盐不一致；统一配置 |
| `format` | 会话/批次/seq/manifest 格式错误，或 409 的其他错误码 | 否 | 数据格式不兼容或服务端拒绝；升级/检查日志 |
| `config` | 未配置、缺少 serverUrl/token/passphrase 等 | 否 | 同步未配置完整；打开设置补齐 |
| `attachment` | `AttachmentSyncError`：索引/密文缺失、解密或哈希校验失败、写本地失败 | 是（补齐后） | 附件未同步完成；检查服务端附件并在底栏点「检查附件」 |
| `write-owned` | 官方 DSH 已持有会话写句柄 | 否 | 会话已被 DSH 打开；关闭/切换会话无效，退出并重启 DSH 后等待同步 |
| `unknown` | 未归入以上情形的 HTTP 错误或异常 | 是 | 未分类错误；UI 显示通用「同步需要处理」，原文保留在日志/技术细节 |

### 2.1 服务端 HTTP → kind（当前分类）

```text
400 bad-request      → unknown
401 unauthorized     → auth
403 forbidden        → forbidden
404 not-found        → not-found
409 lease-held       → lease-held
409 diverged         → diverged
409 其他错误码        → format
410 gone             → gone
429 rate-limited     → rate-limited
507 quota            → quota
5xx                  → server
fetch 抛错/超时       → network
```

`reset-pending` 是服务端已有的错误码，但客户端没有单列 `SyncErrorKind`；409 下它按 `format` 处理。
`local-busy`、`unmapped` 也不是 `SyncErrorKind`：它们由规划/会话状态表达，不再作为错误种类。
自动重试由 `ClassifiedSyncError.retryable` 决定，调用方不匹配字符串。

## 3. 三层会话状态与错误的关系

| 层 | 字段 | 用途 | 是否直接是错误 |
|---|---|---|---|
| 计划层 | `relation` | 本地与远端的关系：in-sync / local-ahead / remote-ahead / history-diverged / workspace-unmapped / ... | 否 |
| 执行层 | `execution.phase / outcome / stage` + `execution.error.kind/message` | 这一轮在做什么、结果如何、失败原因 | `outcome` 决定主状态；`error.kind` 只说明原因 |
| 用户决定层 | `resolution` | `resolution.local-only` / `resolution.accept-remote` | 否；local-only 是用户决定，不是错误 |
| 设备租约 | `deviceLease.state / errorKind` | 是否持有全局单写者租约、未持有原因 | 独立租约状态，不复用到会话错误 |
| 整轮最后错误 | `status.lastError.kind/message` | 不属于具体会话的整轮失败原因 | 是；只作整轮摘要 |

### 3.1 关键组合

- **历史分叉**：`relation === 'plan.history-diverged'` + `execution.outcome === 'exec.blocked'`（`error.kind` 通常为 `diverged`）；`resolution` 为空时按分叉处理；`resolution.local-only` 时改为“仅本地”，不再报分叉错误。
- **写入被占用**：`execution.outcome === 'exec.write-owned'`；显示“会话已被 DSH 打开”，不能提示“等待关闭”。
- **未映射**：`relation === 'plan.workspace-unmapped'` 或 `session.unmapped` 条件；不是 `SyncErrorKind`。
- **cwd 待处理**：`session.cwdPending === true`；由会话状态表达，不是 `SyncErrorKind`。
- **附件缺失**：`localMissing > 0` 或 `error.kind === 'attachment'`；详情卡片提供检查附件。
- **部分完成**：`execution.outcome === 'exec.partial'`；显示“已拉取到安全边界，尾部待继续”，不是普通失败。
- **仅本地**：`resolution === 'resolution.local-only'`；详情卡片显示语义说明与恢复/接受远端操作，不显示失败红字。

### 3.2 展示优先级

1. `resolution.local-only`
2. `execution.outcome`（write-owned / blocked / failed / partial / succeeded）
3. `execution.phase === 'exec.running'` + `stage`
4. 无执行结果时按 `relation` 推导等待/准备状态
5. `error.kind` 选择标题、说明和操作；不独自决定主状态

### 3.3 错误 kind 与 UI 条件类型分开

- `SyncErrorKind` 只是错误原因（见 §2）。
- UI/详情卡片条件 `ConditionKind` 可以是：`diverged`、`write-owned`、`unmapped`、`cwd`、`local-only`、`partial`、`attachment` 等；其中只有部分与 `SyncErrorKind` 同名。
- 不能把 `local-only`、`unmapped`、`cwd`、`partial` 新加进 `SyncErrorKind`；它们分别来自 `resolution`、`relation`/`cwdPending`、`outcome`。

## 4. 租约状态

`DeviceLeaseView`：

```ts
state: 'held' | 'foreign' | 'lost' | 'unconfigured'
errorKind?: 'config' | 'network' | 'auth' | 'forbidden' | 'server' | 'unknown'
```

| state | 含义 | UI |
|---|---|---|
| `held` | 本机持有 | 已持有 |
| `foreign` | 另一设备持有 | 另一台设备持有全局同步锁；本机只拉取 |
| `lost` | 本机暂未持有 | **按 `errorKind`**：无法连接服务端 / token 无效 / 服务端错误 / 配置不全 / 租约未知 |
| `unconfigured` | 未配置 | 未配置 |

**禁止**：`state === 'lost'` 且 `errorKind === 'network'` 时显示“租约丢失”。
网络失败时租约只是“没拿到”，不是“丢了”。

## 5. 展示面

| 位置 | 内容 | 规则 |
|---|---|---|
| 顶部气泡标题 | 整体状态 | 使用当前任务模式的标题词（见 [OPERATIONS](../guides/OPERATIONS.md)） |
| 气泡副标题 | 一行原因 | 租约/网络/分叉按 kind 文案；不拼原始异常 |
| 气泡整轮错误摘要 | `kind` 文案 + 重试次数 | 仅当 `status.lastError` 未被任何会话行错误覆盖时显示；原始 message 放 `title`/tooltip；不再使用旧 `.dssync-error` 原始消息红色条 |
| 会话行卡片 | 标题、阶段、进度/状态 | 不显示错误原文和处理方法/按钮；点击行打开详情卡片 |
| 会话详情卡片 | 人类说明、关键数据、推荐操作、原始错误技术细节 | 条件由三层状态推导；按 kind 给人类说明；分叉/仅本地/write-owned/cwd/附件各有对应操作 |
| 会话状态条 | 本会话方向与原因 | 不显示全局租约错误；显示会话级 blocked/diverged |
| 设置页状态卡 | 可达/鉴权/版本 | 用探测结果，不复用同步错误 |
| Toast | 用户主动操作的即时结果 | 简短；失败带原因 |
| 日志 | `kind: message (status/code)` | 保留原文 |

### 5.1 人类说明

`kind` 到 UI 文案的映射必须集中维护，至少覆盖 §2 的全部 16 种错误和 `unmapped/cwd/local-only/write-owned` 等状态条件：

- 已知 `kind` 的主文案使用人类说明，不直接显示原始 `message`；
- `unknown` 主文案固定“同步需要处理”，原始 `message` 只出现在 tooltip/技术细节；
- 原始错误保留在技术细节、日志和错误行的 `title`/tooltip 中；
- 客户端不能用 `message.indexOf(...)` 或正则作为主分类逻辑；分类必须来自 `relation / outcome / kind / resolution` 等结构化字段。

## 6. 落地清单

- [x] 服务端错误码已经稳定（`bad-request`/`unauthorized`/`diverged`/`lease-held`/`reset-pending`/`gone`/`quota`/`rate-limited`）；
- [x] `classifySyncError` 作为唯一 HTTP/异常分类入口；
- [x] `DeviceLeaseView.errorKind`：租约失败时写入分类；
- [x] 客户端租约文案改用统一 helper（气泡、底栏、详情行）；
- [x] 按三层模型统一客户端 `ConditionKind` / `detailCondition*` / bubble-view 条件推导，移除 message 字符串分类；
- [x] controller 异常捕获和 `executionOf` 稳定保留 `kind`（`diverged` 不落回 `unknown`）；
- [x] 删除旧 `.dssync-error` 原始错误条与重复租约条，保留规范整轮错误摘要；
- [x] 清理 `SessionDetailCardLegacy`、`sessionPhase` 旧式抽象、`statusTasks` 旧回退；
- [x] 清理后端任务模式之前的旧 `SyncDirectionStatus/live/stableViews` 兼容路径；
- [x] 补齐错误/状态组合测试与 MCP 页面回归；
- [x] 更新 `OPERATIONS.md` 的气泡/详情卡片展示说明；
- [x] `reset-pending` 仍按 `format` 处理，不新增 `SyncErrorKind`。

实施结果见 [STATE-ERROR-CLEANUP §7](../records/0.1.x/STATE-ERROR-CLEANUP.md)。
