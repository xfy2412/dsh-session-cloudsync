# dev:panel DSH 版本管理设计

> 状态：已实现（2026-12-27）。
> 相关：[开发控制台说明](README.md)。

## 1. 目标

给 dev:panel 的 A/B 两侧增加独立的 DSH 版本管理，方便在不影响当前全局安装和真实 profile 的前提下测试旧版本或指定源码 ref。

版本来源分三类：

1. 当前全局包；
2. 隔离的 npm 包安装；
3. 源码 fetch/clone 指定 tag 或 branch。

约束：

- 不使用 `git worktree`；
- 不写死本机路径，不依赖个人工作区目录；
- 版本保存目录、源码 clone 目录和源码仓库由开发者自行配置，并保存在本地；
- 所有版本管理操作前必须确保 A/B 没有运行中实例；
- A/B 各自记录最后一次成功运行的版本；
- 降级启动前必须提醒并等待确认。

## 2. 为什么不用 worktree

`git worktree` 共享主仓库的 Git 元数据和工作区状态，在实际开发中容易踩两类问题：

- 在 worktree 中运行 pnpm 会改写 workspace state，之后主仓库的 pnpm 可能尝试“修复”该状态，甚至清理主仓库的 `node_modules/.pnpm`；
- worktree 的 `node_modules` 可能是指向主仓库或 pnpm store 的 junction，直接 `git worktree remove --force` 或递归删除时可能穿过 junction 删除共享依赖。

因此源码版本一律使用独立目录，不复用主仓库的 `.git`、worktree 或 `node_modules`。

## 3. 本地配置与路径

dev panel 的本地状态和配置都不进入 Git。状态目录默认位于仓库根目录下的 `.tmp/dev-console/`（该目录已在 `.gitignore` 中），实际路径从 dev console 自身位置推导，不写死盘符、用户名或工作区目录。

本地配置示例（字段为占位符，不是固定路径）：

```json
{
  "versionsDir": ".tmp/dev-console/versions",
  "sourceRepo": "<Git URL 或本地已有 Git 仓库路径>",
  "sourceFallbackRemote": "<可选的远端回退地址>"
}
```

规则：

- `versionsDir`、`sourceRepo`、`sourceFallbackRemote` 由开发者通过界面或本地配置文件指定；
- npm 包与源码版本统一保存在 `versionsDir` 下：npm 位于 `<versionsDir>/npm/<safe-version>/`，源码位于 `<versionsDir>/source/<safe-ref>/`；
- 默认使用相对仓库根目录的 `.tmp/dev-console/versions`（`.tmp/` 已被 `.gitignore` 忽略）；开发者可以改成任意本地目录并保存；
- `versionsDir` 和 `sourceRepo` 中的本地路径可以填绝对路径，也可以填相对仓库根目录的路径；运行时按仓库根目录解析；
- `sourceFallbackRemote` 为空时，如果 `sourceRepo` 是本地仓库，可读取该仓库的 `origin` 作为回退远端；
- 修改这些配置属于版本管理操作，同样要求 A/B 无运行中实例；
- 所有删除/清理只针对版本注册表中记录、且解析后位于对应配置根目录内的目录，防止通过 `..`、符号链接或手工篡改状态文件删除根目录外的内容。

## 4. 三种运行时来源

### 4.1 全局包

- key：`global`
- 从 PATH 解析 `dsh`，不复制、不改写全局包；
- 版本号通过运行时探测（例如 `dsh --version`）或对应包元数据得到；
- 启动沿用当前 dev:panel 的 `dev-dsh` 流程。

### 4.2 隔离 npm 包

- 目录：`<versionsDir>/npm/<safe-version>/`
- 安装命令按 `npm install --prefix <目录> --no-save --no-audit --no-fund @deepseek-ai/dsh@<version>` 执行；
- 启动：`node <目录>/node_modules/@deepseek-ai/dsh/lib/bin.js ...`；
- key：`npm:<version>`；
- 版本号严格校验 semver，目录名安全编码；不改全局 npm，不碰真实 profile。

### 4.3 源码版本

- 根目录：`<versionsDir>/source/`
- key：`source:<safe-ref>`
- 版本元数据记录开发者填写的 `sourceRepo`、实际使用的 `ref`、实际 fetch 来源、解析出的 `commit` SHA 和构建后的版本号；
- 第一版支持 tag / branch，不承诺任意 commit SHA。

#### 本地已克隆路径

`sourceRepo` 可以填写开发者本地已有的 Git 仓库路径，也可以填写 HTTPS/SSH URL。

本地已有路径只作为 **fetch 来源**：

- 不在原仓库里 checkout、运行安装或修改工作区；
- 不直接运行原仓库的源码；
- 仍然在 `<versionsDir>/source/<safe-ref>/` 下创建独立版本目录；
- 不会复用原仓库的 `.git` 或 `node_modules`。

如果需要直接运行本地开发目录（包括未提交改动），应另行设计“本地工作目录”模式，不混入本版本 clone 流程。

#### 浅层克隆与远端回退

本地已有仓库可能是浅层克隆，缺少远处 tag/commit。流程：

1. 先尝试从本地路径获取目标 ref：
   `git fetch --depth 1 <本地仓库路径> <ref>`；
2. 本地没有该 ref、对象不可达或 fetch 失败时，回退到远端：
   - 优先使用配置的 `sourceFallbackRemote`；
   - 否则读取本地仓库的 `origin` URL；
3. 用 `git fetch --depth 1 <回退远端> <ref>` 获取目标 ref，再 detached checkout；
4. 仍失败时明确报错，提示检查 ref、远端地址或凭据；
5. 不修改开发者原来的本地 clone，不执行 `git fetch --unshallow`、`git gc` 或改变其工作区。

每次安装记录实际使用的来源：

```json
{
  "key": "source:<ref>",
  "ref": "<tag 或 branch>",
  "repository": "<开发者配置的本地路径或 URL>",
  "fallbackRemoteUsed": "<实际使用的回退远端；未回退时为空>",
  "commit": "<实际检出的 commit SHA>",
  "version": "<构建后探测到的 DSH 版本>"
}
```

独立版本目录的获取流程：

1. 在目标目录执行 `git init`；
2. `git fetch --depth 1 <来源> <ref>`；
3. `git checkout --detach FETCH_HEAD`；
4. 读取 checkout 后的 `packageManager`，使用匹配的 pnpm 版本安装和构建；
5. 校验 CLI 入口和依赖存在后才登记为可用版本。

## 5. 版本状态与 A/B 最后运行记录

本地状态放在状态目录的版本状态文件中，不进入 Git：

```json
{
  "selected": { "a": "global", "b": "npm:<version>" },
  "lastRun": {
    "a": { "runtimeKey": "global", "version": "<version>", "at": 0 },
    "b": { "runtimeKey": "npm:<version>", "version": "<version>", "at": 0 }
  },
  "runtimes": {}
}
```

- `selected` 是下一次准备/启动使用的版本；
- `lastRun` 只在该侧启动成功、进入 running 后写入；
- 启动失败、取消降级确认、准备失败都不覆盖上一次成功的 `lastRun`；
- 开发者主动清理某侧 DSH 数据时，同时清空该侧的 `lastRun`；清理另一侧或只清理同步服务端不影响它；
- A/B 各自记录，互不影响；
- UI 每侧同时显示“当前选择”和“上次运行”，并区分运行时来源、版本和 commit（源码版本）。

## 6. 版本管理操作的生命周期约束

### 6.1 操作前必须无运行中实例

以下操作属于版本管理，执行前后端统一检查：

- 安装 npm 包版本；
- 源码 fetch / clone / 构建版本；
- 删除版本；
- 切换某侧选择的版本；
- 修改版本保存目录、源码版本目录、源码仓库或回退远端。

检查 A/B 两侧：

- 没有存活子进程；
- 不处于 `preparing / starting / running / stopping`；
- 没有准备任务进行中；
- 没有版本安装或构建任务进行中。

不满足时：

- UI 禁用版本管理控件并提示先停止 A/B；
- 后端仍返回冲突错误（HTTP 409），不依赖前端单独拦截；
- 不会自动停止实例；开发者手动停止后再操作。

### 6.2 版本任务与启动互斥

版本安装/构建任务进行中时，阻止准备和启动 A/B，避免一半使用旧版本、一半处于安装中的状态。

## 7. 降级启动提醒与确认

降级比较的是**该侧 `lastRun.version`** 与本次 `selected` 运行时解析出的版本，不跨侧比较。

规则：

- 候选版本低于上次运行版本：必须确认才能启动；
- 首次运行（没有 `lastRun`）：不提示；
- 同版本但不同来源（npm 与源码同一版本）：不算降级；
- 已有 `lastRun` 但候选版本无法解析：按需确认，不默默启动。

后端在真正 spawn 前检查：

1. 未确认时返回 409 和降级明细，**不启动任何进程**；
2. 明细按侧列出：上次运行版本 → 本次启动版本、运行时来源、commit（如有）；
3. UI 弹出确认框，默认焦点在“取消”，提醒降级可能影响该侧 `DSH_HOME` 下的 profile 和会话数据；
4. 确认后的请求必须携带对应降级明细（side、lastRun、candidate）；后端重新计算并校验一致后才启动；
5. 用户取消则整个启动请求取消；“启动两套”中只要有一侧需要确认，就一起确认，取消时两边都不启动；
6. 启动成功后更新该侧 `lastRun`。

## 8. dev panel 运行时适配

当前 dev:panel 把 `dsh` 和 `scripts/dev-dsh.mjs` 写死在准备/启动流程里，需要抽出运行时描述：

```text
global:
  command = dsh
  launcher = 现有的 dev-dsh 流程

npm:
  command = node
  prefixArgs = [<版本目录>/node_modules/@deepseek-ai/dsh/lib/bin.js]

source:
  command = node
  prefixArgs = [--import, tsx/esm, apps/cli/src/bin.ts]
  cwd = <versionsDir>/source/<safe-ref>
```

适配点：

- `runDsh`：`plugin add` 和额外插件安装都使用当前侧选中的运行时 CLI；
- `startSide`：
  - global 继续走现有 `dev-dsh`；
  - npm/source 直接 spawn 对应 CLI；
  - `workspace-controller` 的 overlay 由 dev panel 自己写入侧目录的 `overlay.yml`，不依赖 `dev-dsh` 代写；
  - 启动参数保持 `--profile web --patch <overlay> --port <port> --home ... --documents ...`；
- `sideState` 增加 runtime key、版本、是否可用；
- 每侧记录 `installedRuntime`，切换版本后下次准备强制重新安装本地插件；
- 清理某侧数据时重置 `installedRuntime` 并清空该侧 `lastRun`，但不清其它已安装版本或其它侧记录；
- 停止实例继续按进程树处理，保证 dev panel 子进程及其子进程退出。

## 9. UI 结构

header 增加“DSH 版本”入口，打开管理面板：

- **本地配置区**
  - 版本保存目录（npm 包与源码版本统一使用）
  - 源码仓库地址/路径
  - 可选远端回退地址
  - 保存配置（无运行中实例时才保存成功；运行中点击会在按钮旁提示先停止实例）
- **已安装版本**
  - 全局包（固定）
  - npm 版本
  - 源码版本（显示 ref、实际 commit、是否用了远端回退）
  - 状态/错误、删除按钮
- **A/B 版本选择**
  - 版本下拉框位于 A/B 各自实例卡片头部、“启动”按钮旁边，不放在版本管理对话框里；
  - 实例卡片 URL 行显示该侧上次运行版本，悬停可看来源和时间；
  - 实例运行中时后端拒绝切换，并在版本管理对话框显示原因
- **安装区**
  - npm 版本号安装
  - 源码 ref 安装（可使用本地已克隆仓库作为来源）
  - 安装中/成功/错误状态；安装中的条目显示阶段和开始时间，并提供“取消”按钮
- **降级确认弹窗**
  - 列出两侧的 `上次运行 → 本次启动`
  - 取消 / 确认
  - 默认焦点在取消

路径输入框旁提供“选择目录”按钮。浏览器原生文件选择器不会暴露所选目录的绝对路径，因此该按钮调用 dev console 服务端，在同一台开发机上打开系统原生目录对话框，再把选中的路径回填到输入框；仍需点击“保存路径配置”才会生效。

### 9.1 本地接口

- `GET /api/versions`：版本配置、已安装条目、安装任务与可管理状态；
- `POST /api/versions/settings`：保存 `versionsDir`、`sourceRepo`、`sourceFallbackRemote`；
- `POST /api/versions/install`：`{ source: 'npm' | 'source', value }` 安装版本；
- `POST /api/versions/remove`：`{ key }` 删除本地版本；
- `POST /api/versions/cancel`：`{ key }` 取消正在安装的版本（终止安装进程树并清理半成品）；
- `POST /api/versions/select`：`{ side: 'a' | 'b', key }` 切换某侧选择；
- `POST /api/pick-directory`：`{ initial }` 打开本机系统目录选择器并返回 `{ path }`；
- `POST /api/start`、`POST /api/start/:side`：启动前检查降级；未确认时返回 HTTP 409 和
  `{ code: 'downgrade-required', downgrades: [...] }`，确认后把返回的 token 放进
  `{ confirmDowngrade: { a: '...', b: '...' } }` 再请求。

## 10. 失败处理与清理

- 安装或构建失败或被取消：清理本次半成品目录，记录错误，不影响其它版本；dev panel 退出时会终止仍在运行的版本安装子进程；
- 远端回退失败：错误信息包含本地路径、回退远端、ref 和失败阶段；
- 删除非注册表目录、根目录外路径或正在使用的版本：拒绝；
- 版本配置/状态损坏：启动时忽略无效记录并报告，不执行未经验证的删除；
- 不删除开发者原来的本地 clone；
- 不提供“自动清理所有版本”的隐式行为。

## 11. 暂不做

- 第一版不支持任意 commit SHA 作为源码 ref；
- 不直接运行本地开发工作目录；
- 不使用 `git worktree`；
- 不自动卸载或修改全局 npm 包；
- 不在版本安装/删除时自动停止运行中的 DSH 实例。

## 12. 验证状态与建议场景

尚未编写自动化测试。开发者已在真实 dev:panel 中实测源码版本 `dsh-v0.2.1-rc.1` 与隔离 npm 版本 `0.2.2-rc.1` 安装成功；其余场景按下面清单继续回归。

1. 当前全局包正常准备和启动；
2. 隔离 npm 安装旧版本，确认不修改全局包；
3. 源码版本从远端 URL、本地完整 clone、本地浅层 clone 分别安装；
4. 本地浅层 clone 缺少目标 ref 时回退到 `origin` 或显式远端成功；
5. 本地浅层 clone 无可用远端时给出明确错误，原仓库未被修改；
6. A 用当前版本、B 用旧版本同时运行，两侧 `DSH_HOME`、端口、插件安装互不影响；
7. 运行中执行安装、删除、切换版本或修改路径被拒绝；
8. A 上次运行高版本、本次选低版本启动时弹出确认；取消不启动，确认后成功启动并更新 `lastRun`；
9. A/B 各自记录 `lastRun`，一侧降级不影响另一侧提示；
10. 重启 dev panel 后，本地配置、已安装版本、两侧选择和最后运行版本仍保留。
