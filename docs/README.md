# 文档索引

> 先看这里。文档按用途分组：架构 / DSH 兼容 / 同步 / 界面 / 指南 / 计划 / 记录 / 参考 / 历史归档；
> 根目录 [README](../README.md) 只保留入口、安装与开发说明。

## 架构

- [DESIGN](architecture/DESIGN.md)：整体设计、拉取落地、写入路径与分叉处理。
- [PROTOCOL](architecture/PROTOCOL.md)：客户端/服务端 wire 协议与插件本地接口。
- [SEALED-FRAME](architecture/SEALED-FRAME.md)：封帧、哈希与认证字段。
- [CWD](architecture/CWD.md)：工作区/cwd 的可移植性规则。
- [AUDIT](architecture/AUDIT.md)：管理端与设备的审计日志。
- [ERRORS](architecture/ERRORS.md)：客户端错误分类、展示与重试规则。
- [SESSION-STATE](architecture/SESSION-STATE.md)：三层会话状态、hold/composer 与前端阶段聚合。
- [SESSION-HISTORY](architecture/SESSION-HISTORY.md)：会话变更历史、工作热力与设备时间线。
- [SESSION-LIFECYCLE](architecture/SESSION-LIFECYCLE.md)：会话存档、移除、重置与恢复。
- [SESSION-BAR](architecture/SESSION-BAR.md)：会话底栏、附件面板与历史附件索引补传。
- [ATTACHMENT-SYNC](architecture/ATTACHMENT-SYNC.md)：附件同步、索引与修复设计。
- [ATTACHMENT-SYNC-API](architecture/ATTACHMENT-SYNC-API.md)：附件同步服务端 API 改动。

## DSH 兼容

- [跨版本会话兼容](dsh/SESSION-FORMAT-COMPATIBILITY.md)：同一协议内的客户端能力上报、逐会话兼容代门控与多日志表示设计。
- [DSH formatVersion 升级史](dsh/SESSION-FORMAT-HISTORY.md)：历代日志格式升级原因、迁移处理与云同步生命周期影响。
- [DSH 破坏性会话变更新增表](dsh/BREAKING-SESSION-CHANGES.md)：脚本从 DSH 标签生成的兼容代规则与证据表（自动生成，勿手工编辑）。

## 同步

- [SYNC-SAFETY](sync/SYNC-SAFETY.md)：开放尾、apply journal、阻塞与恢复。
- [RECONCILE](sync/RECONCILE.md)：本地/远端对账、冲突与未映射。
- [VAULT](sync/VAULT.md)：Vault 设备台账、workspace/profile 与一次性映射。
- [CONFIG-SNAPSHOT](sync/CONFIG-SNAPSHOT.md)：配置快照、选择模型与保存语义。

## 界面

- [UI-GUIDELINES](ui/UI-GUIDELINES.md)：视觉与交互约束。

## 指南

- [OPERATIONS](guides/OPERATIONS.md)：界面与操作指引；界面语义以它为准。

## 计划

- [ROADMAP](plans/ROADMAP.md)：当前阶段与后续优先级。
- [实施顺序](plans/IMPLEMENTATION-ORDER.md)：0.1.x → 0.2.0 的阶段、依赖和门禁。
- [0.1.x 计划](plans/0.1.x/README.md)：兼容增量；服务端 0.1.7 只做 flags 表与批量 manifest，插件 0.1.10 只接入批量 manifest；变更流与 chain 已取消。
- [0.1.x 请求预算](plans/0.1.x/REQUEST-BUDGET.md)、[增量校验](plans/0.1.x/INCREMENTAL-VERIFY.md)、[服务端 flags 表](plans/0.1.x/SERVER-FLAGS.md)、[大文件拆分](plans/0.1.x/FILE-SPLIT.md)。
- [0.2.0 计划](plans/0.2.0/README.md)：盒子、keybox、独立附件索引、DSH 0.4 支持与 workspace 语义切换。

## 记录

- [0.1.x 请求基线](records/0.1.x/BASELINE-2026-12-19.md)：单设备全量同步的 WAF 日志实测记录（脱敏）。
- [读接口接入记录](records/0.1.x/READ-API-ADOPTION.md)：summary/batches 长期未接入的原因、首个修复与教训。
- [三层会话状态与错误清理](records/0.1.x/STATE-ERROR-CLEANUP.md)：实现记录与持久化边界。
- [会话恢复批次 A](records/0.1.x/SESSION-RECOVERY-BATCH-A.md)：0.1.x 会话救援与附件预检记录。
- [BUG-HISTORY](records/BUG-HISTORY.md)：疑难 bug 的现象、根因、修复提交与回归历史。

## 参考

- [GLOSSARY](reference/GLOSSARY.md)：术语。
- [USAGE-AGREEMENT](reference/USAGE-AGREEMENT.md)：使用协议。
- [DECISIONS](reference/DECISIONS.md)：已拍板的取舍记录。

## 历史归档

- [legacy](legacy/README.md)：被现行设计或实现取代的计划、界面状态稿和性能计划；内容仅保留推理过程。
- [会话恢复批次 B（历史原文）](legacy/plans/0.2.0-STATE-REFACTOR.md)：2026-12-13 的旧版状态重构计划，已被现行“会话状态分层与重构”取代。
