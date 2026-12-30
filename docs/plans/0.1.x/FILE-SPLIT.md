# 0.1.x 大文件拆分：engine.ts 与 client/index.js

> 状态：客户端拆分与新气泡视图已实现（2026-12-27，2026-12-29 文档刷新）：纯搬运与包内分块已通过自动化检查、真实页面回归和旧宿主实机测试；新气泡 API/视图的自动检查、真实页面手动回归也已通过（见 §6）。engine 拆分未实施，明确另行排期，不属于 0.1.9。
> 来源：2026-11-22 session-191 对插件的评审建议（turn 73–78），2026-12-27 恢复整理；本文按当前代码状态整理，不是完成审计。
> 相关：[0.1.x 计划](README.md)、[会话状态分层与重构](../../architecture/SESSION-STATE.md)。
> 排期修正：这不是等到 0.2.0 的工作；现在就作为 0.1.x 之后的插件侧重构立即实施（先定气泡 API，再拆 client；engine 纯搬运单独提交）。

## 1. 目标与当前规模

两个“超大单文件”是当前主要的维护风险：

| 文件 | 2026-12-27 行数 | 问题 |
|---|---:|---|
| `packages/plugin/src/engine.ts` | 3860 | 类型、错误分类、封帧、推送、拉取、附件、远端元数据、探测、cwd 修正混在一起 |
| `packages/plugin/client/index.js` | 7016 | 内联样式 + 手写 `h()` + model/SSE/状态 + 设置页/首启/气泡/底栏/笔记/详情耦合 |

拆分目标：

- 先做**纯搬运、零行为变化**，拆完每个文件小于 1500 行（评审原验收口径）；
- 气泡重做与 `client/index.js` 拆分同批，但**先定气泡组件 API 再搬代码**，避免搬完又推翻；
- `engine.ts` 与 `client/` 可以并行推进，但提交分开、各自验证；
- 不混入协议切换、附件索引方案 B、keybox 或 UI 行为重写之外的改动。

## 2. 总原则

1. **先定接口，再搬运**：尤其是气泡视图，先确定从 status 到 view model 的纯数据边界。
2. **先兼容壳后收缩**：`engine.ts` 可以先保留为 re-export facade，内部实现搬到 `src/engine/`；调用方 import 路径不变。
3. **纯搬运提交不带行为变化**：若搬运过程中发现 bug 或想改行为，单独记问题、单独提交。
4. **每步可验证**：typecheck、plugin/integration 测试、客户端手动回归逐项过。
5. **目标不是简单按行切**：先按职责与依赖方向切；单文件 <1500 行是验收线，不是唯一目的。

## 3. `engine.ts` 拆分

### 3.1 当前职责（按 export 分布）

- 公共类型/常量：`EngineConfig`、`SyncStage`、`SyncProgress`、`SyncDeps`、`SessionSyncReport`、`PullDeps`、`SyncErrorKind` 等；
- 错误分类与 HTTP 错误：`SyncHttpError`、`classifySyncError`、`normalizeBase`；
- 远端元数据/设备探测：`healthCapabilities`、`readRemoteSessionMeta(s)`、`readPeerDevices`、`probeServer`、`verifyPassphrase`、`testConnection`；
- 事件/尾处理：`safeThroughSeqOf`、`canAppendTailMarker`、`lastWorkingDirectoryOf`、`cwdInsideWorkspace`、`cwdNonPortableOf`、`correctCwd`；
- 推送：`syncOnce`、`pushSessionTask`、批次封帧/上传/提交；
- 拉取：`pullSessionTask`、`pullSession`、帧筛选/校验、apply/flush、预热与挂载；
- 附件：`AttachmentBridge`、`localAttachmentStatus`、`sessionAttachmentStatus`、`repairSessionAttachments`、附件收集/索引/修复；
- `warmSessionTask` 与投影预热最小依赖类型；
- cwd 修正/阻塞/未映射/待 apply 等持久状态类型。

### 3.2 目标目录（建议）

```text
packages/plugin/src/engine/
  types.ts         公共类型、常量、SyncStage、报告类型、SyncDeps/PullDeps
  errors.ts        SyncHttpError、classifySyncError、normalizeBase
  frame.ts         封帧/解帧、headerChainHash、尾 marker/safeThroughSeq、cwd 事件辅助
  remote.ts        远端 session meta、healthCapabilities、peers/probe/passphrase/testConnection
  push.ts          syncOnce、pushSessionTask、批次封帧/上传/提交
  pull.ts          pullSessionTask、pullSession、读前/写后流程、warmSessionTask
  attachments.ts   附件收集/索引/状态/修复（不混入方案 B 新索引）
  cwd.ts           cwd 修正与状态类型；必要时含 blocked/unmapped/apply 持久状态辅助
  index.ts         兼容 facade：re-export 旧路径需要的导出
```

说明：

- `vault-sync.ts` 已经是独立模块，不在本次 `engine/` 内重写；只保留与 `engine.ts` 的依赖边界。
- `projection-warm.ts`、`device-info.ts`、`device-lease.ts` 等也已独立；拆分时避免重新耦合回 `engine/`。
- 具体文件边界可在依赖图统计后微调；原则是一个职责一个文件，不机械追求固定名字。

### 3.3 顺序（纯搬运）

1. 抽 `types.ts`、`errors.ts`、常量；
2. 抽 `frame.ts`（封帧/尾处理/cwd 事件辅助）并验证；
3. 抽 `attachments.ts`；
4. 抽 `push.ts`；
5. 抽 `pull.ts`（含 warm）；
6. 抽 `remote.ts` / `cwd.ts`；
7. 最后保留 `engine.ts` 或 `engine/index.ts` 兼容导出。

每一步：

- 旧 `engine.ts` 导出保持原名与语义；
- 运行 `pnpm run typecheck:plugin`、`pnpm run test:plugin`、`pnpm run test:integration`；
- 搬运期间不改协议、不改数据库/状态 schema、不改请求数量或字节数。

### 3.4 `engine.ts` 验收

- 所有旧 import 不报错；
- typecheck + plugin tests + integration tests 全绿；
- 新模块每个 `<1500` 行，无巨大循环依赖；
- 无行为变化（除纯代码位置外，diff 可逐段对照）。

## 4. `client/index.js` 拆分

### 4.1 当前问题

`packages/plugin/client/index.js` 是单个 `window.__ModuleLoader__.load({ id, factory })` 手写 bundle，包含：

- 全部内联 CSS 字符串；
- 纯辅助/格式化/状态派生/标签映射；
- `createModel`、HTTP/SSE、轮询、scheduler 状态；
- 设置页、工作区映射、插件版本、工具链、笔记；
- 首启向导、同步气泡、底栏状态条、会话详情/替换/确认弹层；
- slot 注册与 React `h()` 组件。

并且同步气泡里还并存新旧两套进度条：

- 现行 `status.run.tasks` 的任务型单条分支；
- 旧 `status.sessions` 的上下双条兼容分支 + `lanePercent`/`laneHighRef`/`laneRunRef`；
- 空占位仍使用旧 `.push/.pull` 双条标记。

### 4.2 目标目录（建议）

```text
packages/plugin/client/
  index.js              ModuleLoader factory + apply + slot 接线（尽量薄）
  styles.js             全部 CSS 字符串/设计 token（纯数据）
  model.js              fetchJson / createModel / SSE / 状态订阅 / 同步动作 / 配置动作
  helpers.js            纯格式化、阶段映射、状态派生、设备图标等（也可并入 model.js）
  view/
    shared.js           通用 Field/Switch/Toast/图标等无业务状态组件
    bubble.js           气泡外壳、头部、整轮汇总、展开/收起
    bubble-rows.js      逐会话卡片行、方向/填充/纹理与动画
    sync-bar.js         底部会话状态条（SyncBar/chip/meter/按钮）
    settings.js         同步设置页
    settings-workspace.js  工作区映射面板（若 settings 超 1500 行再拆）
    settings-toolchain.js  工具链/插件版本面板（同上）
    onboarding.js       首启向导
    notes.js            右侧栏笔记 tab
    session-detail.js   会话详情、错误、冲突/替换/确认弹层
  view/ 其他按实际职责再拆
```

约束：

- 单文件 `<1500` 行；
- 不引入新的 UI 框架，继续 React `h()` 手写风格或仅在重建气泡时沿用既有模式；
- 样式全部集中 `styles.js`，不再散落在组件文件内联 CSS 字符串；
- `index.js` 只做装配与导出。

### 4.3 加载/打包方式（实施前先验证）

当前 `package.json`：

- `exports["./client"] = "./client/index.js"`；
- `files` 包含 `client/**/*.js`；
- `client/index.js` 是手写 `window.__ModuleLoader__.load({ id: 'dsh-session-cloudsync', factory })`，不是 ESM。

拆分后的多文件要被 DSH 客户端加载器正确加载，原本有两条路：

1. **DSH package-local chunks**：入口注册的 `deps` 列出 `./client.<name>.js`；chunk 文件是同级 `client.<name>.js`，通过同步 `require('./client.<name>.js')` 解析。
2. **本地打包**：在 `packages/plugin/scripts/` 增加小型 client 打包脚本（如把 `client/src/*.js` 合并成发布用 `client/index.js`），保持 `exports["./client"]` 不变。

**2026-12-27 本机调研：**

- 个人插件 profile 里已安装的第三方插件（`dsh-context`、`dsh-everything-find`、`dsh-ssh-remote`、`dshmarket`）目前都是单客户端文件，没有使用 chunk；
- DSH 内置包确实使用 package-local chunks：例如 `@deepseek-ai/dsh-client-ui-primitives` 的入口 `lib/client.js` 注册 `deps: ['./client.c.js', ...]`；每个 `lib/client.<name>.js` 注册 `id` 同名、`chunk: 'client.<name>.js'`，跨 chunk 用 `require('./client.c.js')`；
- DSH 源码测试夹具 `deepseek-harness/apps/web/tests/fixtures/plugins/fixture-style-scope-addon/` 是手写的多文件示例：`client.details.js` 以 `chunk` 字段注册，`client.js` 里用 `require.async('./client.details.js')` 按需加载。

**兼容性核对（2026-12-27）：**

- `require.async` 与 `chunk` 登记从 `0.2.1-rc.1` 起就存在；
- 入口/分块的 `deps` 预登记与分块间同步 `require('./client.<name>.js')` 由 DSH 提交 `28dfa06`（#9286）加入，首个包含它的 tag 是 `dsh-v0.2.3-alpha.3`；
- 本插件 `engines.dsh` 下限仍是 `>=0.2.1-rc.1`，因此不能把同步兄弟 `require` 作为唯一加载路径。

**最终实现（无 bundler）：**

- `client/index.js` 注册入口，保留全部 14 个分块文件的 `deps` 供新宿主预登记；`apply` 对每个分块调用 `require.async('./client.<name>.js')` 取回 `{ create }`，按拓扑序传入已组装的 `imports` 执行 `run(ctx, modules)`；
- 每个分块只登记 `{ id, chunk, factory }`，不自带兄弟 `deps`；factory 返回 `{ create(imports) }`，不依赖 0.2.3 才有的同步分块 `require`；
- 新宿主由入口 `deps` 预登记分块，`require.async` 只物化；0.2.1/0.2.2 忽略入口 `deps`，完全靠 `require.async` 懒加载，因此无需提高 `engines.dsh` 下限；
- `packages/plugin/tests/helpers/client-loader.mjs` 模拟新/旧宿主；`client-chunks.test.mjs` 校验分块登记、入口 deps 与“无同步兄弟 require”；`client-open-guard.test.mjs` 在新/旧两种加载器下都通过。

### 4.4 先定新的 Bubble API

旧气泡的 `status` 数据同时有 `run.tasks` 和旧 `sessions`，导致两套渲染叠加。新 Bubble 先定义纯 view model：

```js
deriveBubbleView({ status, setup, titleOf, now })
```

输出建议：

```js
{
  title: '正在同步',
  subtitle: '已完成 2/5 · 正在处理 会话C',
  progress: { total: 5, done: 2, running: 1, queued: 2, failed: 0 },
  rows: [
    {
      sessionId,
      title,
      direction: 'pull',     // 只决定箭头与数据流方向
      stage: 'downloading',
      state: 'running',      // queued | running | done | failed | blocked | deferred
      stageText: '下载中',
      detail: '1200 / 3500',
      progress: 0.46,        // 仅 upload/download 用作填充宽度
      error,
    }
  ]
}
```

规则：

- **唯一数据源**：`status.run.tasks`；不再用旧 `status.sessions` 分支生成气泡行；
- 每会话一行，一个方向，不再上下双轨；
- 只有 uploading/downloading 使用方向性进度填充并显示百分比；
- 其余运行阶段满填充，用颜色/纹理表达阶段（避免方向切换时左右闪跳）；
- 顶部只有整轮汇总（`done/total` + 可选一条细总体线），不再画多段下载器条；
- 空状态、单会话等常见情形保持简洁；只读维护性补热不进入同步任务表/性能计数。

视觉状态语言（详见原型 `dev/ui/bubble-cards.html`）：

| 阶段 | 填充/纹理 |
|---|---|
| queued/等待 | 中性底卡，无填充 |
| reading | 满填充，白色扫光（跟数据方向） |
| sealing | 满填充，紫色点阵 |
| verifying | 满填充，青绿色网格 |
| uploading | 蓝色从左→右填充，传输条纹 + 百分比 |
| downloading | 蓝色从右→左填充，传输条纹 + 百分比 |
| committing | 满填充，蓝色脉冲 |
| applying/flushing | 满填充，白色扫光向左 |
| projecting/attaching | 满填充，琥珀色呼吸 |
| done | 满填充，绿色 |
| failed | 无填充，红色描边/淡填充 |
| waiting-* | 无填充，虚线/无底色 + 文案 |

要求保留 `prefers-reduced-motion`：关闭扫光、网格/点阵滚动、条纹移动，只保留静态填充与文字/图标。

## 5. 推荐实施顺序与提交切片

1. **锁定原型与 API**：`dev/ui/bubble-cards.html` 评审通过；新增 `deriveBubbleView`（纯函数）与单测；
2. **客户端加载 spike**：验证手写 chunk 或决定 build bundle；
3. **拆 styles.js**：纯数据搬出，删除旧 `.push/.pull` 双条规则与新 `.task` 的重叠选择器，统一 `.dssync-fill`；
4. **实现新 Bubble 视图**：`bubble.js` + `bubble-rows.js`，删除旧 `sessions.map` 分支、`lanePercent`/`laneHighRef`/`laneRunRef`；
5. **拆 model.js/helpers.js**：SSE/轮询/动作/纯 helper；
6. **拆其他 views**：settings → onboarding/session-detail/notes/sync-bar → shared；
7. **engine.ts 搬运**：独立提交序列，不混入客户端提交；
8. 最后清理旧导出别名和死代码。

每个提交只做一件事；纯搬运与行为变化分提交。拆分期间保持当前 `engines.dsh` 支持范围与非测试文件行为不变。

**2026-12-27 进展：**

- 已完成：步骤 1（`deriveBubbleView` 纯视图模型与单测）、步骤 2（手写分块兼容加载，采用上面的入口 `require.async` 组装方案）、步骤 3（styles 纯拆出并清理旧 `.push/.pull` 布局规则）、步骤 4（新逐会话卡片 Bubble 视图：会话行只展示进度与阶段，错误处理与操作集中在详情卡片，卡片按错误 kind 给出人类说明）、步骤 5 model/helpers/session-state、步骤 6 其他 views 拆分；
- 已完成步骤 1–6；步骤 8 已清理本次范围内的旧同步状态双轨、旧错误条和过期错误文案（见 `STATE-ERROR-CLEANUP.md`）；未做：engine 拆分（步骤 7，另行排期，不属于 0.1.9）；
- 当前 `client/index.js` 532 行，15 个分块最大 `client.detail.js` 828 行，均 `<1500`；未引入打包依赖。
- 开发者已实测真实 DSH 页面加载及旧版本路径，未发现拆分相关问题。

## 6. 验收

- `pnpm run typecheck:plugin`、`pnpm run test:plugin`、`pnpm run test:integration` 全绿；
- `node --check packages/plugin/client/index.js`；
- 手动回归：气泡开关/morph、逐会话状态与错误详情、租约提示、立即同步、设置按钮跳转插件设置详情、首启流程、底栏状态条、笔记 tab、会话详情/冲突操作；
- 目标文件 `<1500` 行；导入路径兼容，无行为回归；
- `client` 如采用 chunk/打包方案，需验证实际 DSH Web 页面加载、HMR 与支持版本范围。

**当前验证状态（2026-12-28）：**

- 已通过：`pnpm run typecheck:plugin`、`pnpm run test:plugin`（274 项）、`pnpm run test:integration`（35 项）、`tests/client-hmr.test.mjs`（2 项：手写分块变化后 stamp 入口）、客户端全部 `node --check`、`client-bubble-view.test.mjs`（`deriveBubbleView`、三层条件与整轮错误摘要）、`client-detail-card.test.mjs`（按错误 kind 的人类说明、分叉与 write-owned 条件）、`client-chunks.test.mjs`、`client-open-guard.test.mjs`（新/旧加载器两种模式）；
- 已通过 MCP fresh 浏览器上下文验证：会话行只显示状态/进度、无行内处理按钮；分叉详情卡片显示“历史分叉”、分叉图与“接受远端 / 仅本地继续”；写入占用详情卡片显示重启 DSH 的完整说明；清理后旧 `.dssync-error` 条消失，服务端不可达时显示新整轮错误摘要「网络不可用 · 已重试 1 次」，原始 `fetch failed` 只在 tooltip；
- 已通过：开发者在真实 DSH 环境手动回归（含旧版 DSH 源码 `0.2.1-rc.1` 与隔离 npm `0.2.2-rc.1` 的安装、加载路径），未发现问题；
- HMR 说明：DSH 的 client HMR 只轮询入口 `client/index.js` 的 mtime/ctime/size 并据此生成 immutable 分块 revision；dev:panel 与 `scripts/dev-dsh.mjs` 现监听 `client/client.*.js` 分块，变更后自动 stamp 入口触发 DSH rebuilt。`dev:panel` 本身需重启一次加载 watcher；engine 拆分本轮明确不做。

## 7. 暂不做 / 待拍板

- 不在本次拆分中实现附件索引方案 B、合并冲突检测、keybox 或协议改动；
- `client` 已采用手写包内分块 + 入口 `require.async` 组装，不再采用本地打包方案；
- 是否同时拆 `src/index.ts`（当前约 3000 行）与 `controller.ts`（约 1400 行）后续再评估，不纳入第一批；
- 引擎拆分本轮明确不做，另行排期；它的提交、验证和回顾与客户端/气泡拆分分开。
