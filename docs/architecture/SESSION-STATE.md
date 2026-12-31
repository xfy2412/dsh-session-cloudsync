# 会话状态分层与重构（随 plugin 0.1.9 发布）

> 状态：已实施（2026-12-30 文档刷新），已随 plugin 0.1.9 发布；不做前后端双轨过渡层。
> 范围：插件内部控制面（Planner / Task runner / Controller / Client）。不改服务端协议或存储。
> 版本边界：0.1.9 包含所有插件侧改动；0.1.10 只保留必须依赖 server 0.1.7 API 的功能；0.2.0 只保留必须依赖盒子/keybox/独立附件索引等破坏性机制的切换。
> 前身：2026-12-13 的 [会话恢复批次 B（历史原文）](../legacy/plans/0.2.0-STATE-REFACTOR.md)（两维模型）；本稿改为三层并提前到 0.1.9。

## 1. 为什么要分层

当前同一会话同时被多套字段描述：

- 计划关系：`local-ahead` / `remote-ahead` / `up-to-date`；
- 执行状态：`local-active` / `write-owned` / `failed` / `waiting-*`；
- 安全阻断：`blocked` / `decision` / `force`；
- 远端领先又同时被当成 UI 状态和异常文案。

结果：

- 同一个事实存了多份，容易出现状态互相漂移；
- `blocked`、`failed`、`write-owned` 语义重叠；
- 用户看到 `diverged` 等单词时无法一眼判断属于计划还是执行；
- composer 禁用依赖“上一轮结果”，计划阶段不能及时反映远端领先；
- hold 失败被静默吞掉，实际没有预占写句柄。

目标是把状态拆成三个正交层：**计划事实、执行过程/结果、用户决定**，再统一派生 UI 与 composer 行为。

## 2. 命名规则

统一采用 `层.状态` 的字符串形式；枚举值本身带层前缀，日志、HTTP 快照和测试断言里都不需要依赖字段名才能理解所属阶段。

- 计划阶段：`plan.*`，描述本地与远端的事实关系，使用名词/关系短语；
- 执行阶段：`exec.*`，描述阶段与结果，使用统一的结果式命名；
- 用户决定：`resolution.*`，只表达用户的选择；
- 错误原因：放独立的 `error.kind`，不混进状态枚举。

不推荐裸 `diverged`、`blocked`、`write-owned` 这类需要记住字段来源的写法。

## 3. 计划层：`PlanRelation`

Planner 只输出会话关系，不产出 UI phase：

```ts
type PlanRelation =
  | 'plan.in-sync'
  | 'plan.local-ahead'
  | 'plan.remote-ahead'
  | 'plan.local-missing'
  | 'plan.remote-missing'
  | 'plan.history-diverged'
  | 'plan.workspace-unmapped'
  | 'plan.remote-deleted'
```

语义：

| relation | 含义 | 默认动作 |
|---|---|---|
| `plan.in-sync` | 两侧一致 | 无 |
| `plan.local-ahead` | 本机有新事件 | push |
| `plan.remote-ahead` | 远端有新事件 | pull |
| `plan.local-missing` | 远端有、本地没有 | pull/create |
| `plan.remote-missing` | 本地有、远端没有 | push/create |
| `plan.history-diverged` | 共享前缀/尾帧不一致 | 用户决定 |
| `plan.workspace-unmapped` | 工作区未映射 | 映射 |
| `plan.remote-deleted` | 远端墓碑 | 不拉取，提示 |

`up-to-date` 统一归入 `plan.in-sync`；`tombstone` 统一为 `plan.remote-deleted`。

Planner 输入保持不变：本地/远端 seq、receipt、head hash、本地文件变化、workspace 映射。

## 4. 执行层：`Execution`

执行层描述一次任务的阶段和最终结果；不决定会话关系，也不直接决定用户是否已忽略错误。

### 阶段

```ts
type ExecutionPhase =
  | 'exec.idle'
  | 'exec.queued'
  | 'exec.holding' // 正在尝试 open('write') 抢占
  | 'exec.running'
  | 'exec.finished'
```

### 结果

```ts
type ExecutionOutcome =
  | 'exec.succeeded'
  | 'exec.partial'
  | 'exec.write-owned'
  | 'exec.blocked'
  | 'exec.failed'
```

- `exec.succeeded`：本次任务成功追平/推送；
- `exec.partial`：只处理到安全边界，仍有尾部待拉取；
- `exec.write-owned`：DSH 官方/其他 writer 已持有写句柄；
- `exec.blocked`：通用阻塞结果，具体原因放 `error.kind`；
- `exec.failed`：其他执行失败。

`exec.diverged` 不单独作为结果：分叉是 `plan.history-diverged` 关系，执行遇到分叉时写
`plan.history-diverged` + `exec.blocked` + `error.kind: 'diverged'`，避免同一事实存两份。

### 错误

```ts
error?: {
  kind: SyncErrorKind // diverged / write-owned / unmapped / cwd / lease / network / crypto ...
  message: string
}
```

## 5. 用户决定层：`Resolution`

```ts
type SessionResolution =
  | 'resolution.accept-remote'
  | 'resolution.local-only'
```

- `resolution.local-only`：用户选择仅本地继续，planner 不再为它生成任务；
- `resolution.accept-remote`：用户接受远端重建；
- 旧的 `ignore` 一次性映射为 `resolution.local-only`；
- 删除 `force` 和独立的 `blocked` 状态；
- “用户已忽略并跳过同步”是用户决定，不是执行结果；UI 由 relation + resolution
  派生“已忽略/仅本地”，避免用户改回同步后残留过期执行状态。

## 6. 状态来源与所有权

### Planner

只产出 `PlanRelation` 和任务方向，不写执行结果。

### Task runner

产出 `ExecutionPhase` / `ExecutionOutcome` / `error`；`exec.holding` 阶段的 hold 失败
必须向上返回，不能静默吞掉。

### Controller/status

统一聚合并发布每会话快照：

```ts
{
  sessionId,
  relation: PlanRelation,
  execution: {
    phase: ExecutionPhase,
    outcome?: ExecutionOutcome,
    stage?: SyncStage,
    error?: { kind, message },
  },
  resolution: SessionResolution | null,
  localLastSeq?,
  remoteLastSeq?,
  headChainHash?,
  attachments?
}
```

气泡、底栏、详情卡片、打开保护、composer 全部读这一份快照。

## 7. 计划到执行的时序

### 7.1 计划阶段立即标记远端领先

扫描/规划得出 `plan.remote-ahead` 后，controller 立即发布该 relation 并把对应会话
排入执行队列；composer 禁用由 relation 直接派生，不等拉取结果回来。

所有需要拉取的会话立即尝试 `open('write')`（进入 `exec.holding`）：

- **不再**用 `ctx.sessions.get(id) !== undefined` 判断是否已被打开，这个判断不可靠；
- `open('write')` 代价不高，已存在本地文件的 pull 会话都要尝试；
- `open('write')` 失败必须明确记录为 `exec.write-owned`（或带原因的错误），
  不再 `catch {}` 静默跳过；
- `plan.local-missing` 的远端-only 会话本地没有文件可占，不调用 hold，创建后进入正常流程；
- hold 失败不改变 `plan.remote-ahead`，也不恢复 composer。

### 7.2 拉取优先于推送

执行队列按以下优先级运行：

1. pull 任务（`plan.remote-ahead` / `plan.local-missing`）优先于 push；
2. 新拉取的子代理仍按深度从深到浅，先于父会话创建；
3. 同一优先级内保持原 ordinal 稳定；
4. push 仍受全局租约约束，但不能排在会阻塞用户输入的 pull 前。

排序需在计划产出任务时和 `executeTaskList` 实际执行时保持一致。

### 7.3 按会话释放

- 每个 pull 任务完成后（成功追平或终止）立即调用按会话的 `releaseHold(sessionId)`；
- 不等待队列中的 push 或其他任务全部结束；
- 如果 pull 引擎已经通过 `takeHeldHandle` 接过句柄，由引擎在 `finally` 关闭；
  controller 的按会话释放只关闭尚未被消费的预占句柄；
- 队列结束保留一次 `releaseHolds()` 作为异常/剩余句柄的兜底；
- pull 成功后该会话 `relation = plan.in-sync`、`execution.outcome = exec.succeeded`，
  controller 立即 `bump()`，客户端马上恢复 composer，即使队列还有 push 任务；
- `exec.partial` / hold 失败 / `exec.write-owned` 等未追平情况仍保留 `plan.remote-ahead`
  或相应未完成关系，composer 继续禁用。

## 8. 官方写句柄生命周期（DSH 0.3.0 源码核对）

核对工作区 DSH 克隆 `9e7a095`、`0.3.0-rc.4`：

- `packages/api/session-controller/src/agent.ts` 的 Web Session Controller 只负责
  resume/create/复用 live Agent，没有在关闭或切换会话时 dispose agent 的路径；
- `packages/core/agent-loop/README.md`：`agent-loop` 的 Session data 持有写句柄，
  teardown 时才在 `AgentHandle.dispose` 的流程里关闭并释放所有权；
- `packages/api/session-controller/README.md`：已有写句柄时 resume 返回
  `session/writer-held`，而不是回收旧 writer；
- ACP/IM 等显式调用 `agents.dispose()` 的 driver 才会在自身协议流程释放。

所以在正常 Web UI 中：

- 官方打开会话后，写句柄通常保持到应用退出或宿主显式 teardown；
- **关闭当前会话或切换到其他会话不会释放写句柄**；
- `exec.write-owned` 不能提示“等待会话关闭”，也不能承诺关闭后即可拉取；
- 防御方式是启动/计划期尽早 hold 抢在官方打开之前；hold 失败必须明确报错，
  需要重启 DSH/由宿主释放后再由下次启动尝试抢占，不能靠关闭会话“恢复”；
- 0.2.1 的结论在 0.3.0 Web 路径仍然适用。

## 9. 前端显示聚合

前端不再直接拼旧的 `phase` / `push` / `pull` / `remoteAhead` 字段，而是使用同一
`relation` + `execution` + `resolution` + `stage` 快照。

### 9.1 单会话主状态优先级

1. `resolution.local-only` 且关系为分叉：显示“仅本地”/“已忽略同步”；
2. 有 `execution.outcome`：
   - `exec.write-owned` → “会话已被 DSH 打开”（不写“等待关闭”）；
   - `exec.blocked` / `exec.failed` → 对应错误摘要；
   - `exec.partial` → “已拉取到安全边界，尾部待继续”；
   - `exec.succeeded` → “已完成”/同步；
3. `execution.phase === 'exec.running'` 且有 `stage`：用阶段文案聚合显示；
4. 否则按 relation：`plan.remote-ahead` → “远端领先，准备拉取”，
   `plan.local-ahead` → “本地领先，准备上传”，等等。

### 9.2 阶段与聚合文案

现有 `SyncStage` 映射到用户可见文案，供单会话主状态/任务行/底栏统一使用：

| stage | 文案 |
|---|---|
| `reading` | 读取中 |
| `planning` | 计算中 |
| `sealing` | 加密中 |
| `verifying` | 校验中 |
| `uploading` | 上传中 |
| `committing` | 提交中 |
| `downloading` | 下载中 |
| `applying` | 写入中 |
| `flushing` | 落盘中 |
| `projecting` | 准备会话列表 |
| `attaching` | 挂载中 |

优先级：**具体执行阶段 > relation 文案 > 等待类占位**。多个方向/多个任务同时存在时，
对每个 session 取当前最靠前的活动任务阶段，并在气泡任务行保留各任务自己的阶段；
底栏/侧栏主标记取聚合后的最高优先级阶段，不能把所有状态全都堆成“同步中”。

`waiting-write`、`waiting-live` 不作为最终用户文案：它们要么归入对应的
`exec.write-owned`/阻塞结果，要么显示明确的 relation 提示，不显示误导性的
“等待会话关闭”或“等待官方写入”。

### 9.3 Composer 规则

- `plan.remote-ahead`：始终禁用 composer，不管 hold 成功、hold 失败还是
  `exec.write-owned`；
- `plan.history-diverged` 且 `resolution = null`：禁用；`resolution.local-only`：允许本地使用；
- `plan.workspace-unmapped`：提示映射，不进入 composer；
- pending apply / 未闭合尾 / 附件本机缺失：按既有安全规则禁用；
- `plan.local-ahead`：允许继续本地使用，推送后台进行；
- pull 任务 `exec.succeeded` 后立即恢复 composer，即使其他任务仍在队列中；
- `exec.write-owned`：保持禁用，文案只说明“会话已被 DSH 打开/写入被占用”，
  不提示等待关闭。

## 10. 不保留过渡层

插件 Host/Client 同包发布，更新后一起重启，不存在新旧前后端混跑：

- status `schemaVersion` 从 2 升到 3，客户端一次性切到新快照；
- 删除旧的 `phase`、`push`、`pull`、`remoteAhead`、`blocked`、`decision` 等双轨字段；
- 不写旧字段派生层；
- 唯一保留的一次性迁移：把旧 `blockedDecisions` 中 `ignore` 映射为
  `resolution.local-only`（属于持久化用户决定，不是前后端兼容层）；
- 其余旧状态字段可直接丢弃或升级状态版本号后丢弃。

## 11. 实施顺序（plugin 0.1.9）

1. 定义 `PlanRelation` / `ExecutionPhase` / `ExecutionOutcome` / `SessionResolution` 与命名；
2. Planner 输出新 relation；
3. Task runner 输出 execution、显式 hold 错误；
4. controller 聚合新快照，补齐 hold 接线、pull 优先、计划期 remoteAhead、
   按会话释放与立即恢复 composer；
5. 客户端切到新快照和阶段聚合文案；
6. 更新旧 `SYNC-SAFETY.md`/`OPERATIONS.md`/`GLOSSARY.md`/`RECONCILE.md` 中
   “关闭会话后释放写句柄”的过时说法；
7. 删除旧字段并补测试。

不和服务端 0.1.7 API（`flags`、批量 manifest）混在一起；批量 manifest 的插件接入留给 plugin 0.1.10。

## 12. 测试矩阵

- relation 转移：synced ↔ local-ahead / remote-ahead；local-missing ↔ synced；
  remote-missing ↔ synced；history-diverged ↔ resolution.local-only；
  unmapped → in-sync；remote-deleted。
- execution：queued → holding → running → succeeded / partial / write-owned /
  blocked / failed；pull 优先于 push；pull 完成后队列仍有 push 时 composer 已恢复。
- hold：成功、官方占用、其他失败、本地不存在不 hold、一个失败不影响其他会话。
- composer：remote-ahead 全程禁用（含 hold 失败）；pull 成功立即恢复；
  local-only 允许本地；diverged 未处理禁用。
- 文案：exec.write-owned 不出现“等待关闭/等待会话关闭”；stage 正确显示
  加密中/上传中/提交中等。
- 状态层不出现旧 `diverged`/`write-owned` 裸字符串作为两类状态混用。
- 持久化：旧 `blockedDecisions.ignore` 一次性转 `resolution.local-only`。

## 13. 非目标

- 不改服务端协议、存储或会话内容；
- 不在本重构中实现 `/changes`、`/chain`、盒子或附件索引清单；批量 manifest 在服务端 0.1.7 单独实现，插件接入留给 0.1.10；
- 不做自动合并、覆盖远端、强制解锁官方写句柄；
- 不保留旧客户端/旧字段双轨兼容。
