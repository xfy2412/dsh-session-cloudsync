# 0.1.x 计划：兼容增量

> 状态：设计稿，2026-12-20；2026-12-30 文档刷新：插件 0.1.9 已发布，包含全部插件侧工作（读接口/receipt v2、三层状态/hold/composer、客户端分块/气泡/错误清理、工具链/笔记/设备修复、运行时兼容闸门骨架），已在 server 0.1.6 上验证；服务端 P2–P4 与插件 0.1.10 仍尚未实现。
> 边界：保持设备 API `/v2`、`PROTOCOL_VERSION = 3`，旧客户端继续可用；只新增接口、能力和数据库表，不改现有接口的默认响应形状，不迁移主密钥或内容格式。
> 发布边界：plugin 0.1.9 已发布，包含全部插件侧工作（P1 读接口/receipt v2 与会话状态分层/hold/composer 修复）；server 0.1.7 提供 P2–P4 API；plugin 0.1.10 只消费必须依赖 server 0.1.7 API 的能力；0.2.0 做盒子/keybox/独立附件索引等破坏性机制切换，并与 DSH 0.4 接入一起实现兼容代门控。

## 范围

- 请求瘦身：会话变更发现、单会话摘要/批次分页、批量 manifest、公开服务请求约束；
- 请求节奏：同轮去重、批量读取、客户端并发上限和速率控制；
- 增量前缀校验：receipt v2、按需拉取批次、`/chain` / `/chain-digests`；
- 旧服务端回退：新插件遇到缺少 capability 的服务端时，回到快照 + 摘要 + 批次/完整 manifest 路径；
- 旧客户端兼容：0.1.8 及更早插件不调用新接口，看到的旧接口形状不变。

## 不在 0.1.x

- 账号盒子和工作区名称迁入盒子；
- keybox、恢复码、新主密钥、旧数据重加密；
- 独立附件索引表和旧索引转换；
- 停止写入 Vault `workspace/profile`、服务端移除 `workspaceKey`、会话标题进入服务端可见协议；
- `/v3`、升级旧客户端、协议版本升级。

这些切换统一留在 [0.2.0 计划](../0.2.0/README.md)。

## 文档

- [REQUEST-BUDGET](REQUEST-BUDGET.md)：会话变更发现、快照衔接、批量 manifest、请求约束与实施顺序。
- [INCREMENTAL-VERIFY](INCREMENTAL-VERIFY.md)：receipt v2、增量共享前缀校验与 chain 接口。
- [BASELINE-2026-12-19](../../records/0.1.x/BASELINE-2026-12-19.md)：单设备全量同步的 WAF 访问日志基线。
- [READ-API-ADOPTION](../../records/0.1.x/READ-API-ADOPTION.md)：summary/batches 已存在但长期未接入的记录、首个修复与教训。
- [FILE-SPLIT](FILE-SPLIT.md)：`client/index.js` 已拆为包内分块（15 个分块，均 <1500 行）并实现新逐会话卡片气泡视图；拆分已通过自动化检查、真实页面回归与旧版本实机测试，新气泡视图已通过单测与真实页面回归；`engine.ts` 拆分尚未实施（本轮不做）。
- [STATE-ERROR-CLEANUP](../../records/0.1.x/STATE-ERROR-CLEANUP.md)：三层会话状态与错误清理已实施；保留旧 DSH 加载兼容和手写分块，清理旧状态双轨、旧错误条和过期错误文案。
- [SERVER-FLAGS](SERVER-FLAGS.md)：服务端一次性 flags 表与 0.2.0 迁移复用；不做旧子代理自动回填。
- [实施顺序](../IMPLEMENTATION-ORDER.md)：0.1.x 与 0.2.0 的阶段、依赖和门禁。

## 兼容约定

- 新接口由 `/health` 或协议发现中的 capability 门控；能力名在实现时冻结，本文暂用 `session-changes`、`batch-manifests`、`incremental-verify`。
- `GET /v2/sessions/:id/manifest` 保持现有完整形状；新插件优先使用 `/summary` + `/batches`，不要求把 manifest 默认改成 head-only。
- 新增的变更流、游标和批量接口只服务新插件；旧客户端不依赖它们。
- 数据库只新增表和索引，不修改或删除现有列/数据；schema 版本号随实现升级。
