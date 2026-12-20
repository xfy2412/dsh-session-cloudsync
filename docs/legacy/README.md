# 历史文档

> 本目录存放已被现行设计取代、只保留推理过程的文档。内容不一定与当前代码或协议一致；现行入口见 [文档索引](../README.md)。`M0–M5`、`V0–V4/V2.1`、`L1–L3`、M4 的 `A–E` 等旧编号仍用于查旧文档、测试目录与源码注释，含义对照见 [ROADMAP 的历史编号说明](../plans/ROADMAP.md#5-历史编号对照查旧资料和代码注释用)。

## 计划与协议历史

- [0.2.0-REQUEST-BUDGET](plans/0.2.0-REQUEST-BUDGET.md)：旧的 0.2.0 请求预算与 `/v2/changes` 设计；已由 [0.1.x 请求预算](../plans/0.1.x/REQUEST-BUDGET.md) 和 [0.2.0 请求预算](../plans/0.2.0/REQUEST-BUDGET.md) 拆分取代。
- [0.2.0-STATE-REFACTOR](plans/0.2.0-STATE-REFACTOR.md)：2026-12-13 的“会话恢复批次 B”原文（`SessionRelation` + `SessionExecution` 两维模型）；已被 [会话状态分层与重构](../plans/0.2.0-STATE-REFACTOR.md) 取代。
- [MANIFEST-SLIMMING-DESIGN](plans/MANIFEST-SLIMMING-DESIGN.md)：旧的 manifest 瘦身、变更流与增量校验合稿；增量校验和变更发现进入 0.1.x，manifest 默认形状保持在 0.1.x 不变。
- [CURSOR-HISTORY](plans/CURSOR-HISTORY.md)：v1/v2 游标失败记录；旧实现已移除，教训保留。
- [M4-PLAN](plans/M4-PLAN.md)：M4 设置、可靠性与客户端防护的历史清单；里程碑状态见 [ROADMAP](../plans/ROADMAP.md)。

## 设计与界面历史

- [SYNC-STATE](ui/SYNC-STATE.md)：同步列表/气泡状态聚合设计稿；现行界面语义见 [OPERATIONS](../guides/OPERATIONS.md) 和当前客户端代码。
- [SYNC-PERF-PLAN](sync/SYNC-PERF-PLAN.md)：同步性能重构计划、基线与实施过程；现行完成情况以当前代码和发布说明为准。
- [PROMPT-GUIDANCE](guides/PROMPT-GUIDANCE.md)：cwd 提示词设计稿，归档时未实现；当前 pre-step 注入的是设备切换/笔记提示。
