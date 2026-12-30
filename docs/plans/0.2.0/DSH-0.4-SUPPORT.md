# DSH 0.4 支持计划

> 状态：调研与设计稿，2026-12-29；软下限运行时闸门骨架已实现并随 plugin 0.1.9 发布，0.2.0 的 DSH 0.4 适配尚未开始。
>
> 关联：[0.2.0 计划](README.md)、[账号盒子与工作区索引](BOX-INDEX.md)、[0.1.x 三层状态清理](../../records/0.1.x/STATE-ERROR-CLEANUP.md)。
>
> 范围：插件侧适配 DSH 0.4 工作区/环境机制、版本闸门与 0.2.0 盒子绑定调整，以及 0.2.0 服务端/插件兼容边界决策；不改会话加密格式。

## 1. 已确认决策

1. **DSH 0.4 支持放在 0.2.0，与盒子机制一起做**；0.1.x 保持在 `engines.dsh: ">=0.2.1-rc.1 <0.4.0-0"`，不再向 0.1.x 回填 0.4 适配。
2. **0.2.0 的运行时支持下限为 `0.4.0-alpha.1`**（第一个包含 `environment/change` 的发布标签；当前实机验证基线是 `0.4.0-rc.1`）。不再等待是否弃用旧版的 issue：已核实旧 DSH 无法读取 `environment/change`，没有安全降级路径（见 §2.2）。
3. **`engines.dsh` 上限硬限制，下限只是可加载下限**：
   - 0.1.9 保持 `engines.dsh: ">=0.2.1-rc.1 <0.4.0-0"`，运行时支持范围相同；
   - 0.2.0 实现时将改为 `engines.dsh: ">=0.2.1-rc.1 <0.5.0-0"`（尚未修改）；peer 范围保持一致作为元数据；
   - 超过上限由 DSH 在加载前拒绝；低于运行时支持下限的旧 DSH 仍允许插件入口加载，但只显示兼容性说明，不运行任何同步/工具/调度功能。
4. **运行时闸门**：Host 初始化最开始检测 DSH 版本；不支持时只保留版本检测和最小兼容性状态接口，阻止控制器、调度器、Vault、工具、设置、业务 API 等后续初始化。客户端入口同样保持旧版可加载，先查询兼容性状态；不支持时不加载业务分块，只显示说明弹窗。弹窗每次打开/刷新前端都出现，不提供记住关闭，功能保持停用。版本无法判定时也按不支持处理，不静默放行。
5. **0.2.0 不额外同步 DSH 环境记录**（见 §4）。
6. **盒子保留轻量远端工作区节点**：远端工作区作为逻辑分组/显示名/默认落点保留，不把盒子扁平化成无分组的会话列表。
7. **服务端与插件成对升级的硬边界**：服务端 0.2.0 启用新协议前缀 `/v3` 并停止支持旧插件，不保留旧 `/v2` 兼容层，也不维护逐会话最低版本；插件 0.2.0 只连接 0.2.0 服务端。0.1.x 插件继续配 0.1.x 服务端。
8. **软下限策略与加载隔离**：运行时支持范围放在插件 `package.json` 的私有字段 `dshRuntimeSupport`（`min` / `maxExclusive`）；Host 使用极简入口先判定版本，通过后再动态加载完整实现；客户端入口只预登记闸门分块，通过后才加载业务分块。版本读不到、格式非法或兼容性接口失败均按 `unknown` 停用，不静默放行。

## 2. DSH 0.4 机制核对

依据：`deepseek-harness` 工作区和环境相关升级指南、`packages/workspace/workspace`、`packages/session/session-environment`、`.agents/notes/implemented/architecture/2026-12-07-session-environment-profiles.zh.md`。本机实例为 0.4.0 线 `0.4.0-rc.1`。

### 2.1 工作区不再等于目录

旧版（≤0.3）：

- 工作区记录是 `id / path / title / sessionIds`，一个工作区只有一个目录。
- 会话归属靠 `header.cwd === workspace.path`，这个目录也是 `workspace-write` 根。
- 跨仓库项目只能用共同父目录或 `danger-full-access`。

0.4：

- **工作区**只保留 `id / title / defaultEnvironmentId / sessionIds` 等；不再有 `Workspace.path`、`Workspace.status()`。
- **环境**是工作区拥有的一组有序目录：`resources[0]` 为主目录，其余为额外目录；资源目前只有 `{ kind: 'dir', path }`，都在本机。
- 每个工作区恰好拥有一个默认环境，`defaultEnvironmentId` 指向它；目前不共享环境，不提供单独创建/删除环境或改指向其它环境。编辑工作区文件夹就是 `setResources`。
- **会话归属**是显式 `sessionIds` 账目，不再比较 cwd。`attachSession` 可把任何已有会话加入，已属于另一个工作区时抛 `WorkspaceSessionOwnedError`；移动会话是 `detachSession` + `attachSession`。
- 多个工作区可以主目录相同、标题相同，只能靠 `workspaceId` 区分。`resolveByPath` 返回第一个，仅适合“在目录上添加工作区”；`findByMainDirectory` 返回全部；`resolveBySession(sessionId)` 按账目找归属。定时任务/webhook 等需要指定项目时存 `workspaceId`。
- `workspace` 存储域升到 v3，启动时把旧记录改写为“工作区 + 单目录环境”，保留 id、标题、会话和顺序；旧 DSH 读到 v3 会拒绝。

### 2.2 `environment/change` 与旧版 fail-closed

- 环境 id 通过会话事件 `environment/change: { id: string }` 记录。事件只有环境 id，目录留在本机工作区注册表；最后一条事件决定跟随环境，没有事件不跟随任何环境。
- `session-environment` 在 Agent 创建/每轮开始时按环境 id 列目录并过滤（不存在、主文件夹内、被其它保留目录包含的目录去掉），对保留的额外目录通过 `ctx.sandboxPolicy.registerWritableRoot` 只对当前会话授权，并在模型上下文列出。主目录本身由会话工作区和当前 cwd 处理。
- 属于工作区的会话（包括子 Agent 继承创建者环境）在首轮会写入 `environment/change`，即使环境只有一个目录；升级前已存在、属于工作区的会话也会在下一轮补写。修改环境资源不写会话事件，下一轮生效；修改主目录只影响以后新建的会话 cwd，已有会话不移动；删除工作区会删除环境，会话保留悬空事件、不再有额外目录。
- `SESSION_FORMAT_VERSION` 仍是 4，但 `environment/change` 是必需事件，不标 `ignorable`。
- **已核实旧版无法读取该事件**：`dsh-v0.2.1-rc.1`、`dsh-v0.2.2-rc.1`、`dsh-v0.3.0-rc.4`、`dsh-v0.3.0-rc.5` 的 `KNOWN_SESSION_EVENT_TYPES` 都不含 `environment/change`；`validateStoredEvents` 遇到未知且非 `ignorable` 的事件会抛 `SessionFormatUnsupportedError`，拒绝加载整份日志。旧版没有安全降级路径；若在旧设备同步/打开 0.4 工作区会话，会话会被拒绝读取。故 0.2.0 直接提高运行时支持下限，不再等待 issue。

### 2.3 环境 id 不合法时

- **合法字符串但本机没有该环境**（跨设备同步后的正常情况）：DSH 不报错；环境投影保留该 id，`otherDirectories()` 查不到环境返回空，会话仍能打开并使用主目录，只是没有额外目录。
- **空字符串、非字符串或缺少 `id`**：核心持久化层对 `environment/change` 不校验 payload，不会因此拒绝整份日志；环境查找未命中，结果仍是没有额外目录。若缓存投影行被 `stateSchema` 拒绝，会丢弃缓存并从日志重算。
- **`data` 为 null 或非对象**：环境投影执行 `event.data.id` 会抛错，DSH 把 `environment` 投影单元在该会话上停止；`session-environment` 记告警并保持已有目录注册不变。会话日志本身仍可读，其他投影不受影响。
- 结论：无效环境引用不会让 DSH 0.4 拒绝整份日志，最多丢失额外目录或让环境投影告警；旧 DSH 的问题是事件**类型**未知，跟 id 内容无关。

### 2.4 其它依赖检查

- 仍存在并兼容的接口：`sessionPersistence.{create,open,stat,list}`、`SessionHandle.{read,append,flush,close}`、`ctx.sessions.{get,flush,list,prepare}`、`interruptedTurnClosers`、`SessionEvent/SessionId/SessionHeader` 现有字段、`sessionProjections.getProjectionsFromCache`、`sessionProjectionCache.write`、`sessionData.open`、`attachments`、`credentials.resolve`、`settings.describe/mutate`、`shell.resolve/execute`、`tools.register`、`directoryPicker.capability/pick`、`pluginManager.{listBundles,installBundle,updateBundle}`、`connection.fetch.register`、`agent/pre-step`。
- 客户端 `uiWorkspace.openSession`、`uiConversation`、`sessions.list.getSnapshot`/`binding`/`refresh`、`configForms.get`、`pluginNavigation.openBundle`、`sidebarRightTabs`、`remote.settings.mutate`、`remote.credentials.set` 仍存在且当前用法兼容。
- 弃用提醒：`cordis-associate-colon` 指南说明 `'remote.credentials'`、`'remote.settings'` 旧 `.` 服务键仍被 0.4 兼容，但后续破坏性版本会移除；后续可带旧宿主回退迁移到 `remote:credentials` / `remote:settings`（不在本次 0.4 适配范围）。
- 投影缓存路径仍是 `storages/session_projcache/sessions/<id>.json`（per-record）；工作区 v3 的 `sessionIds`/`archivedSessionIds` 清理逻辑仍适用于 `replace-session.mjs`。`dsh-session-environment` 多目录插件使属于工作区的会话首轮必写新事件；同步层按原始事件转发，不拒绝未知类型，但旧 DSH 读取会 fail-closed（见 §2.2）。

## 3. 对插件代码的影响

### 3.1 Host 工作区适配（0.1.x 代码先做也不改变 0.1.x 支持声明）

- `packages/plugin/src/index.ts` 有 16 处 `workspace.path` 直接读取：环境快照/`get_env`、workspaceKey 推导、上传范围、映射候选、拉取后挂载、`createWorkspace`/`bindWorkspace` 返回值、Vault 工作区信息等。
- 统一改为读取工作区主目录：0.4 用 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`，旧版特性探测回退 `workspace.path`；`WorkspaceLike` 加可选 `defaultEnvironmentId`，`WorkspaceRegistryLike` 加可选 `environments`。
- 挂载前按 `resolveBySession` 或扫描 `workspace.sessionIds` 查已有归属：已归属任何工作区就不重新 attach，避免 `WorkspaceSessionOwnedError` 让 pull/追平失败；多个本地工作区同路径时不要按顺序替用户选，保持未分组并记录诊断。只有无归属、唯一匹配或明确绑定时才 attach。
- 路径冲突检查：绑定/查询统一用 `pathKeyOf` 规范化比较，使用 DSH 返回的规范主目录，本地候选按规范化路径去重（0.1.x 仍需保留一次性绑定防冲突；0.2.0 下方可放宽）。
- `get_env` 继续定位为机器环境事实：工作区条目按 DSH 工作区逐条列出主目录（同路径多工作区不去重），不再读 `workspace.path`；若额外列出环境目录，只标为“配置的目录”，不宣称当前会话已授权。当前会话实际额外可写目录以 DSH 运行时上下文为准；工具链探测的 cwd 仍取执行会话的 `header.cwd`，无需改。
- 上述适配在 0.2.0 实机通过后再改 `engines.dsh` 上限。

### 3.2 对 0.2.0 盒子的影响

- 盒子的工作区节点 `{ nodeId, name, sourcePathHint? }` 不变；新工作区节点的 `name` 取 DSH 工作区标题，`sourcePathHint` 取主目录。
- **本机 bindings 从 `nodeId → localPath` 改为 `nodeId ↔ localWorkspaceId`**，路径只做显示快照/迁移兜底；运行时主目录通过 `environments.mainDirectory(defaultEnvironmentId)` 获取。`localWorkspaceId` 只在本机 bindings，不进盒子。
- 0.4 的会话归属不再依赖 cwd，`workspaceKey` 退役后工作区不再是会话同步的硬身份；**一次性绑定可以放宽为可改绑的默认落点映射**（旧版迁移保留保护，通常每个旧路径只有一个工作区；若已有多个同路径工作区由用户选择）。本机绑定变更只影响后续拉取；已有本地会话如需移动由用户/显式操作执行 `detachSession` + `attachSession`，不自动移动。
- 远端工作区在 0.2.0 的新定位是**轻量的逻辑分组/显示名/默认落点**，不再是同步正确性的硬身份或上传/拉取身份的必需概念：多个远端分组可以指向同一本地工作区，同一远端分组的会话也可落在不同本地工作区/未分组。盒子保留工作区节点用于管理台显示和默认落点，不扁平化为无分组的会话列表。
- 盒子会话节点的 `workspaceNodeId` 应从 DSH 真实成员关系（`resolveBySession(sessionId)`，旧版回退 `sessionIds`）取得，而不是按 cwd 推断；用户移动会话时盒子应能更新归属。
- 会话环境记录无法靠盒子迁移：`environment/change` 是源设备环境 id，目标设备找不到；0.2.0 不同步环境记录，不复制/改写该事件。移动会话只会改变分组，不会切换它跟随的环境；当前 `git-repo` 根目录 + 仓库都在主目录下的用法不依赖额外目录，受新机制影响小。

### 3.3 服务端与插件的版本边界

- 服务端 0.2.0 采用**成对升级的硬协议边界**：启用 `/v3` 新协议前缀（具体常量随实现冻结），旧 `/v2` 不再提供服务；旧插件请求返回明确的“客户端版本过旧，请升级插件/DSH”错误，不返回新会话数据。`/v3` 的直接原因是盒子/keybox/独立附件索引取代了旧式会话清单中的工作区、标题、父子/子代理等字段，旧插件无法按预期使用 `/v3` 数据；**这不是 DSH 0.4 新增会话事件导致的协议升级**，新事件兼容属于插件侧运行时闸门/会话格式门控。
- 不维护“逐会话最低插件版本”：旧插件请求不带插件版本、不会识别或服从最低版本字段；服务端也无法判断端到端加密事件里是否含 `environment/change` 等新必需事件。逐会话门槛既挡不住旧插件拉取，也会让旧插件看到的会话无声消失，体验更差。
- 插件 0.2.0 不保留连接旧服务端的回退；启动/健康探测发现服务端不是 0.2.0 协议时走兼容性提示并停用同步。升级集合是 **DSH 0.4 + 插件 0.2.0 + 服务端 0.2.0**；0.1.x 插件 + 0.1.x 服务端保持原有可用性。
- 旧插件没有专门的兼容性弹窗；服务端硬切断后，它最多把明确错误显示为同步失败。这比让旧 DSH 拉到含新必需事件的会话、随后无法加载更安全。旧设备 token、旧服务端会话 ID 和生命周期仍由迁移保留，但旧插件不再获准访问 0.2.0 服务端。

> 以上是自部署服务器 0.2.0 的默认硬边界。**同一协议内**需要让多个插件/DSH 世代并存的服务端（公益服是可能场景）可采用客户端能力上报、服务端逐会话兼容代门控；该机制与 DSH 0.4 接入绑定在 0.2.0 实现，见 [跨版本会话兼容](../../dsh/SESSION-FORMAT-COMPATIBILITY.md)。它不改变 0.2.0 服务端只使用 `/v3` 的决定，只解决同协议内会话事件读写兼容，不替代盒子/索引协议或迁移。

### 3.4 软下限闸门实现（0.1.9）

- `package.json`：`engines.dsh` 是 DSH 的安装/加载硬边界；私有字段 `dshRuntimeSupport: { min, maxExclusive }` 是插件实际支持范围。0.1.9 两者均为 `>=0.2.1-rc.1 <0.4.0-0`；0.2.0 计划为 `engines.dsh: ">=0.2.1-rc.1 <0.5.0-0"` 与 `dshRuntimeSupport: { min: "0.4.0-alpha.1", maxExclusive: "0.5.0-0" }`。
- `src/compat.ts`：只依赖 Node 内置模块的 SemVer 比较与兼容性判定；未知、非法版本或缺失策略均失败关闭；`readPluginCompatibility` 读取自身 manifest，返回 `compatible / reason / pluginVersion / dshVersion / supportedRange`。
- 最小接口 `GET /api/session-cloudsync/compatibility` 在兼容与不兼容两种情况下都可用，响应 `no-store`，不依赖同步配置快照。
- Host：`src/index.ts` 是极简入口，先判定兼容性（`enabled:false` 仍保持静默退出），不兼容时只注册兼容性接口并记录日志；兼容时才动态加载 `src/plugin.ts` 的完整实现。旧 DSH 只需能执行入口，不加载业务模块。
- 配置 schema 单独放在 `src/config.ts`，极简入口仍导出 `Config`，避免入口拆分后丢失 DSH 的配置校验/配置页约束。
- Client：`client/index.js` 的 `deps` 只保留 `client.gate.js`；`apply` 先请求 `/compatibility`，通过后才按原顺序 `require.async` 业务分块。不兼容、`unknown`、接口失败或响应格式错误时只加载 `client.gate.js` 并显示说明弹窗。
- 不兼容时 `client.gate.js` 还注册 `plugins.bundle.config` 的**只读说明页**（key `dsh-session-cloudsync`），不显示任何配置输入或保存控件，防止 DSH 因缺少自定义设置页回退到原始配置编辑页导致误修改；兼容性通过前插件自己的设置页不加载。
- 闸门弹窗只有「关闭」按钮，关闭仅隐藏本次弹窗；不写 localStorage，不恢复功能，刷新/重新打开页面仍出现。
- 版本未知时弹窗标题为「无法确认 DSH 兼容性」，正文明确写出 `dsh-session-cloudsync`，避免用户不知道是哪个插件停止加载。

## 4. 环境同步结论

0.2.0 不维护环境同步，原因：

1. 环境 id 是本机生成的 UUID，目录是本机路径；没有公开 API 能在目标设备按指定 id 创建环境或指定会话改为跟随另一本地环境（目前只有首轮无记录时按工作区归属补写）。
2. 私有改写 `workspace.json` 依赖内部格式，不可作为同步机制；由插件追加第二条 `environment/change` 或修改已有事件会改变共享历史、制造多设备分叉，不可做。
3. 目标设备没有源环境 id 时 DSH 只降级为“无额外目录”，不会阻止会话加载；文档和 UI 可说明“额外目录是本机能力，不随会话同步”。
4. 若未来需要跨设备多目录能力，需 DSH 提供换环境/环境映射/seam 后另行设计；不与 0.2.0 盒子绑定改造混做。

## 5. 实施顺序

1. **版本闸门**（0.1.9 已实现骨架）：Host 极简入口与兼容性状态接口；不兼容时阻止后续初始化；客户端只预登记闸门分块并按兼容性决定是否加载业务分块；旧版入口壳保持可加载。0.2.0 再切换实际运行时支持范围并完成旧版实测。
2. **DSH 0.4 工作区适配**：主目录读取 helper、归属感知挂载、规范化路径冲突检查、`get_env` 输出调整。
3. **盒子绑定/身份调整**：bindings 改为 localWorkspaceId、可改绑默认落点、sourcePathHint/成员关系来源、旧绑定迁移；保留轻量远端工作区节点作为逻辑分组/默认落点。
4. **清理旧宿主兼容**：0.2.0 运行时支持下限提高到 0.4 后，删除 `.path` 回退/旧宿主分支前仍需确保旧版能加载闸门（可保留最小入口兼容，不保留完整业务兼容）。
5. **服务端 0.2.0 硬边界**：启用 `/v3`，停止旧 `/v2` 插件访问并返回明确升级错误；不实现逐会话最低版本；插件 0.2.0 的服务端版本检查同步落地。
6. **验证与发版**：全部插件/集成/HMR 测试 + DSH 0.4 实机（工作区创建/编辑/挂载/列表/绑定/同步/Vault/get_env）+ 旧版加载闸门/弹窗/阻断 + 旧插件连 0.2.0 服务端失败且不返回新会话数据；通过后按发版流程更新 `engines.dsh`、peer 和文档。

## 6. 验证清单

- `engines.dsh` 上限由 DSH 硬拒绝超范围版本；下限仍能加载旧版入口。
- 0.1.9 运行时策略：`0.2.1-rc.1` / `0.2.2-rc.1` / `0.3.0-rc.5` 正常通过；`0.4.0-alpha.1` 以上被当前上界拒绝。
- 0.2.0 目标策略：`0.4.0-alpha.1`（含）至 `<0.5.0-0` 通过；`0.3.x` 及更早显示版本过低弹窗，`0.5.0-0` 及以上被 DSH manifest 拒绝。
- 旧 DSH 版本（如 0.2.1-rc.1/0.2.2-rc.1/0.3.0-rc.5）加载 0.2.0 插件时：只出现兼容性说明；同步、Vault、工具、设置、调度器、业务路由均未初始化；每次刷新前端都弹窗；版本无法探测时同样阻断。
- 0.4 正常支持：工作区主目录/额外目录读取、同路径多工作区、已归属会话不重挂、未归属同路径多匹配不猜测、绑定可改绑、sourcePathHint/成员关系正确、`get_env` 输出与 DSH 运行时上下文一致。
- 环境：未知环境 id 的导入/拉取会话在 0.4 可打开且无额外目录；不得由插件改写 `environment/change` 或修改 workspace 存储。
- 旧版拒绝 `environment/change` 的结论已有源码证据（§2.2）；新增测试覆盖插件闸门与工作区适配，不重复实现 DSH 的日志校验器。
- 服务端 0.2.0：旧 `/v2` 插件请求得到明确升级错误，不返回 0.2.0 新会话/盒子/附件索引数据；旧插件不存在可绕过的最低版本检查；插件 0.2.0 对旧服务端 fail-closed 并提示升级。

## 7. 待拍板

- 兼容性弹窗最终文案；0.2.0 是否同时清理旧 DSH 客户端加载兼容（仍需保留“能加载闸门”的最小事集）。
- 多目录环境跨设备能力若要做，依赖 DSH 后续提供环境映射/换环境能力，另行立项。
- 服务端 0.2.0 对旧插件返回的具体 HTTP 状态码和升级错误文案。
