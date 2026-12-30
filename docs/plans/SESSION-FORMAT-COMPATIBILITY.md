# 跨版本会话兼容：客户端能力上报与逐会话兼容代门控

> 状态：设计稿，2026-12-30。适用于在同一协议内需要兼容多个插件/DSH 世代的服务端部署（公益服是可能的使用场景，自部署也可以采用）。
>
> **不改变 0.2.0 服务端只使用 `/v3`、停止支持旧 `/v2` 插件的决定，也不要求 0.2.0 双线支持 `/v2`。**
>
> 目标：同一协议版本内多个插件/DSH 世代并存时，旧客户端不会拉到无法读取的会话，新客户端可以读取旧会话；不为每个会话事件代际另起一套后端或迁移流程。

## 1. 边界与结论

- 0.4 的 `environment/change` 是必需事件，旧 DSH 读不了；服务端无法解密检查事件，也不能把新会话翻译成旧会话。
- 因此“旧插件能不能看到某会话”必须在**服务端**按兼容代和调用方能力判断；不能依赖旧插件自己检查，也不能更新旧插件。
- 采用**插件实时扫描 + 服务端逐会话记录 `requiredEpoch`**：插件按冻结的兼容规则扫描本地 header 和事件，实时算出该会话实际需要的兼容代；上传时随会话/批次上报。服务端把该值与会话 `requiredEpoch` 取最大值，并按调用方 `readEpochs` 过滤或拒绝。0.1.7 服务端可以先以兼容增量加入这套能力。
- **协议路径版本（`/v2`、`/v3`）与会话兼容代是两条独立的轴。** 0.2.0 升级 `/v3` 的主要原因是账号盒子/keybox/独立附件索引取代了会话清单中散落的工作区、标题、父子/子代理关系等字段，旧插件无法按预期获取和解析这些数据；**不是因为 DSH 0.4 新增了必需会话事件**。以后 DSH 增加新的必需事件时，不需要再增加一条协议路径或一套后端。
- **0.2.0 服务端继续只使用 `/v3`**：旧 `/v2` 插件直接拒绝，旧插件继续使用 0.1.x 服务端；0.2.0 服务端不因为本机制而保留 `/v2` 或同时维护两套协议。本机制只解决会话事件读写兼容，不替代 `/v3` 的盒子/索引数据切换。

### 1.1 与 DSH 日志 `formatVersion` 的区分

DSH 的 `SessionHeader.version`（`SESSION_FORMAT_VERSION`，当前为 4）是**已存储日志的写入格式/表示代际**，不是逻辑会话身份，也不是本文的兼容代。调研见 [DSH formatVersion 升级史与云同步影响](DSH-SESSION-FORMAT-HISTORY.md)。

- DSH 可以把旧格式会话迁移到新格式，同时保持逻辑会话的 `sessionId` 与 `createdAt` 不变；迁移会改写 `formatVersion`，并可能改变事件数量、序号、引用与载荷。
- 当前同步层把 `createdAt + formatVersion` 当作生命周期不变量（`sync-plan.ts`、`engine.ts`、`controller.ts`、blocked API/状态），这会把 DSH 的格式升级误判为“历史分叉/新会话”，属于必须修复的问题；**生命周期身份应移除 `formatVersion`，以 `sessionId + createdAt` 识别逻辑会话**。`formatVersion` 继续保留在 manifest/header 中，作为日志表示代际。
- `formatVersion` 与兼容代是独立的两道门：`formatVersion` 决定客户端能否读取/迁移该日志表示（驱动整会话格式升级流程，见 §4.5）；`requiredEpoch` 决定客户端能否正确读取会话内的实际事件/字段/header 值（事件规则扫描，见 §2.2）。DSH `formatVersion` 升级本身不自动要求兼容代提升；若迁移后的实际内容命中新规则，由扫描得到对应的 `requiredEpoch`。

### 1.2 DSH `formatVersion=4` 内已有破坏性新增

不能把“同一个 `formatVersion=4`”当作一个兼容代。DSH 0.2.1-rc.1–0.4.1-alpha.1 的会话格式版本一直是 4，但已经出现多批旧读取器会拒绝或误读的必需事件、载荷版本、header 和语义变化。完整表由脚本生成并逐项附兼容性证据：[DSH 破坏性会话变更新增表](DSH-BREAKING-SESSION-CHANGES.md)。

因此兼容代必须由**实际会话内容**判定，不能按 DSH 版本范围或插件版本号直接授予。

## 2. 术语

### 2.1 协议路径

- `/v2`：0.1.x 旧插件和 0.1.x 服务端使用的协议，包含旧的会话清单字段、Vault、旧附件索引等。**0.2.0 服务端不提供 `/v2`。**
- `/v3`：0.2.0 起服务端唯一使用的盒子/keybox/独立附件索引协议。0.2.0 服务端在 `/v3` 中不再把工作区、标题、父子/子代理关系等作为旧式会话清单字段提供，旧插件无法按预期使用 `/v3` 数据，因此服务端切换到新协议；这与 DSH 0.4 的会话事件无关。
- 路径只表达线协议/接口大版本，不表达会话兼容代。新协议切换不等于要同时支持 `/v2`。

### 2.2 兼容代（`compatEpoch`）

兼容代是会话内容需要的最低读取能力等级，是全局递增整数；它不是插件版本，不是 DSH `formatVersion`，也不是当前 DSH 版本。

用户界面和文档说明统一使用「兼容代」，不得显示为「会话格式」；`compatEpoch`、`requiredEpoch`、`readEpochs` 是本文采用的名称，线协议头名称（`x-dscs-*`）暂定，实现冻结前可调整。

- 一个兼容代由**规则**定义：某条规则匹配 header 值、事件类型、载荷版本或字段时，认为会话至少需要该代。
- 当前规则与证据见 [DSH 破坏性会话变更新增表](DSH-BREAKING-SESSION-CHANGES.md)。概览：
  - `1`：基线；不命中任何更高代规则。
  - `2`：`team/mode`、具名子代理的 `subagent/catalog` payload `version >= 3`、带 `ownerName` 的 `team/task`。
  - `3`：`workspace-root/change`、`action-cards/decision`。
  - `4`：header `origin: side`。
  - `5`：header `origin: rewind`、带 `host` 的 `workspace-root/change`。
  - `6`：`environment/change`。
  - 后续每发现一批同类破坏性新增，就在规则目录追加下一代；代际编号只增不复用。
- 规则目录随插件/服务端发行版冻结。表里的 DSH 标签只用于说明证据和最早出现版本，**不用于计算 `requiredEpoch`**；同一 DSH 版本写出的会话可以因实际内容不同而得到不同的 `requiredEpoch`。
- 兼容代规则必须覆盖 header、顶层事件类型、载荷版本和必要字段。遇到**未知且非 `ignorable: true` 的必需事件**时，扫描结果必须是 `unknown` 并 fail-closed，不能默认当作基线 1；未知但 `ignorable: true` 的事件对旧读取器安全，不提升兼容代。

### 2.3 插件扫描能力与发版冻结

- 插件发行版冻结自己包含的**扫描规则目录**与 `compatRulesVersion`；旧发行版不需要在运行时“同步提升”新的兼容代编号，也不能识别未来新增的规则。
- 插件仍受 `dshRuntimeSupport`/DSH 加载闸门约束；该闸门决定哪些 DSH 运行时可以加载该插件。兼容代不由运行时版本直接换算，而由插件对本地实际 header/事件扫描得到。
- 如果插件在某 DSH 版本上遇到规则目录无法分类的必需事件，必须返回 `compatEpoch=unknown` 并阻止上传/同步，不能把新事件按旧兼容代放行。
- 新插件发行版可以增加规则并提高 `compatRulesVersion`；这会使旧 receipt 缓存失效并重新扫描（见 §3.3）。

## 3. 插件扫描与上报能力

### 3.1 请求携带

支持该能力的插件在每个请求中带能力头（名称暂定，实现前冻结）。0.1.9/0.1.10 可以先在 `/v2` 携带；0.2.0 的 `/v3` 必须携带，服务端只在 `/v3` 内使用这些能力：

```http
x-dscs-plugin-version: 0.2.0
x-dscs-dsh-version: 0.4.0-rc.1
x-dscs-read-format-versions: 4
x-dscs-read-epochs: 1,2,3,4,5,6
x-dscs-compat-rules-version: 1
```

- `plugin-version` / `dsh-version` 用于诊断、管理台展示和升级提示，不参与兼容代计算。
- `readFormatVersions`：当前插件/当前 DSH 运行时能正确读取或经 DSH 迁移后读取的 DSH 日志 `formatVersion` 集合；与兼容代独立检查。
- `readEpochs`：当前插件/当前 DSH 运行时能够正确读取的**兼容代集合**。服务端只向它返回 `requiredEpoch` 在该集合中的会话（仍受选择范围、生命周期等条件约束）。集合是否包含旧代取决于当前运行时的实际能力，不由 DSH 版本字符串自动推导。
- **不再有按 DSH/插件版本固定的 `writeEpoch`。** 新建/追加请求另行携带本次上传会话/批次扫描得到的 `requiredEpoch`（请求字段或请求头 `x-dscs-required-epoch`，名称待冻结）。服务端用它设置/提升会话的 `requiredEpoch`，并校验该值是服务端规则目录认识的整数。
- 旧插件没有这些头：0.1.x 的 `/v2` 服务端按 `readFormatVersions=[4]`、`readEpochs=[1]` 的基线客户端处理；`/v3` 缺少或格式非法的能力头直接 `400 invalid-client-capabilities`，不默认放行。0.2.0 服务端没有 `/v2` 路由，旧插件会被明确拒绝。
- 旧的 `/v2` 未上报插件可能运行在会写出 epoch 2–5 会话的 DSH 版本上；把它们一律当成 epoch 1 只是保守的读可见性默认值，不能保护旧 DSH 不受它们写入的会话影响。公共/多世代服务端若需要完整保护，必须要求会上报的插件版本或另行限制未上报客户端的写入。

### 3.2 实时扫描规则

插件在把本地会话/批次封帧上传前，对当前会话的 header 和事件执行规则匹配，得到该会话的 `requiredEpoch`：

- **规则来源**：随发行版冻结的版本化规则目录（见 [DSH 破坏性会话变更新增表](DSH-BREAKING-SESSION-CHANGES.md)）；每条规则给出匹配谓词、目标 `compatEpoch`、解释和证据/引入版本。
- **扫描范围**：会话 header（例如 `origin`）以及事件信封/载荷中规则需要的可见元数据。插件本来就在本地持有明文事件，不需要服务端解密；服务端无法验证内容语义，只信任插件上报的扫描结果和链完整性。
- **增量语义**：会话事件只增；首次（或缓存失效）扫描从 seq 0 开始求最大值，之后只扫描 receipt v2 已校验水位之后的新事件，把新命中的最大值与缓存值取 max。
- **未知处理**：遇到规则目录没有覆盖、且 `ignorable !== true` 的必需事件类型/不被识别的载荷版本，返回 `compatEpoch=unknown`，fail-closed（不把未分类内容按基线放行）。`ignorable: true` 的未知事件按 DSH 语义可被旧读取器安全保留，不提升兼容代。
- **与 DSH 运行时版本解耦**：同一插件发行版在不同 DSH 版本上运行，仍按实际事件扫描得到 `requiredEpoch`；不再需要将 DSH 版本映射到写兼容代。`dshRuntimeSupport` 只作为运行时可加载闸门。
- **安全变更**：规则新增/修改会提高插件发行的 `compatRulesVersion`；旧 receipt 必须失效重扫。旧插件发行版遇到新事件未知则 fail-closed，不静默放行。

### 3.3 复用 receipt v2 缓存

不新建独立扫描文件；扩展现有 receipt v2（`packages/plugin/src/receipts.ts`、`state.ts` 的 `SyncReceipt`）的可选字段：

```text
receiptVersion: 2              // 保持 v2，旧 receipt 没有新字段时视为缓存未命中
verifiedThroughSeq             // 复用现有 v2 水解：已完整校验到的本地末事件 seq
compatEpoch                    // 截至该水位、按当前规则目录扫描出的最大 requiredEpoch
compatRulesVersion             // 计算 compatEpoch 时使用的规则目录版本
// 现有 formatVersion、localLastSeq、localEventCount、chain hash 等保持不变
```

- **缓存命中**：同一会话、receipt 可用、`receipt.formatVersion === 当前本地 header.formatVersion`、`compatRulesVersion === 当前规则目录版本`且存在 `compatEpoch` 时，扫描只需从 `verifiedThroughSeq + 1` 起读新增事件，并取 `max(缓存 compatEpoch, 新命中最大值)`。无需为没有新增事件的会话重新扫描整份日志。
- **缓存未命中**：无 receipt、receiptVersion 缺失/损坏、规则目录版本变化、`formatVersion` 变化（DSH 迁移）、header 身份/链变化、`verifiedThroughSeq` 超出当前日志或与当前会话不一致时，从 seq 0 全量重扫；结果写回新的 receipt v2。旧 receipt 缺字段只触发全量扫描，不丢同步状态。
- **写回时机**：扫描结果在成功 push/pull 后用实际落到的水位写入 receipt（与现有 `verifiedThroughSeq`/`verifiedThroughBatchIndex` 同步更新）；若本次扫描结果为 `unknown`，不得写成功 receipt，也不得把该会话/批次上传为可发布的同步内容。
- **拉取方向**：服务端已经保存的 `requiredEpoch` 是远端过滤依据；拉取到新事件后，本地仍按同一规则扫描/缓存，receipt 记录实际本地值，防止后续本地增量上传回退或遗漏。
- **DSH 格式迁移**：DSH 迁移可能改写全部事件和 seq，receipt 的 `formatVersion`/水位不再匹配，必须对新表示全量重扫并按 §4.5 作为新日志表示处理，不能沿用旧表示的扫描缓存。

## 4. 服务端逐会话兼容代门控

### 4.1 元数据

会话 manifest 增加一个明文、单调递增的 `requiredEpoch`（默认 1）；数据库用独立列保存，不复用会话 `formatVersion`。它是会话内容的要求，不绑定到某个 DSH 版本范围；服务端仍单独保存 DSH `formatVersion` 作为表示代际。

0.1.7 可以先只在服务端内部表/明细保存 `required_epoch`，不改旧 `/v2` 响应字段；等 `/v3` 或能力感知接口再向客户端暴露该字段。旧 manifest 缺省按 1 处理。

- 会话创建时：服务端校验上报的 `requiredEpoch` 是已知兼容代，`requiredEpoch = 上报值`。header 的 DSH `formatVersion` 按独立格式层校验/保存，不再要求等于某个 epoch 的绑定值。
- 追加时：客户端上报扫描得到的 `requiredEpoch`；成功后原子更新为 `max(旧值, 上报值)`。上报值低于旧值可以按旧值保持不变，但服务端不得降低 `requiredEpoch`。
- 只读、拉取规划、建立映射都不改变 `requiredEpoch`。
- 幂等重放必须与首次请求携带相同的 `requiredEpoch` 和规则目录版本；幂等记录绑定扫描结果，不能用旧结果的重试绕过升级。
- 服务端规则目录不认识的上报值/规则版本 → `400 invalid-compat-epoch`（或同类稳定错误），fail-closed。

### 4.2 读取

- 所有会话列表、摘要、changes、批量 manifest 入口同时按调用方 `readEpochs` 与 `readFormatVersions` 过滤：`requiredEpoch ∈ readEpochs` 且表示 `formatVersion ∈ readFormatVersions` 才返回。
- 直接按会话 ID 读取 manifest、批次引用或批次数据前执行同样的两项检查；不满足时返回明确的兼容性错误（建议 HTTP `409` 或 `426` + 稳定错误码，例如 `client-epoch-too-old` / `client-log-format-unsupported`），**在返回任何密文/批次引用之前拒绝**，不能返回一个“空会话”让客户端误以为远端是空的。
- 当会话被写入命中更高兼容代规则的事件、`requiredEpoch` 上升时：旧客户端下一次列表/变更必须看到它退出可见范围，而不是再收到更高要求的更新；变更流如何表达“退出可见范围”（删除标记或强制重新列举）需在接口冻结时确定。
- 旧插件本地还留有该会话时，可能认为远端缺失并尝试推送；服务端在创建/追加阶段用 `requiredEpoch` 拒绝，保护会话不被旧客户端覆盖。旧插件可能只显示同步错误，这是可接受的降级。

### 4.3 写入与租约

- 客户端 `readEpochs` 只决定它可读的范围；客户端能写入的 `requiredEpoch` 由扫描结果决定，而不是由 DSH/插件版本常量决定。
- 例如旧客户端 `readEpochs=[1]` 只能读取/追加基线会话；若一次本地写入新事件命中 `environment/change` 规则，扫描得到 6，服务端把 `requiredEpoch` 升为 6，之后旧客户端失去该会话的读写能力；若新 DSH 写入一个未命中任何高代规则的会话，`requiredEpoch` 仍可以保持 1。
- 新客户端只读旧会话不会升级兼容代；只有实际新增/写入命中规则的事件（包括 DSH 自动追加的 `environment/change`）才升级。
- 服务端第一阶段保持账号级单写租约，同协议的多个插件/DSH 世代客户端共用同一把租约；旧、新设备会互相等待，但不会并发写同一账号。以后若要并发，按兼容代/会话拆分租约必须另行设计，不能简单让两代各自独立持锁。

### 4.4 直接访问与旧插件

- 旧插件没有能力字段，无法理解升级提示，也没有可更新的代码路径；服务端只能做到“不返回不兼容数据 + 明确错误”。
- 不建议用 `404` 表示不兼容（可能被当成远端不存在），也不建议返回一个被旧插件忽略的“最低版本”字段；两者都不能阻止旧插件继续尝试写入。
- 附件 blob 本身按会话端点获取；批次/索引引用在会话读接口先按兼容代门控。按 sha256 直取 blob 的通用端点不用于发现会话，首版不把它作为兼容代判断依据。

### 4.5 DSH `formatVersion` 升级：表示代、canonical 与旧代只读

DSH 的格式迁移会改写历史事件（事件数量、序号、引用、载荷和 header 都可能变化），因此不能把迁移后的日志当作旧链上的普通 append。服务端的数据模型必须拆成：

- **逻辑会话**：`sessionId + createdAt`，唯一。
- **日志表示（representation）**：同一逻辑会话在某个 DSH `formatVersion` 下的一份不可变日志表示，拥有自己的 header、事件链、序号、manifest/链哈希和 `requiredEpoch`。同一逻辑会话可同时保留旧格式表示和升级后的新格式表示。

当前服务端一个 `session_id` 只有一行 manifest/链的模型不能表达这一层；实现时需要逻辑会话 + 表示表（或等价的 generation 维度），这是独立于兼容代门控的结构改造。

- **迁移是整会话表示升级**：新 DSH/插件在本地完成 DSH 迁移后，通过独立的格式升级发布提交一份新的完整表示，声明 `sourceRepresentationId`、源 `formatVersion/requiredEpoch`、目标 `formatVersion`、目标表示的 manifest/链哈希及生产设备/DSH/插件信息。它不能走普通 append，也不能复用旧表示的序号链。
- **目标表示重新扫描**：迁移后的新表示用当前规则目录从 seq 0 全量扫描，得到**该新表示自己的 `requiredEpoch`**；它不要求继承或强制提升一个与 `formatVersion` 编号绑定的 epoch。旧表示保留原 `requiredEpoch`。
- **升级必须取得该逻辑会话的写租约并使用 compare-and-swap**：服务端检查 `sourceRepresentationId` 仍是该逻辑会话的当前规范表示；旧设备同时在写、源表示已过期或已被别处升级时拒绝，不能覆盖。
- **首个完整迁移上传成为目标 `formatVersion` 的规范表示（canonical）**；服务端校验逻辑身份 `sessionId + createdAt` 不变、目标格式高于源格式、链/manifest 完整性以及上报的 `requiredEpoch` 是已知规则值。
- **升级完成后旧表示转为只读历史**：旧 DSH 格式设备不能继续写该会话，返回独立的 `client-log-format-upgraded` / “需要升级 DSH/插件”状态，而不是 `history-diverged` 或普通 append 冲突。旧表示保留用于迁移来源、审计和可能的导出，不作为旧 runtime 的自动 fallback；旧格式客户端默认不再收到该会话的普通更新。
- **只读不升级**：新 DSH 只读旧会话（DSH 的只读打开只在内存迁移）不改变远端表示；只有实际产生新写入/完成本地新代际表示后才发布升级。
- **混合 DSH 版本不允许两个格式分支同时自动写入**。如果产品希望旧 DSH 设备继续写旧格式，那只能是显式的分支/fork（各自独立、不可自动合并），不能把同一逻辑会话的两个格式表示当作同一条同步链；本设计按默认策略不开启旧格式写入。
- 存储上旧源表示不删除、不原地改写；保留期限/归档由配额策略决定，但不提供降级兼容保证。

### 4.6 迁移结果不确定性与冲突处理

不能假设“同一旧会话输入在所有设备上迁移得到相同的新表示”。DSH 当前允许的两种情况已经会打破这个假设：

- V3→V4 会读取同存储根目录下直属子 Session 日志，依据子日志证据补齐父会话目录；两台设备上可见的子日志集合不同就可能得到不同的目标表示。
- DSH 允许在目标格式发布后修复或扩展 N→N+1 转换器（只要输出仍兼容目标格式）；已经生成的旧后继文件不会重跑迁移。不同 DSH/迁移器版本对同一旧输入也可能得到不同结果。

服务端看不到明文内容，不能判断哪份迁移结果“语义更正确”，因此采用以下冲突规则：

- 迁移发布绑定源 `sourceRepresentationId`、目标 `formatVersion` 和迁移结果 digest（当前同步封帧是固定 nonce、派生密钥的确定性格式，可直接使用 manifest/链哈希；若未来封帧引入随机性，则需客户端在认证的迁移元数据中提供规范明文 digest，服务端仍只比较、不验证明文）。同时记录产出设备、DSH 版本、插件版本、迁移器版本、`compatRulesVersion`（可获取时）。
- 同一源表示到同一目标 `formatVersion` 的首个完整上传成为 canonical；后续上传：
  - digest 相同：幂等接受，不产生新表示；
  - digest 不同：返回 `format-upgrade-conflict` / 明确的“DSH 日志格式迁移结果冲突”，**拒绝覆盖 canonical，也不把候选混入正常表示列表**。服务端保留源表示、canonical 目标以及冲突摘要/来源证据供管理台排查（是否隔离保存候选完整链由后续策略决定）。
- 冲突设备若本地尚未产生新事件，可以丢弃自己的迁移派生结果，重新拉取 canonical 并以其为准；若已基于自己的迁移结果产生了本地事件，不能自动合并到 canonical，只能保留本地/导出或另开 fork 会话，由用户明确选择。
- 管理台记录独立的“日志格式升级/迁移冲突”历史节点（见 §5.1），包含源/目标 `formatVersion`、源/目标 `requiredEpoch`、源表示、目标表示、产出设备与结果摘要；这与同一格式内的 `compat-raise` 节点分开。

## 5. 与现有会话历史、设备记录和页面的结合

### 5.1 会话历史节点

现有服务端已经在 `session_events` 记录 `create` / `append` / `device-delete` / `archive` / `remove` / `reset` / `restore`（`packages/server/src/session-history.ts` 的 `SessionEventKind`，由 `sessions.ts` 的 `appendSession` 等调用 `recordSessionEvent`），管理台会话历史时间线已支持设备归属。复用这套机制，不另建一份“兼容代变化日志”：

- `SessionEventKind` 增加 `compat-raise`（名称实现前冻结）；`session_events` 当前 `kind` 是普通 TEXT，没有约束枚举，节点复用现有 `device_id / actor_kind / actor_id / detail` 字段。
- `AppendInput` 增加扫描得到的 `requiredEpoch`（来自请求能力/扫描结果）；`appendSession` 在同一事务里比较旧/新 `requiredEpoch`：
  - 新值 `max(旧值, 上报值)`；
  - **只有严格提高** 时写一条 `compat-raise`：`deviceId` 为写入设备，`actorKind='device'`，`events=0`、`bytes=0`（不参与活动热度/同步事件统计），`detail` 记录 `{from, to, pluginVersion?, dshVersion?, compatRulesVersion?}`。
- 首次创建会话时初始 `requiredEpoch` 记在 `create` 节点的 `detail.requiredEpoch` 中（界面示例“创建并上传 · 最低要求兼容代 2”），不为“从无到有”额外造一个提升节点；有旧历史的兼容代 1 会话第一次被兼容代 2 的扫描结果写入时才出现 `compat-raise` 节点。
- **DSH 日志格式升级另设历史 kind**：建议 `log-format-upgrade`（源/目标 `formatVersion`、源/目标 `requiredEpoch`、源/目标表示 digest、产出设备/DSH/插件）与 `log-format-conflict`（冲突候选的来源与 digest）；不把跨 `formatVersion` 的升级混入 `compat-raise`。这些事件只写元数据，不写明文内容。
- 幂等重放、冲突、失败回滚均不得写节点；同一扫描结果重复写入同一会话不增加节点。
- `SessionHistorySummary` 增加当前表示 `formatVersion`、`requiredEpoch`、`compatRaises` 计数（及日志格式升级计数）；`/admin/sessions/:id/history` 以新增字段返回。`packages/server/web/admin.html` 的 `historyEventLabel` 增加「提升最低兼容代」「升级 DSH 日志格式」「日志格式迁移冲突」，`historyEventDetail` 显示 `兼容代 1 → 2（DSH 日志 v4） · 插件 0.2.0 · DSH 0.4.0-rc.1` 或 `DSH 日志 v4 → v5 · 设备 X`，节点用设备颜色并独立显示，不并入 `create/append` 的连续 run。
- 这些字段只在服务端历史接口和管理台展示，不进入旧 `/v2` 客户端响应。为 `sessions` 新增 `required_epoch`（默认 1），实现时按服务端 schema 版本递增处理；设备能力快照也属于新增列/JSON，不改变旧会话数据。

### 5.2 服务器管理台显示

- 会话列表/历史摘要：显示当前表示的 `formatVersion` 与 `requiredEpoch`（例如「DSH 日志 v4 · 最低兼容代 2」），旁边带 ℹ 图标，让管理员知道哪些旧插件不会再看到这个会话；历史时间线中出现上述 `compat-raise`、`log-format-upgrade` 与 `log-format-conflict` 节点。
- 设备面板：在每次鉴权/请求解析上报头后保存最近一次能力快照（建议 `pluginVersion / dshVersion / readFormatVersions / readEpochs / compatRulesVersion / reportedAt`，仅变化时节流写库），设备卡片显示「插件 0.2.0 · DSH 0.4.0-rc.1 · 可读日志格式 v4 · 兼容代可读 1–6」，范围旁带 ℹ 图标；没有上报头的旧设备显示「旧版插件（未上报，按可读日志格式 v4、兼容代 1 基线）」。
- `/admin/devices` 与 `/admin/sessions` 只新增字段；旧管理台/插件不依赖这些字段。设备过期或注销后保留最后快照，标注上报时间，不把它当作会话授权依据。

### 5.3 插件页面显示

- 给 `SyncConfigSnapshot` 增加只读的运行兼容性数据（实现时升快照 `schemaVersion`）：`pluginVersion`、`dshVersion`、`dshSupportedRange`、`compatEpochs`（当前版本已声明的规则目录/目录项说明）、`readEpochs`、`readFormatVersions`、`compatRulesVersion`，以及当前本地会话扫描到的 `requiredEpoch`（如可获得）。数据由 Host 从同一份兼容性判定/规则目录生成，设置页只读统一快照，不在浏览器自行推导。
- `client.settings.js` 增加「运行兼容性」只读区（放在连接/版本信息附近）：
  - `插件 0.2.0 · DSH 0.4.0-rc.1`
  - `DSH 支持范围 >=0.4.0-alpha.1 <0.5.0-0`
  - `当前 DSH 日志格式：v4`
  - `兼容代：可读 1–6（上传时按规则实时扫描）`
- 当服务端在 `/v3` 的会话摘要/状态视图返回 `requiredEpoch` 时，会话列表或当前会话详情可显示「最低兼容代 2」的小标签（旁带 ℹ 图标）；`/v2` 不返回该字段，旧插件不受影响。
- 设置页只展示当前插件/当前 DSH 的能力，不把服务端尚未支持的能力伪装成可用；服务端返回的会话 `requiredEpoch` 才是逐会话事实。

### 5.4 兼容代说明图标（ℹ）与悬停内容

凡是显示“可读兼容代”范围或“会话最低兼容代”的位置，都必须在该范围旁边放一个 **ℹ 图标**（插件设置页、服务器设备面板、会话列表/历史摘要/详情）。鼠标悬停或键盘 focus 时显示多行说明，点击/触屏可展开，Esc 或点外部关闭；不能只有原生 `title`，也不能把解释藏在帮助文档里。

说明内容由**随运行版本发布的兼容代规则目录**生成（服务器、Host/插件各自内置同一套版本化定义；旧版本冻结自己认识的目录，不硬编码在管理台 HTML 或插件 JS 里），只列到当前插件/服务器运行版本已经声明的最高的兼容代：

- 逐项列出每个兼容代，至少包含 `epoch`、扫描规则摘要、解释、最早出现的 DSH 版本/标签（仅证据）、当前运行版本是否支持读取。当前运行版本自己写入时，说明“上传需求按实际事件扫描”。
- 当前 DSH 日志 `formatVersion` 单独显示；明确写出**兼容代不是 DSH 的 `formatVersion`**，也不是插件版本号或 DSH 版本号。
- 若某代不属于当前运行版本可读范围，用“当前版本不支持”标注，不要展示成可选能力；未来版本尚未定义的兼容代不凭空生成解释（只到当前运行版本已发布的目录为止）。
- 示例（插件设置页，悬停/展开后，节选）：

```text
兼容代 2 · team/mode、具名子代理 catalog、team/task.ownerName
  命中这些规则的会话至少需要能理解它们的读取器。
  当前插件 0.2.0 可读取；是否提升由上传事件扫描结果决定。
兼容代 6 · environment/change
  命中 environment/change 的会话需要 DSH 0.4 线读取器。
  早期 DSH 读取器会拒绝整个日志。
当前 DSH 日志格式：v4（兼容代不是 DSH 的 formatVersion）
```

`SyncConfigSnapshot` 的运行兼容性块应包含这份规则目录（或 Host 已按当前运行版本过滤后的目录），插件设置页无需重复维护版本映射；服务器管理台的目录由服务端版本提供。后续新增规则/兼容代时，只在新插件/新服务器版本里追加目录项，旧版本界面只显示自己知道的最大代。

### 5.5 落地顺序

1. 在插件侧实现事件扫描器、冻结规则目录与 `requiredEpoch` 上报；扩展现有 receipt v2 字段（`compatEpoch` / `compatRulesVersion`），复用水位做增量扫描。先让 0.1.9/0.1.10 能上报，0.2.0 的 `/v3` 强制上报。
2. 服务端 0.1.7 先加内部 `required_epoch`、可选头解析、可选的 `compat-raise` 历史和设备能力快照；不改变 `/v2` 响应、不引入 `/v3`。
3. 0.2.0 服务端（`/v3` only）复用该门控与历史节点，并在 `/v3` 摘要/状态响应中暴露 `requiredEpoch`；0.2.0 插件带能力头并展示自己的兼容代范围及 ℹ 说明。
4. DSH `formatVersion` 升级的“逻辑会话 + 多日志表示 + canonical 发布/冲突检测 + 旧表示只读”是独立的较大改造，不在 0.1.7 的兼容增量内；按 §4.5/§4.6 单独实现。

## 6. 与 0.1.7、0.2.0 及 DSH 运行时闸门的关系

- 插件侧的 `dshRuntimeSupport` 闸门阻止不受支持的 DSH 运行插件（见 [DSH 0.4 支持计划](0.2.0/DSH-0.4-SUPPORT.md)）；服务端的兼容代门控是同一协议内的第二层保护，两者互补。兼容代由事件扫描而不是 DSH 版本映射得出。
- **0.1.7 可以先做兼容增量**：服务端仍是 `/v2` only，`/v2` 默认响应形状不变，只新增可选请求头解析、内部 `required_epoch` 元数据和读写门控；0.1.9/0.1.10 插件可开始携带能力头与扫描结果。这样机制在 0.2.0 之前就能先由 0.1.7 服务端验证，而不是等到公益服上线才首次实现。
- **0.2.0 服务端只使用 `/v3`**：0.2.0 因盒子/索引切换拒绝旧插件，继续维护 `/v2` 双线支持被明确排除，不在 0.2.0 的压力范围内。0.2.0 服务端只复用上报/门控层来处理 `/v3` 内不同插件/DSH 世代；旧插件仍留在 0.1.x 服务端。
- 插件 0.2.0 在 `/v3` 声明自己的读能力与规则目录版本；实际写出的 `requiredEpoch` 由扫描得出。0.1.x 插件在 `/v2` 上是基线客户端，但 0.2.0 服务端不服务这些客户端。
- 0.2.0 的密钥/线协议与存储迁移仍需单独安排；不能把本上报机制当成“0.2.0 不需要迁移”或“0.2.0 可以继续支持 `/v2`”的依据。
- 同一 DSH `formatVersion` 内的会话事件演进由扫描规则决定 `requiredEpoch`；DSH `formatVersion` 升级则走 §4.5 的表示升级流程，两个门独立。

## 7. 部署形态与限制

- 本机制不限定公益服：自部署服务器、公共多租户服或其他共享部署都可以采用；它只处理**同一个协议版本内**新旧插件/DSH 世代的兼容代读写兼容，不负责 `/v2` 到 `/v3` 的协议兼容。
- 0.2.0 服务端只有 `/v3`，不保留 `/v2`；需要长期服务 0.1.x 旧插件的部署继续使用 0.1.x 服务端。未来如果公共服要同时服务 `/v2` 旧插件与 `/v3` 新插件，那是独立的网关/多协议部署议题，需要另行设计，不能回填到 0.2.0 服务端。
- 不按每个 `compatEpoch` 分库：同一协议版本的会话都在一个逻辑数据集里，用 `(formatVersion, requiredEpoch)` 检查；同一个逻辑会话的多个 DSH `formatVersion` 表示按 §4.5 作为表示代管理，不按兼容代再拆库。
- 公益服等需要长期保留同协议旧客户端的部署：`/v3` 内旧版 0.2.x 插件可以在公告后长期保留；旧插件没有升级提示能力，需要外部公告/文档辅助。0.1.9/0.1.10 上报扫描结果后，服务端才能准确保护多代共存；未上报旧插件的基线 epoch 1 只是保守读可见性默认，不能作为多世代写入安全保证。
- 每个兼容代规则必须由插件/服务器发行版的规则目录声明；新发现破坏性事件时发布新目录版本。旧发行版不能识别新规则时必须对未知必需内容 fail-closed，而不是默认按基线放行。

## 8. 待拍板

- 能力头和上报字段最终名称（`x-dscs-read-epochs` / `x-dscs-required-epoch` / `x-dscs-compat-rules-version` 等）、单头 JSON 还是多个独立头、README 与协议文档的 WIRE 冻结；
- 不兼容读取的 HTTP 状态码（`409`/`426`）和旧插件错误展示；
- 变更流中“会话退出旧客户端可见范围”的表达方式；
- 未来公共服若同时服务 0.1.x `/v2` 旧插件和 0.2.x `/v3` 新插件，如何单独设计多协议前沿/旧后端网关；0.2.0 服务端本身不做这件事；
- 账号级单写租约是否长期接受跨代等待，还是后续另行设计按兼容代/会话拆锁；
- 插件在首次写入旧兼容代会话前是否提示“旧设备将无法继续同步该会话”，以及是否提供复制/新开会话选项；
- 0.1.7 服务端是否纳入上述能力头/内部 `required_epoch` 兼容增量，以及 0.1.9/0.1.10 插件何时开始携带能力头与扫描结果；
- `compat-raise` / `log-format-upgrade` / `log-format-conflict` 的最终事件 kind 名称、detail 字段、设备能力快照的存储形态与保留期限；
- 插件设置页「运行兼容性」区布局、逐会话 `requiredEpoch` 标签是否进入设置页/详情卡；
- 兼容代规则目录的机器结构（建议与 `scripts/dsh-breaking-rules.json` 同源）、ℹ 说明的最终文案/交互；
- `requiredEpoch=unknown` 时是阻断上传并提示升级插件/DSH，还是保留本地只读并延后队列；以及扫描器对未知载荷版本的判定边界；
- receipt v2 新增字段的最终命名、是否需要把规则目录 hash 固定为 `compatRulesVersion`、以及旧 receipt 失效时全量重扫的性能预算；
- DSH 日志格式升级的多表示数据模型迁移、旧表示保留期限、冲突候选是否在服务端隔离保存完整链，以及管理员是否可显式切换 canonical 表示（首版建议只保留/审计，不自动合并）。
