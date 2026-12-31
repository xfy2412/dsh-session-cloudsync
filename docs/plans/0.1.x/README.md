# 0.1.x 计划：兼容增量

> 状态：设计稿，2026-12-20；2026-12-31 文档刷新：插件 0.1.9 已发布；服务端 0.1.7 范围收敛为 `flags` 表与 `POST /v2/sessions/manifests`（`batch-manifests` capability），代码已实现待发布；插件 0.1.10 只接入批量 manifest。`/v2/changes`、设备游标/ack、`/chain` 与 `/chain-digests` 不做。
> 边界：保持设备 API `/v2`、`PROTOCOL_VERSION = 3`，旧客户端继续可用；只新增接口、能力和数据库表，不改现有接口的默认响应形状，不迁移主密钥或内容格式。
> 发布边界：plugin 0.1.9 已发布，包含全部插件侧工作（P1 读接口/receipt v2 与会话状态分层/hold/composer 修复）；server 0.1.7 只提供 flags 表与批量 manifest；plugin 0.1.10 只接入批量 manifest；0.2.0 做盒子/keybox/独立附件索引等破坏性机制切换，并与 DSH 0.4 接入一起实现兼容代门控；会话发现采用 `/v3/me` 明文层 + 盒子水位。

## 范围

- 请求瘦身：单会话摘要/批次分页、批量 manifest、公开服务请求约束；
- 请求节奏：同轮去重、批量读取、客户端并发上限和速率控制；
- 增量前缀校验：receipt v2、按需拉取批次；全量校验复用 `/batches` 分页；
- 旧服务端回退：新插件遇到缺少 capability 的服务端时，回到快照 + 摘要 + 批次/完整 manifest 路径；
- 旧客户端兼容：0.1.8 及更早插件不调用新接口，看到的旧接口形状不变。

## 不在 0.1.x

- 账号盒子和工作区名称迁入盒子；
- keybox、恢复码、新主密钥、旧数据重加密；
- 独立附件索引表和旧索引转换；
- `/v2/changes`、设备确认游标/ack、`/v2/sessions/:id/chain` 与 `/chain-digests`；
- 停止写入 Vault `workspace/profile`、服务端移除 `workspaceKey`、会话标题进入服务端可见协议；
- `/v3`、升级旧客户端、协议版本升级。

这些切换统一留在 [0.2.0 计划](../0.2.0/README.md)。

## 文档

- [REQUEST-BUDGET](REQUEST-BUDGET.md)：批量 manifest、请求约束与实施顺序；变更流章节已标注取消，仅保留历史设计。
- [INCREMENTAL-VERIFY](INCREMENTAL-VERIFY.md)：receipt v2、增量共享前缀校验；全量校验复用 `/batches`，不新增 chain 接口。
- [BASELINE-2026-12-19](../../records/0.1.x/BASELINE-2026-12-19.md)：单设备全量同步的 WAF 访问日志基线。
- [READ-API-ADOPTION](../../records/0.1.x/READ-API-ADOPTION.md)：summary/batches 已存在但长期未接入的记录、首个修复与教训。
- [FILE-SPLIT](FILE-SPLIT.md)：`client/index.js` 已拆为包内分块（15 个分块，均 <1500 行）并实现新逐会话卡片气泡视图；拆分已通过自动化检查、真实页面回归与旧版本实机测试，新气泡视图已通过单测与真实页面回归；`engine.ts` 拆分尚未实施（本轮不做）。
- [STATE-ERROR-CLEANUP](../../records/0.1.x/STATE-ERROR-CLEANUP.md)：三层会话状态与错误清理已实施；保留旧 DSH 加载兼容和手写分块，清理旧状态双轨、旧错误条和过期错误文案。
- [SERVER-FLAGS](SERVER-FLAGS.md)：服务端一次性 flags 表与 0.2.0 迁移复用；不做旧子代理自动回填。
- [实施顺序](../IMPLEMENTATION-ORDER.md)：0.1.x 与 0.2.0 的阶段、依赖和门禁。

## 兼容约定

- 新接口由 `/health` 或协议发现中的 capability 门控；当前批量 manifest capability 为 `batch-manifests`。`session-changes`、`incremental-verify` 不进入 0.1.x。
- `GET /v2/sessions/:id/manifest` 保持现有完整形状；新插件优先使用 `/summary` + `/batches`，不要求把 manifest 默认改成 head-only。
- 新增的批量接口只服务新插件；旧客户端不依赖它。
- 数据库只新增表和索引，不修改或删除现有列/数据；schema 版本号随实现升级。
