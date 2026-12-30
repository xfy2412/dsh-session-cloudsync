# 0.1.x 会话恢复批次 A

> 状态：实现完成，已随插件 0.1.8 发布（2026-12-14 实现，2026-12-15 发布）。目标是修复真实用户已经撞到的分叉/附件问题，
> 不引入新的会话状态模型。状态模型重构见 [会话状态分层与重构](../../architecture/SESSION-STATE.md)。
>
> 约束：插件 Host 与 Client 由同一个包发布，版本必然一致；插件更新需要重启
> DSH，旧内存状态不会保留。因此本批次**不保留旧客户端/旧状态兼容层**。
>
> 同晚还写了批次 B（当时文件就是 `0.2.0-STATE-REFACTOR.md`，`SessionRelation` +
> `SessionExecution` 两维模型）；该版已被现行计划取代，原文归档在
> [legacy/plans/0.2.0-STATE-REFACTOR.md](../../legacy/plans/0.2.0-STATE-REFACTOR.md)。

## A1. 恢复 diverged 的“接受远端”

### 问题

`push`/`pull` 检测到共享前缀不一致时，用户只在气泡看到一行错误；
以前存在的「接受远端」按钮消失。

根因方向：

- 分叉错误只在任务结果里短暂出现；
- 任务失败没有稳定带上 `createdAt`/`formatVersion`，controller 无法写入
  `blocked`；
- UI 的操作按钮只挂在 `blocked` 上，所以失败任务没有操作入口。

### 修改

- `pushSessionTask` / `pullSessionTask` 的错误报告补齐：
  - `kind: 'diverged'`
  - `createdAt`
  - `formatVersion`
  - `message`
- 任务执行层保留 `kind`/生命周期，并在 `diverged` 失败时调用 controller 的
  blocked 记录；不能只修任务函数，否则任务模式仍会丢操作入口。
- controller 在收到 `diverged` 失败时稳定记录 blocked；
- blocked 记录要跨下一轮状态保留，直到用户处理或会话成功同步；
- 「接受远端」继续复用现有 `prepareReplace` → `ReplaceDialog` 流程：
  - 生成备份+替换脚本；
  - 用户关闭 DSH 后执行；
  - 不在卡片里直接删除本地。

### 验收

- 构造本地/远端同 seq 不同事件的会话；
- 推送失败后 `blocked.kind === 'diverged'`；
- 气泡和底栏都能打开详情卡片；
- 点击「接受远端」生成替换脚本；
- 「接受远端」不因会话运行中禁用；生成的脚本会自行检查 DSH 是否仍在运行。

## A2. 删除“强行写入”

前后端同版本，不需要保留兼容。

删除所有 `force`：

- `SyncControl.resolveBlocked` 的 action union；
- Host API `/blocked` 对 `force` 的接受；
- controller `resolveBlocked(..., 'force')` 分支；
- 客户端 `blockedActions` / `decisionActions` 的按钮；
- 相关测试和文档。

保留：

- `ignore`（本批次语义改为“仅本地继续”，见 A3）；
- `restore`（恢复拦截，如仍需要）。

不再有“强行写入”这个操作。

## A3. `ignore` 改成真正的“仅本地继续”

本批次不引入新枚举，先复用现有 `blockedDecisions`：

```text
decision.action === 'ignore'
→ planner 跳过该会话及其子代理闭包
→ 不再推送/拉取
→ 不重复报 diverged
→ UI 显示“仅本地”
```

实现入口：`SyncController.localOnlyRoots()` + `withoutLocalOnly()`，在
`planRound` 生成 entries 后、任务表生成前过滤，确保根会话和子代理闭包
都不进入计划。

语义文案：

```text
本机可以继续使用这个会话，不再拦截本地写入。
远端已有事件不会并入本机；
本机之后新增的事件也不会再上传。
此会话会保持“仅本地”，直到选择“接受远端”或恢复同步。
```

要求：

- 根会话选择仅本地时，子代理闭包一起跳过；
- 已打开的会话允许继续本地使用；
- 不再产生每轮 diverged 失败；
- 状态卡片显示“仅本地”，不是“失败”；
- `接受远端` 仍是恢复同步的主路径。

> 0.2.0 会把 `ignore` 正式迁移为 `SessionRelation = 'local-only'`；
> 本批次先用兼容字段实现行为，不改整体状态模型。

## A4. 统一会话详情卡片

### 入口

- 气泡红色感叹号；
- 气泡失败/分叉行；
- 底栏「详情」；
- 会话列表打开保护（A5）。

### 形态

居中弹层，移动端底部全屏 sheet。

### 内容

```text
⚠ 会话同步失败
session-xxxx
方向 · 阶段 · 时间

发生了什么
<按错误 kind 的人类说明>

关键数据
本地 seq / 远端 seq / 首个不一致 seq
附件计数（如果已预检）

推荐操作
[接受远端]（主，危险）
[检查附件]
[重试同步]
[仅本地继续]
[复制诊断]

▸ 技术细节
原始错误、head hash、createdAt、formatVersion、请求 id
```

### 本批次数据来源

只使用现有字段，不新增 relation/execution：

- `SyncSessionStatus.blocked`；
- `SyncSessionStatus.decision`；
- `push.kind` / `pull.kind`；
- `push.error` / `pull.error`；
- `localLastSeq` / `remoteLastSeq` / `headChainHash`；
- 按需请求 `attachments/local-status`。

### 操作规则

- 接受远端：主操作，生成脚本，不直接删除本地；
- 仅本地继续：二次确认，说明远端不合并；
- 检查附件：只在本机缺失或服务器索引可用时显示；
- 立即同步：不因会话 live 禁用；live 只会阻塞拉取，推送仍可执行；
- 复制诊断：不包含 token、口令、附件内容；
- 所有破坏性操作使用危险样式，二次确认。

## A5. 会话打开保护

`blocked.kind === 'diverged'` 且用户未处理时：

- 从会话列表点击会话，不直接进入；
- 打开同一个详情卡片；
- 用户选择「接受远端」或「仅本地继续」后再进入；
- 已打开的会话仍由 Host 的 `agent/pre-step` 拦截写入。

复用现有 `uiWorkspace.openSession` 包装与 DOM capture guard；分叉拦截
改为打开统一详情卡片，不再只弹 toast。

不要只依赖 composer 拦截；列表、快捷键、恢复会话都必须经过同一检查。

## A6. 本地附件预检

### 范围

不扫描服务器。只在切换会话时检查本机附件。

新增 Host API：

```text
GET /api/session-cloudsync/attachments/local-status?sessionId=...
```

返回：

```ts
{
  localReferenced: number
  localPresent: number
  localMissing: number
}
```

实现：

- 读取本地会话事件；
- `collectAttachmentRefs`；
- 通过附件桥检查本机文件存在性；
- 不读远端 manifest/index。

### 缓存

按会话缓存一次扫描结果：

```text
sessionId
```

- 同一会话切回来不重复扫描；
- 不设 TTL，不做周期扫描，不在发送前再次扫描；
- 附件修复成功后显式失效一次，让底栏和 composer 重新判断；
- 预检本身不请求服务器。

### UI

- 切换会话时请求一次；
- `localMissing > 0`：
  - 底栏红色；
  - 详情卡片显示缺失数量；
  - 禁用 composer；
  - 显示“检查附件”和“回原设备推送”的说明；
- 扫描失败不阻塞会话，但显示“无法确认附件状态”。

### 验收

- 本机缺少 72 个附件的旧会话，切换时立即发现；
- composer 被禁用；
- 不产生任何服务端附件请求；
- 同会话来回切换不重复扫描。

## A7. 测试

- diverged 失败稳定进入 blocked；
- 接受远端生成脚本，不直接删除；
- `force` 已完全移除；
- 仅本地会话不再出现在 planner 的 push/pull 任务里；
- 子代理闭包一起跳过；
- 气泡与底栏打开同一卡片；
- 列表打开被 diverged 拦截；
- 本地附件预检命中 72 个缺失，composer 禁用；
- 预检不请求服务端；
- 旧会话状态不做迁移；`force` 完全移除；
- 0.3 投影缓存的新旧双路径各自保留。

## A8. 发布

- 独立插件补丁版本；当前 0.1.7 已发布，本批次应发 0.1.8；
- 不改服务器协议；
- 发布前确认 `check:plugin`、`test:integration`、构建和打包；
- 按标准发版流程打 `plugin-vX.Y.Z` tag。

## 不纳入本批次

- relation/execution 状态模型；
- 服务器附件计数；
- 0.2.0 changes/manifest；
- 自动合并或自动覆盖远端。
