# 双实例控制台：会话场景夹具设计

> 状态：2026-12-27。已实现场景框架、`/api/import-session`、UI 场景选择、`benchmark-large`，以及多会话 `remote-ahead-pull` / `local-missing-pull` 的两阶段准备态（先完成开机基线同步，再追加大量远端事件，等待摘要缓存过期后交给用户手动触发，不自动拉取）；`write-owned-multi`、完整 hold/release 时序断言待实现。
> 目标：把现有“导入大会话”升级为“导入会话（场景夹具）”，用于验证同步状态、hold/释放、队列优先级和 composer 保护；原 `Benchmark 69k` 保留为大会话读写性能场景。

## 1. 为什么需要场景

现有 `dev/console/server.mjs` 的 `importLargeSession()` 只做一件事：

- 停止选中的 A/B 实例；
- 用 `tests/fixtures/shapes/b0e-69587.trace.json` 生成约 69k 事件 / 52 MB 的 `Benchmark 69k`；
- 写本地 artifact、`workspace.json`，清投影缓存，然后重启实例。

它适合大会话读写性能/大请求测试，但不足以验证：

- 规划期 `plan.remote-ahead` 发布和 composer 立即禁用；
- 计划完成后多个 pull 任务是否立刻尝试 hold；
- 每个 pull 完成后是否立即按会话释放、恢复 composer，而不是等整个队列；
- pull 优先于 push；
- 一个 hold 失败是否保持 relation/composer 禁用且不阻塞其他任务；
- 服务端-only 会话（`plan.local-missing`）和冲突/用户决定场景。

## 2. 第一块范围

只做“导入会话 + 场景夹具”：

- UI 文案 `导入大会话` → `导入会话`；
- 弹窗增加场景选择，再选 A/B 侧；
- 场景可执行 setup（本地导入、服务端种子、插件配置）和 assert；
- 原 Benchmark 69k 作为一个场景保留；
- 暂不做实时状态时间线面板、iframe 自动操作、复杂 fault injection。

## 3. 场景定义

新增 `dev/console/scenarios.mjs`（规划文件名），每个场景是一个受控对象，不是任意用户脚本：

```js
{
  id: 'remote-ahead-pull',
  label: '远端领先并拉取',
  description: '多个本地旧副本 + 远端较新，验证规划期 hold、pull 优先和按会话释放',
  async setup(ctx) { ... },
  async assert(ctx) { ... },
}
```

`assert(ctx)` 返回结构化结果：

```js
[
  { name: 'plan-relation', ok: true, detail: 'all 3 sessions are plan.remote-ahead' },
  { name: 'hold-all-before-execute', ok: true, detail: '...' },
]
```

### setup/assert 可用 helper

- `importLocalSession(side, fixture)`：写临时 DSH home 的会话 artifact 和 `workspace.json`；
- `seedRemoteSession(...)`：把会话种子直接写入 console 启动的本地同步服务端，或通过本地临时同步 push 产生远端会话；
- `setPluginConfig(side, { syncSessionIds, autoSync, includeSubagents, intervalMs, ... })`：只修改 `.tmp/dev-console/<side>/home` 临时 profile 的插件配置，再重启该侧；
- `stopSide` / `startSide` / `restartSide`；
- `waitForStatus(side, predicate, timeout)`：轮询插件状态；
- `readPlan(side)` / `readReceipt(side)`：读取临时侧 `last-plan.json`、`state.json`；
- `assert` helper 收集逐条 PASS/FAIL，失败也继续执行其余断言。

外部同步服务端模式（`DEV_CONSOLE_SYNC_SERVER`）下，需要服务端种子的场景应明确报错“需要 console 本地同步服务端”，不能静默跳过。

## 4. 场景列表

### 4.1 `benchmark-large`：大会话读写性能

- 保留现有 `Benchmark 69k` 夹具和附件；
- 用于大会话读写、请求数、阶段耗时、阶段文案（加密中/上传中/提交中）测试；
- 不做同步方向/状态断言，结果以性能/可完成性为准。

### 4.2 `remote-ahead-pull`：多会话拉取队列

**必须包含多个会触发任务的 pull 会话**，否则无法测试“规划完成立即全部 hold”和“完成后对应任务立即释放”。

> 实现为两阶段准备态：阶段 1 的 `localEvents < baselineEvents` 让开机自动同步先追平小幅基线并写 receipt；阶段 2 在目标侧运行中用其当前同步租约追加到大量事件（11906 / 7914 / 4986），插件 `autoSync=false`，等待 15s 远端摘要缓存过期后返回 `manualSyncRequired: true`。自动断言只检查基线 receipt；后续 hold/release 由用户手动触发观察。

同一侧（例如 B）准备三个本地已存在、远端领先的会话：

| 会话 | 本地 | 远端 | 作用 |
|---|---|---|---|
| `pull-large` | 旧副本 | 新版本，事件多/文件大 | 首个执行，占用时间长，让后续任务排队 |
| `pull-medium` | 旧副本 | 新版本，中等大小 | 验证排队期间已被提前 hold |
| `pull-small` | 旧副本 | 新版本，小 | 验证小任务结束立即释放 |

可再增加一个本地领先的 `push-1`（属于同一侧/其他选中根），用于验证 pull 全部优先于 push。

断言目标：

1. 规划完成、执行尚未开始（或首个大 pull 正在运行）：
   - 三个会话均为 `plan.remote-ahead`；
   - composer/执行态已据此禁用；
   - 三个本地已有文件的会话都已尝试 hold，而不是等轮到任务才 open。
2. `pull-large` 运行期间：`pull-medium` / `pull-small` 仍保持预占；三者 composer 继续禁用。
3. `pull-large` 完成后：
   - 立即释放 `pull-large` 句柄；
   - 该会话变 `plan.in-sync` + `exec.succeeded`，composer 立即恢复；
   - 其他 pull 仍保持禁用/排队。
4. `pull-medium` 完成后：只释放并恢复该会话，不等 `pull-small` / `push-1`。
5. 所有 pull 完成后才执行 `push-1`。

### 4.3 `local-missing-pull`：多个远端-only 会话

准备多个仅在服务端存在、本地不存在的会话：

- `missing-large`、`missing-medium`、`missing-small`。

> 实现为两阶段准备态：目标侧先空启动，等插件开机同步完成/页面就绪后，再用目标侧当前租约写入 3 个远端-only 大版本（11906 / 7914 / 4986），等待 15s 缓存过期后返回 `manualSyncRequired: true`，不自动拉取。

断言：

- 规划关系为 `plan.local-missing`；
- 本地没有文件，不调用 hold（没有本地写句柄可占）；
- 按约束创建/挂载，完成一个后该会话进入 `plan.in-sync` + `exec.succeeded`；
- 不因一个会话创建/拉取较慢而等到最后才更新前面会话的状态。

### 4.4 `write-owned-multi`：多队列中单会话被官方占用

在多个 pull 任务中，只让其中一个会话（例如 `pull-medium`）先被 DSH 官方打开，再触发同步：

- 该会话 hold 失败，执行结果显式记录 `exec.write-owned`；
- `relation` 保持 `plan.remote-ahead`，`resolution` 为 `null`，composer 仍禁用；
- 其他 `pull-large` / `pull-small` 仍能正常 hold、拉取、释放；
- 一个会话 hold 失败不阻塞其他会话，不产生全局错误退避（或按实现语义明确记录）。

## 5. 可观察点与断言

状态快照能验证 `relation` / `execution` / `resolution`，但为了验证真实写句柄时序，需要可观察事件。建议：

- console 的 dev log 收集器记录：
  - `hold:ok <sessionId>`
  - `hold:failed <sessionId> <reason>`
  - `release:<sessionId>`
  - 以及任务 `execute:start/done` 时间戳；
- 或增加 dev-only 的 hold 状态探针，让场景 assert 查询某时刻哪些 sessionId 被占用。

多队列场景应按时间戳断言顺序，例如：

```text
plan-done < hold:large < hold:medium < hold:small < execute:large
execute:large-done < release:large < execute:medium
```

## 6. UI/API

- 顶部按钮：`导入会话`；
- 弹窗第一行选择场景，下面选择 A/B 侧；
- 保留说明：`Benchmark 69k` 是大会话读写性能场景；
- API 首版：

```text
POST /api/import-session
{ "scenarioId": "remote-ahead-pull", "sides": ["b"] }
```

响应：

```json
{
  "ok": true,
  "imported": [],
  "assertions": []
}
```

- 旧 `/api/import-large` 可保留一段时间作为 `benchmark-large` 的别名，但 UI 不再使用旧文案；
- 弹窗关闭后在日志面板显示断言逐条 PASS/FAIL。

## 7. 暂不做 / 后续

- `diverged`、`local-only`、`resolution` 恢复等场景；
- 实时状态时间线面板；
- 通过 iframe/浏览器自动操作 DSH 页面；
- 外部同步服务端的远程种子（首版要求 console 本地服务端）；
- 完整网络 fault injection / 延迟代理；
- 自动提交或修改真实用户 profile/凭据。

## 8. 建议实施顺序

1. 改名 + 场景框架（`scenarios.mjs`、helper、`/api/import-session`）；
2. `benchmark-large`（把现有导入逻辑迁入场景）；
3. `remote-ahead-pull` 多会话（先跑通本地导入 + 服务端种子 + 配置修改）；
4. `local-missing-pull` 多会话；
5. `write-owned-multi`（需要官方打开会话的控制面）；
6. 补断言事件/探针与剩余状态场景。
