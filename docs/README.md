# 文档索引

> 先看这里。文档按“架构 / 同步 / 界面 / 指南 / 计划 / 参考”分组；
> 根目录 [README](../README.md) 只保留入口、安装与开发说明。

## 架构

- [DESIGN](architecture/DESIGN.md)：整体设计、拉取落地、写入路径与分叉处理。
- [PROTOCOL](architecture/PROTOCOL.md)：客户端/服务端 wire 协议与插件本地接口。
- [SEALED-FRAME](architecture/SEALED-FRAME.md)：封帧、哈希与认证字段。
- [CWD](architecture/CWD.md)：工作区/cwd 的可移植性规则。
- [AUDIT](architecture/AUDIT.md)：管理端与设备的审计日志。
- [ERRORS](architecture/ERRORS.md)：客户端错误分类、展示与重试规则。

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

- [0.1.x 计划](plans/0.1.x/README.md)：兼容增量：0.1.9 插件侧已实现待发布；后续服务端变更发现、批量 manifest、链校验与 0.1.10 接入。
- [0.2.0 计划](plans/0.2.0/README.md)：盒子、keybox、独立附件索引与 workspace 语义切换。
- [跨版本会话兼容](plans/SESSION-FORMAT-COMPATIBILITY.md)：同一协议内的客户端能力上报与逐会话格式门控；适用范围包括公益服与后续自部署版本，不改变 0.2.0 只用 `/v3` 的边界。
- [DSH formatVersion 升级史](plans/DSH-SESSION-FORMAT-HISTORY.md)：历代日志格式升级原因、迁移处理与云同步生命周期影响（含移除 `formatVersion` 身份判定的依据）。
- [DSH 破坏性会话变更新增表](plans/DSH-BREAKING-SESSION-CHANGES.md)：脚本从 DSH 标签生成的兼容代规则与证据表，包含同一 formatVersion 内已发生的必需事件、载荷、header 和语义边界。
- [实施顺序](plans/IMPLEMENTATION-ORDER.md)：0.1.x → 0.2.0 的阶段、依赖和门禁。
- [0.1.x 请求基线](plans/0.1.x/BASELINE-2026-12-19.md)：单设备全量同步的 WAF 日志实测记录（脱敏）。
- [读接口接入记录](plans/0.1.x/READ-API-ADOPTION.md)：summary/batches 长期未接入的原因、首个修复与教训。
- [服务端一次性 flags 表](plans/0.1.x/SERVER-FLAGS.md)：0.1.7 预留的服务端动作标记与 0.2.0 迁移复用。
- [会话状态重构](plans/0.2.0-STATE-REFACTOR.md)：已随 plugin 0.1.9 实现的 plan/exec/resolution 分层、hold 与前端阶段聚合。
- [ROADMAP](plans/ROADMAP.md)：当前阶段与后续优先级。
- [BUG-HISTORY](plans/BUG-HISTORY.md)：疑难 bug 的现象、根因、修复提交与回归历史。
- [DECISIONS](plans/DECISIONS.md)：已拍板的取舍记录。

## 参考

- [GLOSSARY](guides/GLOSSARY.md)：术语。
- [USAGE-AGREEMENT](guides/USAGE-AGREEMENT.md)：使用协议。

## 历史归档

- [legacy](legacy/README.md)：被现行设计或实现取代的计划、界面状态稿和性能计划；内容仅保留推理过程。
- [会话恢复批次 B（历史原文）](legacy/plans/0.2.0-STATE-REFACTOR.md)：2026-12-13 的旧版状态重构计划，已被现行“会话状态分层与重构”取代。
