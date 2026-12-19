# 里程碑与当前状态

> 当前真值，2026-12-19。以本文件为准。

```
M0 免重启 ingest → M1 shared 基础 → M2 自部署服务端 → M3 插件同步 → M4 自动化/故障/客户端防护
                                                              → Vault V0–V4（先行）
```

| 阶段 | 内容 | 状态 |
|---|---|---|
| **M0** | 免重启 ingest 实验：外部写入会话 + `attachSession`，运行中的客户端能看到 | ✅ 已完成；结论见 [tests/m0/README.md](../../tests/m0/README.md) |
| **M1** | 骨架 + `shared`：帧工具、封帧/加密、协议类型、真实会话夹具、官方校验器 | ✅ 基础完成；帧工具保留给本地导出/兼容，**同步链已改为事件批次** |
| **M2** | 自部署服务端：设备 token、blob、manifest、租约、append、墓碑、会话快照、批量 blob、zstd 封帧、配额、管理台、首次初始化 | ✅ 服务端已实现 v2-only（`PROTOCOL_VERSION=3`）；插件走 v2 路径、幂等 append、批量 blob 与 zstd，0.0.x 插件不再兼容；变更流已移除（见 [CURSOR-HISTORY](../legacy/plans/CURSOR-HISTORY.md)；0.1.x 计划以 capability 重新引入，尚未实现） |
| **M3** | 插件 MVP：枚举会话、事件批次哈希、推送/拉取、免重启 ingest、手动触发/状态、断网降级、安全边界（`tailOpen`/`safeThroughSeq`）与 apply journal | ✅ 已完成；0.1.4 已发布（单会话推送、底部会话状态条、上传范围开关、空闲文案） |
| **M4** | 自动同步、设置页、故障演练（5xx/超时/分叉/代际 skew/口令错误）、客户端防误操作（composer block、列表拦截、同步标记） | ✅ 主要项已完成（A1–A5、B1–B5、C1–C4/C6、E1）；C5 GUI 回归、D5 故障文案演练、E3 文档收口顺延，不阻塞发布 |
| **Vault V0–V2.1** | 密钥域/记录链 → 服务端 append/cursor + 最小设备台账 → `workspaceKey` + 一次性绑定 + 未映射阻断 → 根会话级同步选择 + label 映射 | ✅ V0–V2.1 已完成；见 [VAULT.md](../sync/VAULT.md) |
| **Vault V3** | 设备级插件快照 + 跨设备版本矩阵 + 一键匹配 | ✅ 基本完成：`device/profile.plugins`、对端 Vault 读取、registry 最新列与图标、安装/升级逐项确认；降级/移除仍只给手工命令，不做会话 producer |
| **Vault V4** | 本机工具链 + L3 笔记/保留策略 | 🟡 工具链完成；L3 笔记首版已实现（右侧栏 tab、scope=session/workspace/global × storage=device/vault、注入、工具）；保留策略暂缓 |
| **附件同步** | 会话附件（图片/文件）的跨设备同步 | ✅ 已完成（服务端 0.1.5 + 插件 0.1.5）：端到端加密、批次索引、拉取前补齐、「检查附件」修复；实测推送 → 跨设备拉取 → 删对象后修复通过。不做分片；内容损坏的修复待做（设计稿 §17） |
| **附件索引补传** | 历史 `no-index` 附件的自愈与底栏附件面板 | 🟡 首版已实现，待 GUI 回归：底栏本地 seq/tail 改官方事件源、移除 2 秒轮询；附件面板按需查询；下一次真实事件帧顺带历史索引（插件侧，无服务端改动）；见 [SESSION-BAR-ATTACHMENT-BACKFILL.md](SESSION-BAR-ATTACHMENT-BACKFILL.md) |
| **M5** | 公共多租户公益服 | ❌ 不在当前范围；独立 package/仓库，只共享插件对接协议 |

> **当前优先级**：V3 可发布部分、V4 工具链与 L3 笔记首版已完成；附件索引补传与底栏重构首版已实现，等待 GUI 回归。下一步按 [实施顺序](IMPLEMENTATION-ORDER.md) 推进 [0.1.x 计划](0.1.x/README.md) 的兼容协议瘦身；盒子、keybox、独立附件索引和 workspace 语义切换按 [0.2.0 计划](0.2.0/README.md) 推进，`/v3` 与旧客户端切除留到 0.2.0 实施前决定。
>
> **0.1.8 已发布**：跨设备插件版本同步（设备快照、版本矩阵、registry 最新/图标）、本机环境工具
> （`get_env` → `this_env` → `dscs_env`）、`authored` 工具链、设备切换提示、租约错误文案规范化、
> 拉取预热覆盖全部拉取任务、L3 agent 笔记（右侧栏、四组合 scope、注入与工具）、peers 设备列表、
> 会话详情卡片/状态重接线、DSH 0.3.0 支持。

## 当前阶段的验收

- **M3**：本机 → 本地假服务 → 第二临时 home 拉取，同一来源链的**事件前缀**一致；断网只降级不报错；开放尾只备份，远端只 apply 到 `safeThroughSeq`；强杀后靠 apply journal 在启动时补完。跨设备“历史是否同源”的 raw 前缀校验已实现（push/pull 的 `verifySharedPrefix`）；对账 UX 仍见 [RECONCILE.md](../sync/RECONCILE.md)。
- **M4**：每个故障有确定性行为与 UI 文案；分叉双侧内容都保留；同步中的会话不能被误 resume 或误分叉。
- **V3**：两台设备插件快照不同时矩阵可见；安装/升级经用户确认、逐项汇报；降级/删除只给手工命令。
- **V4**：工具链 `get_env` 不覆盖 `authored`；本机工具链与环境路径不上行 Vault（工作区 profile 的来源 `path` 提示除外）；L3 笔记首版已实现，保留策略不在本轮验收。

## 文档地图

- [DESIGN.md](../architecture/DESIGN.md)：范围、数据分层、传输单位、并发、加密、兼容边界。
- [VAULT.md](../sync/VAULT.md)：L2/L3 加密附加数据层、多工作区映射、设备台账与插件版本匹配（V0–V3 已实现；V4 工具链与笔记首版已做，保留暂缓）。
- [SESSION-BAR-ATTACHMENT-BACKFILL.md](SESSION-BAR-ATTACHMENT-BACKFILL.md)：会话底栏事件驱动重构、附件面板、历史附件索引补传。
- [SESSION-RECOVERY-BATCH-A.md](SESSION-RECOVERY-BATCH-A.md)：0.1.x 会话救援批次：恢复接受远端、仅本地继续、统一详情卡片、本地附件预检。
- [0.1.x 计划](0.1.x/README.md)：请求瘦身、会话变更发现、批量 manifest 与增量前缀校验（兼容 v2）。
- [0.2.0 计划](0.2.0/README.md)：账号盒子、keybox/迁移、独立附件索引与 workspace/Vault 语义切换。
- [实施顺序](IMPLEMENTATION-ORDER.md)：0.1.x → 0.2.0 的阶段、依赖和门禁。
- [0.1.x 请求基线](0.1.x/BASELINE-2026-12-19.md)：单设备全量同步的 WAF 访问日志基线（脱敏）。
- [0.2.0-STATE-REFACTOR.md](0.2.0-STATE-REFACTOR.md)：0.2.0 会话 relation/execution 状态重构。
- [ATTACHMENT-SYNC-DESIGN.md](ATTACHMENT-SYNC-DESIGN.md)：附件同步、索引与修复设计。
- [CWD.md](../architecture/CWD.md)：header canonical、事件 raw、接收端 cwd 修正。
- [DECISIONS.md](DECISIONS.md)：cwd/Canonical 反复讨论后的最终决策记录。
- [PROMPT-GUIDANCE.md](../legacy/guides/PROMPT-GUIDANCE.md)：旧 agent 提示词规划（未实现，已归档）。
- [RECONCILE.md](../sync/RECONCILE.md)：会话身份、raw 前缀校验、默认不选的根会话白名单与冲突/忽略流程。
- [GLOSSARY.md](../guides/GLOSSARY.md)：术语表（Canonical、生命周期、workspaceKey、对账等）。
- [USAGE-AGREEMENT.md](../guides/USAGE-AGREEMENT.md)：使用协议（修改边界、加密边界、风险告知）。
- [PROTOCOL.md](../architecture/PROTOCOL.md)：`/v2` 端点、批量传输、压缩、错误码与兼容边界。
- [SYNC-SAFETY.md](../sync/SYNC-SAFETY.md)：开放尾/安全边界、拉取原子性、手动中断 vs 强杀、客户端防护。
- [SEALED-FRAME.md](../architecture/SEALED-FRAME.md)：封帧字节布局、密钥层次、AAD 与版本规则。
- [tests/m0/README.md](../../tests/m0/README.md)：M0 全链路实验与结论。
- [tests/m3/README.md](../../tests/m3/README.md)：M3 持久化边界探针与批次模型。
