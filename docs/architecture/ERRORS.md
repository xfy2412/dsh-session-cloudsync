# 客户端错误规范

> 状态：已实现（2026-12-19 按插件 0.1.8 核对）。约束插件在浏览器/状态条/日志中如何表达同步错误，
> 避免把「网络连不上」说成「租约丢失」这类误导。

## 1. 原则

1. **先分类，再展示**：错误先归入稳定 `kind`，UI 文案由 `kind` 决定，不直接拼底层异常。
2. **区分"谁的问题"**：配置 / 网络 / 鉴权 / 租约 / 服务端 / 数据冲突 / 本地状态，
   分别给不同的动作建议。
3. **可重试性只由分类决定**：自动重试只看 `retryable`，不靠字符串匹配。
4. **日志保留原文**：UI 给一行结论，日志保留 `kind + 原始 message + HTTP 状态`。
5. **租约状态不是错误分类**：`lost` 只是"本机当前没有租约"，必须带 `errorKind` 说明原因。

## 2. 同步错误种类（`SyncErrorKind`）

实现入口是 `classifySyncError`（`packages/plugin/src/engine.ts`）：

| kind | 触发 | 自动重试 | 含义与动作 |
|---|---|---|---|
| `auth` | HTTP 401 | 否 | 设备 token 无效或已吊销；重新签发 token |
| `forbidden` | HTTP 403 | 否 | 当前 token 无权执行该操作；检查设备角色 |
| `not-found` | HTTP 404 | 否 | 会话/blob 不存在；若服务端版本过旧，提示升级 |
| `lease-held` | HTTP 409，错误码 `lease-held` | 是 | 另一台设备持有全局同步锁；等待对方释放 |
| `diverged` | HTTP 409 `diverged`，或可识别的分叉消息 | 否 | 本地与远端历史已分叉；按分叉流程处理 |
| `gone` | HTTP 410 | 否 | 远端会话已删除或存档；停止同步，需要时重置 |
| `quota` | HTTP 507 | 是 | 服务端存储配额已满；扩容/清理 |
| `rate-limited` | HTTP 429 | 是（退避） | 请求过于频繁；稍后重试 |
| `server` | HTTP 5xx | 是（退避） | 服务端错误；查看服务端日志 |
| `network` | fetch 失败、超时、DNS、连接错误 | 是（退避） | 无法连接服务端；检查地址/网络/服务端 |
| `crypto` | 可识别的 keyId/口令/盐/解密/哈希错误 | 否 | 同步口令、服务端地址或盐不一致；统一配置 |
| `format` | 会话/批次/seq/manifest 格式错误，或 409 的其他错误码 | 否 | 数据格式不兼容或服务端拒绝；升级/检查日志 |
| `config` | 未配置、缺少 serverUrl/token/passphrase 等 | 否 | 同步未配置完整；打开设置补齐 |
| `attachment` | `AttachmentSyncError`：索引/密文缺失、解密或哈希校验失败、写本地失败 | 是（补齐后） | 附件未同步完成；检查服务端附件并在底栏点「检查附件」 |
| `unknown` | 未归入以上情形的 HTTP 错误或异常 | 是 | 未分类错误；保留原文日志并重试 |

### 2.1 服务端 HTTP → kind（当前实现）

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

`reset-pending` 是服务端已有的错误码，但当前客户端没有单列 `SyncErrorKind`；409 下它按 `format` 处理。
`local-busy`、`unmapped` 也不是 `SyncErrorKind`：它们由规划/会话状态表达，不再作为错误种类。
自动重试由 `ClassifiedSyncError.retryable` 决定，调用方不匹配字符串。

## 3. 租约状态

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

**禁止**：`state === 'lost'` 且 `errorKind === 'network'` 时显示"租约丢失"。
网络失败时租约只是"没拿到"，不是"丢了"。

## 4. 展示面

| 位置 | 内容 | 规则 |
|---|---|---|
| 顶部气泡标题 | 状态 | 使用当前任务模式的标题词（见 [OPERATIONS](../guides/OPERATIONS.md)） |
| 气泡副标题 | 一行原因 | 租约/网络/分叉按 kind 文案；不拼原始异常 |
| 气泡错误行 | `kind` 文案 + 重试次数 | 原始错误放 title/tooltip |
| 会话状态条 | 本会话方向与原因 | 不显示全局租约错误；显示会话级 blocked/diverged |
| 设置页状态卡 | 可达/鉴权/版本 | 用探测结果，不复用同步错误 |
| Toast | 用户主动操作的即时结果 | 简短；失败带原因 |
| 日志 | `kind: message (status/code)` | 保留原文 |

## 5. 落地清单

- [x] 服务端错误码已经稳定（`bad-request`/`unauthorized`/`diverged`/`lease-held`/`reset-pending`/`gone`/`quota`/`rate-limited`）；
- [x] `classifySyncError` 作为唯一 HTTP/异常分类入口；
- [x] `DeviceLeaseView.errorKind`：租约失败时写入分类；
- [x] 客户端租约文案改用统一 helper（气泡、底栏、详情行）；
- [x] `reset-pending` 服务端错误码已实现；
- [ ] 客户端没有为 `reset-pending` 单列 kind，当前归入 `format`；
- [x] 状态条不再把全局租约错误当成会话错误。
