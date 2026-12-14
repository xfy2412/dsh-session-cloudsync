/**
 * 同步状态快照：宿主内部状态到客户端可读 JSON 的稳定投影。
 *
 * 快照只含非敏感字段，可以直接由 `/api/session-cloudsync/status` 返回；token /
 * passphrase 永远不出现在这里。
 *
 * @module dsh-session-cloudsync/status
 */
import type { PendingApply, SessionCompression, SyncErrorKind, SyncStage } from './engine.ts'

/** 一个方向的稳定阶段。 */
export type SyncDirectionPhase =
  | 'planned'
  | 'transferring'
  | 'committing'
  | 'applying'
  | 'done'
  | 'up-to-date'
  | 'deferred'
  | 'skipped'
  | 'failed'

/** 一个会话在最近一轮同步中的一个方向。 */
export interface SyncDirectionStatus {
  /** 会话 id。 */
  readonly sessionId: string
  /** 这个结果来自推送还是拉取。 */
  readonly direction: 'push' | 'pull'
  /** 稳定阶段。 */
  readonly phase: SyncDirectionPhase
  /** 当前细分阶段（若有）。 */
  readonly stage?: SyncStage
  /** 引擎原始状态，保留给诊断和精确标签。 */
  readonly status: string
  /** 本方向计划处理的事件数。 */
  readonly totalEvents: number
  /** 本方向已完成的事件数。 */
  readonly doneEvents: number
  /** 尚未完成/等待其他方向的事件数（例如 push 看到 remote-ahead）。 */
  readonly pendingEvents?: number
  /** 推送的批次数。 */
  readonly batches?: number
  /** 拉取应用的事件数。 */
  readonly applied?: number
  /** 推送的密文字节数。 */
  readonly bytes?: number
  /** 会话封帧的压缩状态。 */
  readonly compression?: SessionCompression
  /** 本地尾巴是否有未闭合的 turn。 */
  readonly tailOpen?: boolean
  /** 最后 cwd 是否在工作区外；只做本地警告，不影响哈希/同步身份。 */
  readonly cwdNonPortable?: boolean
  /** 远端 manifest 的 workspaceKey（若有）。 */
  readonly workspaceKey?: string
  /** 失败分类。 */
  readonly kind?: SyncErrorKind
  /** 失败说明。 */
  readonly error?: string
}

/** 一个会话的聚合阶段。 */
export type SyncSessionPhase =
  | 'planned'
  | 'running'
  | 'done'
  | 'deferred'
  | 'blocked'
  | 'failed'
  | 'skipped'

/**
 * 单会话同步状态：只读规划得出的方向与差值，供会话状态条使用。
 *
 * 与 `SyncDirectionStatus` 不同，它描述“规划看到的当前差异”，
 * 不依赖是否刚跑过一轮同步。
 */
export interface SessionSyncView {
  /** 会话 id。 */
  readonly sessionId: string
  /** 所属根会话 id。 */
  readonly rootId: string
  /** 在会话树中的深度（0 = 根）。 */
  readonly depth: number
  /** 规划动作。 */
  readonly action: 'none' | 'push' | 'pull' | 'skip'
  /** 规划原因。 */
  readonly reason: string
  /** 本地末事件序号；未知时为 null。 */
  readonly localLastSeq: number | null
  /** 远端末事件序号；未知时为 null。 */
  readonly remoteLastSeq: number | null
  /** 远端链头哈希；未知时为 null。 */
  readonly headChainHash: string | null
  /** 会话格式版本。 */
  readonly formatVersion: number | null
  /** 分叉阻塞说明；未阻塞时为 null。 */
  readonly blocked: string | null
  /** 是否已在上传白名单里（开关状态）。 */
  readonly upload: boolean
  /** 会话在本进程是否已打开（live）。 */
  readonly live: boolean
  /** 尾未闭合（正在生成/工具执行中）：推送只到安全边界。 */
  readonly tailOpen: boolean
}

/** 一个会话在所有方向上的聚合状态。 */
export interface SyncSessionStatus {  /** 会话 id。 */
  readonly sessionId: string
  /** 聚合阶段。 */
  readonly phase: SyncSessionPhase
  /** 当前优先展示的细分阶段。 */
  readonly stage?: SyncStage
  /** 推送方向。 */
  readonly push?: SyncDirectionStatus
  /** 拉取方向。 */
  readonly pull?: SyncDirectionStatus
  /** 尚未完成的事件数。 */
  readonly pending: { readonly upload: number; readonly download: number }
  /** 两个方向计划处理的事件总数。 */
  readonly totalEvents: number
  /** 两个方向已完成的事件总数。 */
  readonly doneEvents: number
  /** 会话是否在本进程 live。 */
  readonly live: boolean
  /** 本地尾巴是否开放。 */
  readonly tailOpen: boolean
  /** 推送是否看到远端领先。 */
  readonly remoteAhead: boolean
  /** 会话封帧的压缩状态。 */
  readonly compression?: SessionCompression
  /** 是否等待 cwd 决策。 */
  readonly cwdPending: boolean
  /** 未映射的远端工作区。 */
  readonly unmapped?: { readonly workspaceKey: string; readonly label?: string }
  /** 分叉阻塞。 */
  readonly blocked?: BlockedSessionView
  /** 用户对分叉的决定。 */
  readonly decision?: BlockedDecisionView
  /** 最后更新时间。 */
  readonly updatedAt: number
}

/** 一个同步任务的方向。 */
export type SyncTaskDirection = 'push' | 'pull'

/** 一个同步任务的状态。 */
export type SyncTaskState = 'checking' | 'queued' | 'running' | 'deferred' | 'failed' | 'blocked' | 'done'

/** 气泡里的一条本轮任务；不再表示完整会话列表。 */
export interface SyncTaskView {
  /** 稳定 ordinal，只用于展示排序。 */
  readonly ordinal: number
  /** 会话 id。 */
  readonly sessionId: string
  /** 所属根会话 id。 */
  readonly rootId: string
  /** 子代理的父会话 id。 */
  readonly parentSession?: string
  /** 父链深度。 */
  readonly depth: number
  /** 本轮唯一方向。 */
  readonly direction: SyncTaskDirection
  /** 任务状态。 */
  readonly state: SyncTaskState
  /** 当前细分阶段（加密、写入、落盘等）。 */
  readonly stage?: SyncStage
  /** 为什么需要这一方向。 */
  readonly reason: 'local-ahead' | 'remote-ahead' | 'local-missing' | 'remote-missing' | 'checking' | 'blocked'
  /** 计划处理的事件数。 */
  readonly totalEvents: number
  /** 已完成的事件数。 */
  readonly doneEvents: number
  /** 0–1 的单个方向进度。 */
  readonly progress: number
  readonly totalBytes?: number
  readonly doneBytes?: number
  readonly error?: string
  /** 任务失败分类；用于详情卡片和续跑判断。 */
  readonly kind?: SyncErrorKind
  /** 会话生命周期；失败时把 blocked 绑定到这一代会话。 */
  readonly createdAt?: number
  readonly formatVersion?: number
}

/** 手动同步的校验进度。 */
export interface SyncScanView {
  /** 已检查会话数。 */
  readonly checked: number
  /** 需要检查的会话总数。 */
  readonly total: number
  /** 当前正在校验的会话。 */
  readonly currentSessionId?: string
}

/** 当前一轮同步的元数据。 */
export interface SyncRunView {
  /** 递增的 run id。 */
  readonly id: number
  /** 触发来源。 */
  readonly trigger: 'startup' | 'auto' | 'manual'
  /** 当前状态。 */
  readonly state: 'idle' | 'running' | 'finished'
  /** 当前 run 的模式。 */
  readonly mode?: 'auto' | 'manual'
  /** 本轮范围：整轮同步，还是单会话定向操作。 */
  readonly scope?: 'round' | 'session'
  /** 当前 run 的阶段。 */
  readonly phase?: 'scanning' | 'transferring'
  /** 手动同步的校验进度。 */
  readonly scan?: SyncScanView
  /** 本轮任务表。 */
  readonly tasks?: readonly SyncTaskView[]
  /** 开始时间。 */
  readonly startedAt: number | null
  /** 结束时间。 */
  readonly finishedAt: number | null
}

/** 调度器的客户端视图。 */
export interface SyncSchedulerView {
  /** 是否开启自动同步。 */
  readonly autoSync: boolean
  /** 自动同步间隔。 */
  readonly intervalMs: number
  /** 下一次自动同步时间。 */
  readonly nextRunAt: number | null
  /** 退避截止时间。 */
  readonly backoffUntil: number | null
}

/** 最近一次错误。 */
export interface SyncErrorView {
  /** 稳定分类。 */
  readonly kind: SyncErrorKind
  /** 可读消息。 */
  readonly message: string
  /** 发生时间（epoch ms）。 */
  readonly at: number
}

/** 一个需要人工处理、不能继续写入的会话。 */
export interface BlockedSessionView {
  /** 会话 id。 */
  readonly sessionId: string
  readonly createdAt: number
  readonly formatVersion: number
  /** 为什么阻塞；当前只有分叉会进入这里。 */
  readonly kind: SyncErrorKind
  /** 可读原因。 */
  readonly message: string
  /** 记录时间（epoch ms）。 */
  readonly at: number
}

/** 一个已经由用户决定、当前不再硬阻塞的会话。 */
export interface BlockedDecisionView {
  readonly sessionId: string
  readonly createdAt: number
  readonly formatVersion: number
  readonly action: 'ignore'
  readonly message: string
  readonly at: number
}

/** 全局单写者租约状态；本机没有 held 时只拉取、不上传。 */
export interface DeviceLeaseView {
  /** 当前租约状态。 */
  readonly state: 'held' | 'foreign' | 'lost' | 'unconfigured'
  /** 租约到期时间。 */
  readonly leaseUntil?: number
  /** 持有该租约的设备（服务端返回错误时通常不可得）。 */
  readonly ownerDeviceId?: string
  /** 最近一次成功续租时间。 */
  readonly lastRenewAt?: number
  /** 最近一次申请/续租错误。 */
  readonly error?: string
  /** 租约失败的原因分类；`lost` 时用它区分网络/鉴权/服务端，而不是笼统说"租约丢失"。 */
  readonly errorKind?: 'config' | 'network' | 'auth' | 'forbidden' | 'server' | 'unknown'
}

/** 客户端轮询的完整同步状态。 */
export interface SyncStatus {
  /** 状态 schema 版本；当前为 2。 */
  readonly schemaVersion: 2
  /** 单调整数；客户端只接受更大的值。 */
  readonly statusVersion: number
  /** serverUrl / token / passphrase 是否齐全。 */
  readonly configured: boolean
  /** 未配置时的原因；已配置为 null。 */
  readonly reason: string | null
  /** 当前是否有一轮同步在执行。 */
  readonly running: boolean
  /** 当前/最近一轮的元数据。 */
  readonly run: SyncRunView
  /** 调度器视图。 */
  readonly scheduler: SyncSchedulerView
  /** 全局单写者租约；缺失即只读。 */
  readonly deviceLease: DeviceLeaseView
  /** 最近一轮开始时间；从未执行过为 null。 */
  readonly lastAttempt: number | null
  /** 最近一轮无错误完成的时间；从未成功为 null。 */
  readonly lastSuccess: number | null
  /** 最近一次错误；成功后清空。 */
  readonly lastError: SyncErrorView | null
  /** 连续失败次数，用于退避。 */
  readonly retryCount: number
  /** 下次自动重试时间；不处于退避中为 null。 */
  readonly nextRetryAt: number | null
  /** 上次崩溃前未完成的拉取；没有则为 null。 */
  readonly pending: PendingApply | null
  /** 已处理到的服务端 revision。 */
  readonly revision: number
  /** 逐个会话的聚合视图；每个 sessionId 只出现一次。 */
  readonly sessions: readonly SyncSessionStatus[]
}

/** 设置页/首启向导读取的非敏感配置。 */
export interface SetupInfo {
  /** 服务端凭据是否齐全。 */
  readonly configured: boolean
  /** 未配置原因。 */
  readonly reason: string | null
  /** 自部署服务端地址。 */
  readonly serverUrl: string
  /** 服务端地址来源：环境变量或普通配置。 */
  readonly serverUrlSource: 'env' | 'settings'
  /** 本设备短标签。 */
  readonly deviceName: string
  /** 设备名称来源：环境变量或普通配置。 */
  readonly deviceNameSource: 'env' | 'settings'
  /** 显式选中的根会话 id（仅上传）；空数组 = 不上传任何会话。 */
  readonly syncSessionIds: readonly string[]
  /** 是否按间隔自动同步。 */
  readonly autoSync: boolean
  /** 自动同步间隔（毫秒）。 */
  readonly intervalMs: number
  /** 是否同步子代理会话。 */
  readonly includeSubagents: boolean
  /** 是否已经配置 token；不返回 token 本身。 */
  readonly hasToken: boolean
  /** 是否已经配置口令；不返回口令本身。 */
  readonly hasPassphrase: boolean
  /** token 的来源层：凭据 provider 的 source（如 file/env），YAML fallback 为 config；未配置为 null。 */
  readonly tokenSource: string | null
  /** 口令的来源层：凭据 provider 的 source（如 file/env），YAML fallback 为 config；未配置为 null。 */
  readonly passphraseSource: string | null
  /** 客户端应写入的凭据引用名。 */
  readonly credentialRefs: {
    readonly token: string
    readonly passphrase: string
  }
}

/** 单会话「是否上传」开关的结果。 */
export type SessionScopeResult =
  | {
    /** 已写入白名单（或已移除）。 */
    readonly status: 'done'
    readonly enabled: boolean
    /** 会话所属工作区的 workspaceKey。 */
    readonly key?: string
  }
  | {
    /** 本地工作区还没绑定，需要用户选择远端工作区或直接新建。 */
    readonly status: 'needs-binding'
    readonly key: string
    readonly path: string
    /** 远端没有任何可绑定的工作区：确认后按本地路径新建。 */
    readonly willCreateNew: boolean
    readonly candidates: readonly {
      readonly key: string
      readonly label: string
      readonly sessions: number
    }[]
  }
  | {
    /** 无法确定工作区或设置不可写。 */
    readonly status: 'unmapped' | 'error'
    readonly message: string
  }

/** 同步列表里的一个工作区（或未注册的 cwd 分组）。 */
export interface SyncWorkspaceCandidate {
  /** 工作区路径；映射目标。 */
  readonly path: string
  /** 显示标题：注册表标题，或路径最后一段。 */
  readonly title: string
  /** 本机路径派生的 workspaceKey（V2 映射建议）。 */
  readonly workspaceKey?: string
  /** 该路径下的根会话数。 */
  readonly rootSessions: number
  /** 该路径下根会话的子代理后代数。 */
  readonly subagentSessions: number
}

/** 一个可勾选的根会话。 */
export interface SyncSessionCandidate {
  readonly sessionId: string
  readonly workspacePath: string
  readonly createdAt: number
  readonly formatVersion: number
  readonly eventCount: number
  readonly subagentSessions: number
}

/** 一条本机 workspace 绑定。 */
export interface SyncWorkspaceBinding {
  readonly workspaceKey: string
  readonly localPath: string
  readonly label: string
  readonly createdAt: number
}

/** 一个尚未映射的远端工作区。 */
export interface SyncUnmappedWorkspace {
  readonly workspaceKey: string | null
  /** 远端 workspace/profile 解密出的 label（若有）。 */
  readonly label?: string
  readonly sessions: number
}

/** 一个远端工作区（用于映射面板的关系判定）。 */
export interface SyncRemoteWorkspace {
  /** 远端 workspaceKey；缺失表示 manifest 没带 key。 */
  readonly workspaceKey: string | null
  /** 远端 workspace/profile 的 label（若有）。 */
  readonly label?: string
  /** 远端 manifest 中的根会话 id。 */
  readonly sessionIds?: readonly string[]
  /** 最近一次拉取里属于这个 key 的未映射会话数。 */
  readonly sessions: number
}

/** 首启/设置页的同步列表。 */
export interface SyncWorkspaceList {
  /** 本机注册工作区；映射目标从这里选。 */
  readonly workspaces: readonly SyncWorkspaceCandidate[]
  /** 根会话选择列表。 */
  readonly sessions: readonly SyncSessionCandidate[]
  /** 当前显式选中的根会话 id。 */
  readonly syncSessionIds: readonly string[]
  /** 本机一次性映射。 */
  readonly bindings: readonly SyncWorkspaceBinding[]
  /** 最近一次拉取中未映射的远端工作区。 */
  readonly unmapped: readonly SyncUnmappedWorkspace[]
  /** 已绑定/已出现在 Vault/最近未映射里的全部远端工作区。 */
  readonly remoteWorkspaces: readonly SyncRemoteWorkspace[]
}

/** 所有页面共用的单一配置/状态快照。 */
export interface SyncConfigSnapshot {
  readonly schemaVersion: 2
  readonly generatedAt: number
  readonly setup: SetupInfo
  readonly status: SyncStatus
  readonly workspaces: SyncWorkspaceList
  readonly selection: {
    /** 上传白名单；默认空。 */
    readonly uploadRootIds: readonly string[]
    /** 拉取范围：绑定工作区即可拉取，不读上传白名单。 */
    readonly pull: { readonly mode: 'bound-workspaces' }
  }
}
