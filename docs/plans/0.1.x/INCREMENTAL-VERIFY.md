# 0.1.x 增量前缀校验

> 状态：设计稿，2026-12-20；2026-12-30 文档刷新：插件侧 receipt v2 与尾部批次读取已随 plugin 0.1.9 发布（0.1.9 同时包含会话状态分层/hold 修复）；`/chain`、`/chain-digests` 尚未实现，全量校验暂时回退完整 manifest。
> 范围：只新增服务端读取能力和客户端 receipt v2，不升协议、不改现有 manifest 默认形状；旧插件继续走完整 manifest/全前缀校验。
> 关联：[REQUEST-BUDGET](REQUEST-BUDGET.md)、[PROTOCOL](../../architecture/PROTOCOL.md)。

## 1. 问题

当前在远端会话存在时，push/pull 通常会：

1. 读取完整 manifest，拿到全部批次引用；
2. 校验本地事件与远端帧的共享前缀；
3. 只有哈希不等或尾部跨批时才下载批次。

对大会话，这会重复读取整个 manifest 并重算全前缀。需要把 receipt 变成信任锚点，只在锚点失效或有必要时做全量校验。

## 2. receipt v2

在现有 receipt 字段（远端末序号、远端 head、本地大小/版本、格式版本等）基础上增加：

```json
{
  "receiptVersion": 2,
  "verifiedThroughSeq": 69586,
  "verifiedThroughBatchIndex": 312,
  "remoteBatchCount": 1510,
  "remoteAttachmentCount": 58,
  "checkedAt": 1794728311532
}
```

- `verifiedThroughSeq`：本机曾完整校验到的本地末序号；
- `verifiedThroughBatchIndex`：该序号所在帧的下标，供 `/batches?from=` 直接续读；
- `remoteBatchCount`：当时远端帧数，用于和 summary 的批次数量直接比对；
- `remoteAttachmentCount`：可选，上一次完整附件检查确认的服务器去重附件数量；
  只保存数量，不保存附件 ID；
- `checkedAt`：沿用现有 receipt 写入时间，不再新增同义的 `verifiedAt`；
- receipt 的版本、锚点和本地写入状态必须一起持久化；只校验通过后才能更新。

## 3. 稳态路径

1. 从 changes/summary 拿到会话的新 `lastSeq`、`headChainHash`、`batchCount`；
2. `headChainHash` 与 receipt 相同，说明远端没变：不校验、不拉 manifest；
3. 变化时只取 `from = verifiedThroughBatchIndex` 所在帧到头的批次引用（`/batches?from=…`），校验重叠帧和新增帧；
4. 校验通过后更新 receipt；失败则阻塞并按既有对账/冲突路径处理。

只有客户端确实需要做完整校验/导入时才读取完整 manifest；常规同步路径不读。

## 4. 全量校验的触发条件

- 没有 receipt（新机、旧状态、手工拷入的会话）；
- `formatVersion`、`createdAt`、`workspaceKey` 与远端不一致（`workspaceKey` 在 0.1.x 仍存在）；
- 本地文件变小，或本地末序号小于 `verifiedThroughSeq`（被截断/重写）；
- `replace` 发生后 receipt 作废；
- 游标过期退回快照时，对本地存在但没有可信 receipt 的会话做一次；
- 用户显式要求校验完整性；
- 服务端/客户端检测到链格式或批次边界异常，继续使用 receipt 不安全时。

全量校验不依赖完整 manifest。服务端提供只读端点：

```text
GET /v2/sessions/:id/chain?from=<index>&limit=<n>
→ [{ "index": 1, "seqFrom": 0, "seqTo": 43 }, …]

GET /v2/sessions/:id/chain-digests?block=64&fromBlock=0
→ [{ "first": 1, "last": 64, "digest": "…" }, …]
```

- 客户端按边界本地重算帧哈希，再与服务端分块摘要比对；
- `digest = sha256(stableStringify([[seqFrom, seqTo, chainHash], …]))`，块内按帧序；
- 摘要一致即可跳过该段密文；不一致再取该块的 `chain` 明细和批次密文逐事件比对；
- 先落 `/chain`，再补 `/chain-digests`；两者语义一致，客户端不需要改变判定逻辑。

## 5. receipt 作废

`replace`、生命周期变化（`createdAt` 变）、本地文件缩小、格式版本变化、游标过期后的全量校验，都必须清除或重写 receipt，避免用旧锚点跳过校验。

## 6. 兼容与容量

- 新端点和 receipt 字段都由 capability 门控（暂称 `incremental-verify`）；服务端没有该能力时，客户端继续用现有完整 manifest/全前缀路径；
- 不修改 `/v2/sessions/:id/manifest` 的现有默认形状，不要求旧客户端理解 receipt v2；
- `/chain` 与 `/chain-digests` 只返回链边界或摘要，不返回批次密文；客户端仍需按需下载 blob；
- 分块摘要块大小（暂定 64）和哈希输入是否包含 `index` 待实现时实测确认；
- 旧 manifest 端点保留给旧客户端和显式全量校验；0.1.x 不启用 manifest 默认 head-only。

## 7. 实施顺序

1. 服务端 `/v2/sessions/:id/chain` 与 `/chain-digests`，沿用现有鉴权和会话读取路径；
2. 插件 receipt v2 持久化、锚点命中跳过校验、增量批次校验；
3. 全量校验触发条件和 receipt 作废；
4. 与 changes 消费/快照回退衔接；
5. 覆盖无变化、只追加新帧、本地截断/改写、`replace`、生命周期变化、旧服务端回退等测试。

## 8. 当前实现状态

- `SyncReceipt`、`state.json` 解析已经支持 `receiptVersion`、`verifiedThroughSeq`、
  `verifiedThroughBatchIndex`、`remoteBatchCount`；旧 receipt 缺失这些字段时按 v1 读取；
- 插件在 receipt 完整、且本地末序号不早于已验证位置时，用 `/summary` + 从已验证帧
  开始的 `/batches` 尾部页构建远端视图，不再拉取完整 manifest；
- 远端 head 与 receipt 相同、批次数量也相同时跳过前缀校验；远端只追加或替换尾帧时，
  校验从 receipt 帧开始的重叠/新增帧；
- 推送完成、拉取追平后写回新的 receipt v2 检查点；仅规划/状态查询不升级 receipt；
- 没有可信 v2 receipt、旧服务端、本地截断/状态不匹配等路径继续回退完整 manifest；
- 带附件的会话在 receipt v2 带有 `remoteAttachmentCount`、且本地去重附件数不超过它时，
  跳过历史附件索引覆盖扫描；字段缺失、数量超过缓存值或检查失败时，回退完整 manifest
  的原始覆盖检查，确认当前本地附件全部已覆盖后写入实际覆盖数量；
- `/chain` / `/chain-digests` 尚未实现：server 0.1.7 提供链接口，随后由只消费 server 0.1.7 API 的 plugin 0.1.10 接入；不阻塞 plugin 0.1.9。
