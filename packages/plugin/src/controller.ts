/**
 * 一次同步的执行器与状态机：串行化推送/拉取、维护退避、记录逐会话结果。
 *
 * 控制器不碰 DSH 服务，只拿三个注入点：push、pull、persist。这样它既能在
 * 宿主里跑，也能在测试里用假的引擎驱动；`index.ts` 只负责把真实服务接进来。
 *
 * @module dsh-session-cloudsync/controller
 */
import {
  classifySyncError,
  type BlockedDecision,
  type BlockedSessionState,
  type PullReport,
  type PullSessionReport,
  type PullState,
  type SessionCompression,
  type SessionSyncReport,
  type SyncErrorKind,
  type SyncLogger,
  type SyncProgress,
  type SyncReport,
  type SyncStage,
  type UnmappedSessionState,
} from './engine.ts'
import type {
  BlockedDecisionView,
  BlockedSessionView,
  DeviceLeaseView,
  ExecutionOutcome,
  ExecutionPhase,
  PlanRelation,
  SessionResolution,
  SyncExecutionStatus,
  SyncErrorView,
  SyncRunView,
  SyncSchedulerView,
  SyncSessionStatus,
  SyncStatus,
  SyncTaskView,
} from './status.ts'

/** 内部方向阶段（旧引擎报告适配层，不对外发布）。 */
type SyncDirectionPhase =
  | 'planned'
  | 'transferring'
  | 'committing'
  | 'applying'
  | 'done'
  | 'up-to-date'
  | 'deferred'
  | 'skipped'
  | 'failed'

/** 内部方向视图；仅 controller 内部聚合使用。 */
interface SyncDirectionStatus {
  readonly sessionId: string
  readonly direction: 'push' | 'pull'
  readonly phase: SyncDirectionPhase
  readonly stage?: SyncStage
  readonly status: string
  readonly totalEvents: number
  readonly doneEvents: number
  readonly pendingEvents?: number
  readonly batches?: number
  readonly applied?: number
  readonly bytes?: number
  readonly compression?: SessionCompression
  readonly tailOpen?: boolean
  readonly cwdNonPortable?: boolean
  readonly workspaceKey?: string
  readonly kind?: SyncErrorKind
  readonly error?: string
}

/** 默认不自动重试、只等待配置或人工处理的错误。 */
export const DEFAULT_NON_RETRYABLE: ReadonlySet<SyncErrorKind> = new Set([
  'auth',
  'forbidden',
  'not-found',
  'diverged',
  'format',
  'crypto',
  'gone',
  'config',
])

/** 任务扫描回调。 */
export interface TaskScanHooks {
  /** 用新的完整任务表替换当前视图。 */
  readonly setTasks: (tasks: readonly SyncTaskView[]) => void
  /** 更新校验进度与当前会话。 */
  readonly setScan: (checked: number, total: number, currentSessionId?: string) => void
}

/** 任务执行结果。 */
export interface TaskExecutionResult {
  readonly state: 'done' | 'deferred' | 'failed'
  readonly totalEvents?: number
  readonly doneEvents?: number
  readonly totalBytes?: number
  readonly doneBytes?: number
  readonly error?: string
  /** 失败分类；任务模式必须保留，否则分叉无法进入 blocked。 */
  readonly kind?: SyncErrorKind
  /** 会话生命周期；与 blocked 判定绑定到具体一代会话。 */
  readonly createdAt?: number
  readonly formatVersion?: number
  /** 执行结果（新状态模型）；缺省由 state 推导。 */
  readonly outcome?: ExecutionOutcome
  /** 执行后确认的计划关系（例如 pull 成功后变为 in-sync）。 */
  readonly relation?: PlanRelation
}

/** hold 失败：显式返回，不静默跳过。 */
export interface HoldFailure {
  readonly sessionId: string
  readonly message: string
  readonly outcome: 'exec.write-owned' | 'exec.blocked' | 'exec.failed'
}

/** 新任务模式注入。 */
export interface TaskRunner {
  /** 校验阶段；不得执行传输。 */
  readonly scan: (mode: 'auto' | 'manual', hooks: TaskScanHooks) => Promise<{ readonly tasks: readonly SyncTaskView[] }>
  /** 执行一个单向任务。 */
  readonly execute: (
    task: SyncTaskView,
    update: (patch: Partial<SyncTaskView>) => void,
  ) => Promise<TaskExecutionResult>
  /** 执行前占住需要拉取的会话写句柄；失败必须显式返回。 */
  readonly hold?: (tasks: readonly SyncTaskView[]) => Promise<readonly HoldFailure[] | void>
  /** 按会话释放 hold 句柄（pull 任务结束后立即调用）。 */
  readonly releaseHold?: (sessionId: string) => Promise<void>
  /** 释放 hold 占用的句柄。 */
  readonly releaseHolds?: () => Promise<void>
}

/** 控制器依赖。 */
export interface SyncControllerOptions {
  /** 新任务模式；存在时不再走旧 push/pull。 */
  readonly tasks?: TaskRunner
  /** 执行一次推送。 */
  readonly push?: () => Promise<SyncReport>
  /** 执行一次拉取；传入当前 revision 与未完成的 pending。 */
  readonly pull?: (state: PullState) => Promise<PullReport>
  /** 持久化 revision/pending；写失败由注入方负责记录。 */
  readonly persist: (state: PullState) => void
  /** 每次读取，允许配置在运行期变化。 */
  readonly configuration: () => { readonly configured: boolean; readonly reason?: string }
  /** 自动同步间隔，也是退避的基数。 */
  readonly intervalMs: number
  /** 启动时从状态文件恢复的 revision/pending。 */
  readonly initial?: PullState
  /** 全局单写者租约；缺省视为持有（测试/只读注入）。 */
  readonly deviceLease?: () => DeviceLeaseView
  /** 调度器视图；缺省使用 intervalMs 与 nextRetryAt。 */
  readonly scheduler?: () => SyncSchedulerView
  /** 覆盖默认的不可重试集合（测试用）。 */
  readonly nonRetryable?: ReadonlySet<SyncErrorKind>
  /** 日志。 */
  readonly logger?: SyncLogger
  /** 测试可替换时钟。 */
  readonly now?: () => number
}

/** 没有真正执行时的原因。 */
export type SyncSkipCode = 'already-running' | 'backoff' | 'unconfigured' | 'not-in-scope' | 'lease-held'

/** 同步开始前的完整列表条目。 */
export interface PlannedSyncSession {
  readonly sessionId: string
  /** 这一行来自上传选择或远端未拉取。 */
  readonly direction: 'push' | 'pull'
  /** 本机记录与远端清单给出的初始方向。 */
  readonly state?: 'planned' | 'local-ahead' | 'remote-ahead' | 'up-to-date'
}

/** 手动触发一次同步的结果。 */
export interface SyncRunResult {
  /** 本轮是否无错误完成。 */
  readonly ok: boolean
  /** 没有真正执行时的原因：已在运行、退避中、未配置。 */
  readonly code?: SyncSkipCode
  /** 可读说明。 */
  readonly message?: string
  /** 本轮结束后的状态快照。 */
  readonly status: SyncStatus
}

/**
 * 持有同步状态并串行执行同步轮次。
 *
 * 手动触发会清掉当前退避并立即执行；自动触发在退避期内直接跳过。两者都不会
 * 并发执行——上一轮没结束时返回 `already-running`。
 */
export class SyncController {
  private readonly options: SyncControllerOptions
  private readonly nonRetryable: ReadonlySet<SyncErrorKind>
  private revision: number
  private cursor: string | undefined
  private pending: { sessionId: string; targetSeq: number; at: number } | undefined
  private running = false
  private lastAttempt = 0
  private lastSuccess = 0
  private lastError: SyncErrorView | undefined
  private retryCount = 0
  private nextRetryAt = 0
  private sessions: readonly SyncDirectionStatus[] = []
  private live: readonly SyncDirectionStatus[] = []
  private taskViews: readonly SyncTaskView[] = []
  private stableViews: readonly StableSessionState[] = []
  private readonly ordinals = new Map<string, number>()
  private nextOrdinal = 0
  private statusVersion = 0
  private runView: SyncRunView = {
    id: 0,
    trigger: 'startup',
    state: 'idle',
    startedAt: null,
    finishedAt: null,
  }
  private readonly cwdPending = new Set<string>()
  private readonly blocked = new Map<string, BlockedSessionState>()
  private readonly blockedDecisions = new Map<string, BlockedDecision>()
  private readonly unmapped = new Map<string, UnmappedSessionState>()
  private readonly listeners = new Set<() => void>()

  /**
   * @param options - 引擎、持久化与时钟注入点。
   */
  constructor(options: SyncControllerOptions) {
    this.options = options
    this.nonRetryable = options.nonRetryable ?? DEFAULT_NON_RETRYABLE
    this.revision = options.initial?.revision ?? 0
    this.cursor = options.initial?.cursor
    this.pending = options.initial?.pending
    for (const sessionId of options.initial?.cwdPending ?? []) this.cwdPending.add(sessionId)
    for (const entry of options.initial?.blockedDecisions ?? []) this.blockedDecisions.set(entry.sessionId, entry)
    for (const entry of options.initial?.blocked ?? []) {
      if (!this.blockedDecisions.has(entry.sessionId)) this.blocked.set(entry.sessionId, entry)
    }
    for (const entry of options.initial?.unmapped ?? []) this.unmapped.set(entry.sessionId, entry)
  }

  /** 当前客户端可读快照。 */
  snapshot(): SyncStatus {
    const configuration = this.options.configuration()
    return {
      schemaVersion: 3,
      statusVersion: this.statusVersion,
      configured: configuration.configured,
      reason: configuration.reason ?? null,
      running: this.running,
      run: {
        ...this.runView,
        ...this.options.tasks === undefined ? {} : { tasks: this.taskViews },
      },
      scheduler: this.options.scheduler?.() ?? {
        autoSync: this.options.intervalMs > 0,
        intervalMs: this.options.intervalMs,
        nextRunAt: null,
        backoffUntil: this.nextRetryAt === 0 ? null : this.nextRetryAt,
      },
      deviceLease: this.options.deviceLease?.() ?? { state: 'held' },
      lastAttempt: this.lastAttempt === 0 ? null : this.lastAttempt,
      lastSuccess: this.lastSuccess === 0 ? null : this.lastSuccess,
      lastError: this.lastError ?? null,
      retryCount: this.retryCount,
      nextRetryAt: this.nextRetryAt === 0 ? null : this.nextRetryAt,
      pending: this.pending ?? null,
      revision: this.revision,
      sessions: this.sessionViews(),
    }
  }

  /** 每个 sessionId 只出现一次的聚合视图。 */
  private sessionViews(): readonly SyncSessionStatus[] {
    const now = this.now()
    const map = new Map<string, MutableSessionStatus>()
    const ensure = (sessionId: string): MutableSessionStatus => {
      let value = map.get(sessionId)
      if (value === undefined) {
        if (!this.ordinals.has(sessionId)) {
          this.ordinals.set(sessionId, this.nextOrdinal)
          this.nextOrdinal += 1
        }
        value = {
          sessionId,
          live: false,
          tailOpen: false,
          remoteAhead: false,
          cwdPending: false,
          updatedAt: now,
        }
        map.set(sessionId, value)
      }
      return value
    }

    for (const view of this.stableViews) {
      const entry = ensure(view.sessionId)
      if (view.push !== undefined) entry.push = view.push
      if (view.pull !== undefined) entry.pull = view.pull
    }

    const source = this.running && this.live.length > 0 ? this.live : this.sessions
    for (const view of source) {
      const entry = ensure(view.sessionId)
      if (view.direction === 'push') entry.push = view
      else entry.pull = view
      if (view.tailOpen === true) entry.tailOpen = true
      if (view.direction === 'push' && view.status === 'remote-ahead') entry.remoteAhead = true
      if (view.direction === 'pull' && view.status === 'remote-ahead') entry.remoteAhead = true
      if (view.direction === 'pull' && view.status === 'local-active') entry.live = true
      // push 先于 pull：pull 已经追平远端时，清除同轮 push 的 remote-ahead。
      if (view.direction === 'pull' && (view.status === 'pulled' || view.status === 'up-to-date')) entry.remoteAhead = false
      entry.updatedAt = now
    }
    for (const [sessionId, entry] of this.unmapped) {
      const value = ensure(sessionId)
      value.unmapped = { workspaceKey: entry.workspaceKey }
      value.updatedAt = now
    }
    for (const sessionId of this.cwdPending) {
      const value = ensure(sessionId)
      value.cwdPending = true
      value.updatedAt = now
    }
    for (const [sessionId, entry] of this.blocked) {
      const value = ensure(sessionId)
      value.blocked = entry as BlockedSessionView
      value.updatedAt = now
    }
    for (const [sessionId, entry] of this.blockedDecisions) {
      const value = ensure(sessionId)
      value.decision = entry as BlockedDecisionView
      value.updatedAt = now
    }
    // 任务模式的新状态直接来自 taskViews：规划完成即可发布 relation，
    // 不等 pull 结束才由旧方向报告补 remoteAhead。
    for (const task of this.taskViews) {
      const value = ensure(task.sessionId)
      value.task = task
      if (task.direction === 'pull' && task.state !== 'done'
        && task.state !== 'failed' && task.state !== 'blocked') {
        value.remoteAhead = true
      }
      if (task.direction === 'pull' && task.state === 'done' && task.outcome !== 'exec.partial') {
        value.remoteAhead = false
      }
      value.updatedAt = now
    }

    const internal = [...map.values()]
      .filter((entry) => {
        const attention = entry.blocked !== undefined
          || entry.decision !== undefined
          || entry.cwdPending
          || entry.unmapped !== undefined
        const unselectedLocal = entry.push?.status === 'skipped'
          && entry.push.error === '根会话未选中'
          && entry.pull === undefined
          && !attention
        return !unselectedLocal
      })
    const result = internal
      .map((entry) => finishSessionView(entry, now))
      .sort((left, right) => {
        const leftOrdinal = this.ordinals.get(left.sessionId) ?? Number.MAX_SAFE_INTEGER
        const rightOrdinal = this.ordinals.get(right.sessionId) ?? Number.MAX_SAFE_INTEGER
        return leftOrdinal - rightOrdinal || left.sessionId.localeCompare(right.sessionId)
      })
    // live 只是本轮临时进度，不能写进稳定表；否则没有最终报告的实时行会
    // 永远停留在 running。计划占位行仍保留。
    if (!this.running) {
      this.stableViews = internal.map((entry) => {
        const { task: _task, ...stable } = entry
        return stable
      })
    }
    return result
  }

  /** 订阅状态变化；返回取消订阅。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 外部（如 DeviceLeaseKeeper）修改了快照可见状态。 */
  notifyChanged(): void {
    this.bump()
  }

  private bump(): void {
    this.statusVersion += 1
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // 订阅者异常不能影响同步。
      }
    }
  }

  /** 用户已处理某个 cwd 决策后清除警告。 */
  clearCwdPending(sessionId: string): void {
    if (this.cwdPending.delete(sessionId)) {
      this.stableViews = this.stableViews.filter((view) => view.sessionId !== sessionId)
      this.bump()
    }
    this.persistNow()
  }

  /** 会话是否因分叉被 Host 侧拦截。 */
  isBlocked(sessionId: string, createdAt: number, formatVersion: number): boolean {
    const entry = this.blocked.get(sessionId)
    return entry !== undefined && sameLifecycle(entry, createdAt, formatVersion)
  }

  /** 用户选择了“仅本地继续”的根会话；planner 必须跳过它们的闭包。 */
  localOnlyRoots(): ReadonlySet<string> {
    const roots = new Set<string>()
    for (const decision of this.blockedDecisions.values()) {
      if (decision.action === 'ignore') roots.add(decision.sessionId)
    }
    return roots
  }

  /** 清除一个人工处理完成的阻塞项。 */
  clearBlocked(sessionId: string): void {
    const hadBlocked = this.blocked.delete(sessionId)
    const hadDecision = this.blockedDecisions.delete(sessionId)
    if (hadBlocked || hadDecision) {
      this.bump()
      this.persistNow()
    }
  }

  /** 用户对分叉会话选择仅本地继续；解除 Host 写入拦截并停止同步。 */
  resolveBlocked(
    sessionId: string,
    action: 'ignore',
    createdAt: number,
    formatVersion: number,
  ): void {
    const blocked = this.blocked.get(sessionId)
    const message = blocked?.message ?? this.blockedDecisions.get(sessionId)?.message ?? '历史已分叉'
    this.blocked.delete(sessionId)
    this.blockedDecisions.set(sessionId, { sessionId, action, message, at: this.now(), createdAt, formatVersion })
    this.bump()
    this.persistNow()
  }

  /** 撤销仅本地继续，恢复 Host 侧硬阻塞。 */
  restoreBlocked(sessionId: string, createdAt: number, formatVersion: number): void {
    const decision = this.blockedDecisions.get(sessionId)
    if (decision === undefined || !sameLifecycle(decision, createdAt, formatVersion)) return
    this.blockedDecisions.delete(sessionId)
    this.blocked.set(sessionId, {
      sessionId,
      createdAt,
      formatVersion,
      kind: 'diverged',
      message: decision.message,
      at: this.now(),
    })
    this.bump()
    this.persistNow()
  }

  /** 记录分叉；下一次该会话成功同步时自动清除。 */
  private block(
    sessionId: string,
    kind: SyncErrorKind,
    message: string,
    createdAt: number,
    formatVersion: number,
  ): void {
    if (kind !== 'diverged') return
    // 用户已经明确选择仅本地继续后，不把同一代会话反复锁回去。
    const decision = this.blockedDecisions.get(sessionId)
    if (decision !== undefined && sameLifecycle(decision, createdAt, formatVersion)) return
    const existing = this.blocked.get(sessionId)
    if (existing !== undefined && existing.message === message
      && sameLifecycle(existing, createdAt, formatVersion)) return
    this.blocked.set(sessionId, { sessionId, kind, message, at: this.now(), createdAt, formatVersion })
    this.bump()
    this.persistNow()
  }

  /**
   * 引擎的实时阶段：只更新当前一轮的临时视图，不覆盖上一轮最终结果。
   * @param progress - 推送/拉取的阶段。
   */
  updateProgress(progress: SyncProgress): void {
    const status = progress.phase === 'error'
      ? 'error'
      : progress.phase === 'done'
        ? progress.direction === 'push' ? 'pushed' : 'pulled'
        : progress.direction === 'push' ? 'pushing' : 'pulling'
    const previous = this.live.find((item) =>
      item.sessionId === progress.sessionId && item.direction === progress.direction)
    const mappedStage = progress.stage ?? stageOfStatus(progress.direction, status)
    // 逐批进度回调（下载/上传）不带 stage；沿用上一条 live 视图，避免
    // 下载期间阶段被清空、界面只剩“同步中”。
    const viewStage = mappedStage ?? (progress.phase === 'progress' ? previous?.stage : undefined)
    const totalEvents = progress.totalEvents ?? previous?.totalEvents ?? 0
    const doneEvents = progress.doneEvents ?? previous?.doneEvents ?? 0
    const batches = progress.batches ?? progress.doneBatches ?? previous?.batches
    const bytes = progress.doneBytes ?? progress.bytes ?? previous?.bytes
    const view: SyncDirectionStatus = {
      sessionId: progress.sessionId,
      direction: progress.direction,
      phase: directionPhaseOf(progress.direction, status),
      ...viewStage === undefined ? {} : { stage: viewStage },
      status,
      totalEvents,
      doneEvents,
      ...progress.error === undefined ? {} : { error: progress.error },
      ...batches === undefined ? {} : { batches },
      ...bytes === undefined ? {} : { bytes },
    }
    const next = this.live.filter((item) => !(item.sessionId === view.sessionId && item.direction === view.direction))
    next.push(view)
    this.live = next
    this.bump()
  }

  /**
   * 在本地写入之前记录 pending；随后即使进程被杀，启动时也能补完。
   * @param sessionId - 正在应用的会话。
   * @param targetSeq - 承诺应用到的安全边界。
   * @throws 已有另一个会话的 pending 时拒绝开始，避免覆盖尚未完成的恢复记录。
   */
  beginApply(sessionId: string, targetSeq: number): void {
    if (this.pending !== undefined && this.pending.sessionId !== sessionId) {
      throw new Error(`上一个拉取（${this.pending.sessionId}）尚未完成，拒绝覆盖 pending`)
    }
    this.pending = { sessionId, targetSeq, at: this.now() }
    this.bump()
    this.persistNow()
  }

  /**
   * 本地追加、flush、attach 全部成功后清除 pending；只清除该会话自己的记录。
   * @param sessionId - 刚完成应用的会话。
   */
  endApply(sessionId: string): void {
    if (this.pending?.sessionId !== sessionId) return
    this.pending = undefined
    this.bump()
    this.persistNow()
  }

  /** 当前仍在等待工作区映射的远端会话。 */
  unmappedSessions(): readonly UnmappedSessionState[] {
    return [...this.unmapped.values()]
  }

  /**
   * 在同步开始前写入完整列表：已选中的本地根会话 + 远端未拉取会话。
   * 只增加占位行，不在这里推断传输状态。
   * @param entries - 计划列表。
   */
  seedList(entries: readonly PlannedSyncSession[]): void {
    if (entries.length === 0) return
    const now = this.now()
    const map = new Map(this.stableViews.map((view) => [view.sessionId, view]))
    for (const entry of entries) {
      if (!this.ordinals.has(entry.sessionId)) {
        this.ordinals.set(entry.sessionId, this.nextOrdinal)
        this.nextOrdinal += 1
      }
      const previous = map.get(entry.sessionId)
      const state = entry.state ?? 'planned'
      const laneStage = stageOfStatus(entry.direction, state)
      const lane: SyncDirectionStatus = {
        sessionId: entry.sessionId,
        direction: entry.direction,
        phase: directionPhaseOf(entry.direction, state),
        ...laneStage === undefined ? {} : { stage: laneStage },
        status: state,
        totalEvents: 0,
        doneEvents: 0,
      }
      if (previous === undefined) {
        const next: StableSessionState = {
          sessionId: entry.sessionId,
          live: false,
          tailOpen: false,
          remoteAhead: state === 'remote-ahead',
          cwdPending: false,
          updatedAt: now,
          ...entry.direction === 'push' ? { push: lane } : { pull: lane },
        }
        map.set(entry.sessionId, next)
        continue
      }
      const current = entry.direction === 'push' ? previous.push : previous.pull
      const shouldSet = current === undefined
        || (current.status === 'planned' && lane.status !== 'planned')
      if (entry.direction === 'push') {
        // 本地已存在时，旧的 pull planned/unmapped 占位应被本机记录修复，不能一直显示待拉取/等待 cwd。
        const stalePull = previous.pull?.status === 'planned' || previous.pull?.status === 'unmapped'
        const repairedStatus = state === 'up-to-date' || state === 'local-ahead'
          ? 'up-to-date'
          : state === 'remote-ahead' ? 'remote-ahead' : 'planned'
        const repairedPull = stalePull && repairedStatus !== undefined && previous.pull !== undefined
          ? {
              sessionId: previous.pull.sessionId,
              direction: 'pull' as const,
              status: repairedStatus,
              phase: directionPhaseOf('pull', repairedStatus),
              totalEvents: previous.pull.totalEvents,
              doneEvents: previous.pull.doneEvents,
              ...repairedStatus === 'up-to-date' ? { stage: 'done' as const } : {},
              ...previous.pull.error === undefined ? {} : { error: previous.pull.error },
            }
          : previous.pull
        map.set(entry.sessionId, {
          ...previous,
          ...shouldSet ? { push: lane } : {},
          ...repairedPull === undefined ? {} : { pull: repairedPull },
        })
      } else if (shouldSet) {
        map.set(entry.sessionId, { ...previous, pull: lane })
      }
    }
    this.stableViews = [...map.values()]
    this.bump()
  }

  /**
   * 用本机记录修正 seed 留下的陈旧状态：
   * - 本地已有记录时，旧的 unmapped/pull planned 不能继续支配气泡；
   * - 未选中的纯本地会话从列表移除（除非仍有分叉/cwd 等需要处理）。
   * @param localIds - 本机所有会话 id。
   * @param selected - 当前上传选择。
   */
  reconcileLocal(localIds: ReadonlySet<string>, selected: ReadonlySet<string>): void {
    let changed = false
    for (const sessionId of localIds) {
      if (this.unmapped.delete(sessionId)) changed = true
    }
    const staleUnmapped = (view: SyncDirectionStatus): boolean =>
      localIds.has(view.sessionId) && view.direction === 'pull' && view.status === 'unmapped'
    this.sessions = this.sessions.filter((view) => !staleUnmapped(view))
    this.live = this.live.filter((view) => !staleUnmapped(view))

    const remove = new Set<string>()
    for (const view of this.stableViews) {
      if (!localIds.has(view.sessionId)) continue
      if (selected.has(view.sessionId)) continue
      if (view.blocked !== undefined || view.decision !== undefined || view.cwdPending) continue
      remove.add(view.sessionId)
    }
    if (remove.size > 0) {
      this.stableViews = this.stableViews.filter((view) => !remove.has(view.sessionId))
      this.sessions = this.sessions.filter((view) => !remove.has(view.sessionId))
      this.live = this.live.filter((view) => !remove.has(view.sessionId))
      changed = true
    }
    if (changed) this.bump()
  }

  /**
   * 开始一次由宿主映射回填触发的 pull。它不推进主 cursor，也不走 scheduler 的
   * 退避，但必须让气泡看到正在拉取的状态。
   * @returns 已有同步在跑时返回 false。
   */
  beginBackfill(): boolean {
    if (this.running) return false
    this.running = true
    this.live = []
    this.runView = {
      id: this.runView.id + 1,
      trigger: 'auto',
      state: 'running',
      startedAt: this.now(),
      finishedAt: null,
    }
    this.bump()
    return true
  }

  /**
   * 结束映射回填，并把 pull 结果合并进稳定视图。
   * @param report - 拉取结果；缺失时只结束运行状态。
   */
  endBackfill(report?: PullReport): void {
    if (!this.running) return
    if (report !== undefined && report.configured) {
      const views: SyncDirectionStatus[] = []
      this.collectPull(report, views, [])
      this.sessions = views
    }
    this.running = false
    this.live = []
    this.runView = {
      ...this.runView,
      state: 'finished',
      finishedAt: this.now(),
    }
    this.bump()
  }

  /**
   * 记录一次映射回填的拉取结果：更新未映射表，并把 pull 方向合并进会话视图。
   * 回填不推进主游标，但必须让设置页/气泡看到真实 pull 状态，不能只留
   * 上一轮的 push skipped。
   * @param report - 回填拉取结果。
   */
  recordBackfill(report: PullReport): void {
    if (!report.configured) return
    const views: SyncDirectionStatus[] = []
    this.collectPull(report, views, [])
    if (views.length > 0) {
      const merged = new Map(this.sessions.map((view) => [`${view.direction}:${view.sessionId}`, view]))
      for (const view of views) merged.set(`${view.direction}:${view.sessionId}`, view)
      this.sessions = [...merged.values()]
      this.bump()
    }
  }

  /**
   * 逐个执行任务表（展示顺序由 ordinal 固定；新拉取的子代理先于父会话创建）。
   * @param errors - 收集失败项。
   */
  private async executeTaskList(
    errors: Array<{ kind: SyncErrorKind; message: string }>,
  ): Promise<void> {
    const runner = this.options.tasks!
      // pull 优先，避免官方先打开会话；新拉取的子代理仍深度优先。
      const execution = [...this.taskViews].sort((left, right) => {
        const leftPull = left.direction === 'pull' ? 0 : 1
        const rightPull = right.direction === 'pull' ? 0 : 1
        if (leftPull !== rightPull) return leftPull - rightPull
        const leftNewPull = left.direction === 'pull' && left.reason === 'local-missing'
        const rightNewPull = right.direction === 'pull' && right.reason === 'local-missing'
        if (leftNewPull && rightNewPull && left.depth !== right.depth) return right.depth - left.depth
        return left.ordinal - right.ordinal
      })
      for (const task of execution) {
        if (task.state === 'failed' || task.state === 'deferred' || task.state === 'blocked') continue
        this.updateTask({ ...task, state: 'running' })
        try {
          try {
            const result = await runner.execute(task, (patch) => {
              const current = this.taskViews.find((item) => item.sessionId === task.sessionId) ?? task
              this.updateTask({ ...current, ...patch })
            })
            if (result.state === 'done') {
              // 保留完成结果，直到下一轮 scan 建立新任务表。
              const current = this.taskViews.find((item) => item.sessionId === task.sessionId) ?? task
              this.updateTask({
                ...current,
                state: 'done',
                stage: 'done',
                progress: 1,
                totalEvents: result.totalEvents ?? current.totalEvents,
                doneEvents: result.doneEvents ?? result.totalEvents ?? current.totalEvents,
                outcome: result.outcome ?? 'exec.succeeded',
                relation: result.relation ?? 'plan.in-sync',
                ...result.totalBytes === undefined ? {} : { totalBytes: result.totalBytes },
                ...result.doneBytes === undefined ? {} : { doneBytes: result.doneBytes },
              })
              continue
            }
            const current = this.taskViews.find((item) => item.sessionId === task.sessionId) ?? task
            this.updateTask({
              ...current,
              ...result,
              state: result.state,
              ...result.outcome === undefined && result.state === 'failed'
                ? { outcome: result.kind === 'diverged' ? 'exec.blocked' : 'exec.failed' }
                : {},
              ...result.relation === undefined && result.kind === 'diverged'
                ? { relation: 'plan.history-diverged' }
                : {},
              progress: result.totalEvents === undefined || result.totalEvents <= 0
                ? 0
                : Math.min(1, (result.doneEvents ?? 0) / result.totalEvents),
            })
            if (result.state === 'failed') {
              const kind = result.kind ?? 'unknown'
              this.blockTask(task, kind, result.error ?? `会话 ${task.sessionId} 同步失败`, result)
              errors.push({ kind, message: result.error ?? `会话 ${task.sessionId} 同步失败` })
            }
          } finally {
            // 一个 pull 完成就释放它自己的句柄，不等整个队列结束。
            if (task.direction === 'pull') await runner.releaseHold?.(task.sessionId)
          }
        } catch (error: unknown) {
          const classified = classifySyncError(error)
          this.blockTask(task, classified.kind, classified.message, {
            ...task.createdAt === undefined ? {} : { createdAt: task.createdAt },
            ...task.formatVersion === undefined ? {} : { formatVersion: task.formatVersion },
          })
          errors.push({ kind: classified.kind, message: classified.message })
          const current = this.taskViews.find((item) => item.sessionId === task.sessionId) ?? task
          this.updateTask({
            ...current,
            state: 'failed',
            stage: 'failed',
            error: classified.message,
            outcome: classified.kind === 'diverged' ? 'exec.blocked' : 'exec.failed',
            ...classified.kind === 'diverged' ? { relation: 'plan.history-diverged' } : {},
          })
          this.options.logger?.warn(`dsh-session-cloudsync: ${task.sessionId} 任务失败（${classified.kind}）：${classified.message}`)
        }
      }
  }

  /**
   * 执行给定的任务表（单会话推送/拉取等定向操作）。
   *
   * 与整轮任务模式共用执行与收尾逻辑，但不做规划：调用方负责先把任务建好。
   * @param tasks - 已建好的任务视图。
   * @param options - `manual: true` 表示用户显式触发。
   * @returns 本轮结果与结束后的状态快照。
   */
  async runTasks(tasks: readonly SyncTaskView[], options: { readonly manual?: boolean } = {}): Promise<SyncRunResult> {
    const now = this.now()
    if (this.running) return this.skipped('already-running', '同步正在进行')
    if (this.options.tasks === undefined) return this.skipped('unconfigured', '任务模式不可用')
    this.running = true
    this.live = []
    this.taskViews = [...tasks]
    this.lastAttempt = now
    this.runView = {
      id: this.runView.id + 1,
      trigger: options.manual === true ? 'manual' : 'auto',
      state: 'running',
      mode: 'manual',
      phase: 'transferring',
      scan: { checked: tasks.length, total: tasks.length },
      scope: 'session',
      startedAt: now,
      finishedAt: null,
    }
    this.bump()
    const errors: Array<{ kind: SyncErrorKind; message: string }> = []
    await this.holdTasks(this.options.tasks)
    try {
      await this.executeTaskList(errors)
    } finally {
      await this.options.tasks.releaseHolds?.()
    }
    this.running = false
    this.live = []
    const finished = this.now()
    const { phase: _finishedPhase, ...finishedRun } = this.runView
    this.runView = {
      ...finishedRun,
      state: 'finished',
      finishedAt: finished,
    }
    this.bump()
    if (errors.length > 0) return this.fail(errors, finished)
    this.retryCount = 0
    this.nextRetryAt = 0
    this.lastSuccess = finished
    this.lastError = undefined
    this.persistNow()
    return { ok: true, status: this.snapshot() }
  }

  /**
   * 执行一轮推送 + 拉取。
   * @param options - `manual: true` 表示用户手动触发，跳过当前退避。
   * @returns 本轮结果与结束后的状态快照。
   */
  async run(options: {
    readonly manual?: boolean
    readonly trigger?: 'startup' | 'auto' | 'manual'
  } = {}): Promise<SyncRunResult> {
    const now = this.now()
    if (this.running) return this.skipped('already-running', '同步正在进行')
    if (options.manual === true) {
      // 用户显式重试：从这一轮重新计算退避，而不是继承旧的等待时间。
      this.retryCount = 0
      this.nextRetryAt = 0
    } else if (now < this.nextRetryAt) {
      return this.skipped('backoff', `将在 ${Math.ceil((this.nextRetryAt - now) / 1000)}s 后重试`)
    }

    const configuration = this.options.configuration()
    if (!configuration.configured) {
      return this.skipped('unconfigured', configuration.reason ?? '未配置')
    }
    if (this.options.tasks !== undefined) {
      return this.runTaskMode(options, now)
    }

    this.running = true
    this.live = []
    this.lastAttempt = now
    this.runView = {
      id: this.runView.id + 1,
      trigger: options.trigger ?? (options.manual === true ? 'manual' : 'auto'),
      state: 'running',
      startedAt: now,
      finishedAt: null,
    }
    this.bump()
    const errors: Array<{ kind: SyncErrorKind; message: string }> = []
    const views: SyncDirectionStatus[] = []
    try {
      // 拉取不需要租约；只有持有全局单写者租约时才允许上传。
      const lease = this.options.deviceLease?.()
      if (lease === undefined || lease.state === 'held') {
        this.collectPush(await this.options.push!(), views, errors)
      }
      const pull = await this.options.pull!(this.pullState())
      this.collectPull(pull, views, errors)
      if (pull.configured && pull.sessions.every((session) => session.status !== 'error')) {
        this.revision = pull.revision
        this.cursor = pull.cursor
        this.persistNow()
      }
    } catch (error: unknown) {
      const classified = classifySyncError(error)
      errors.push({ kind: classified.kind, message: classified.message })
      this.options.logger?.warn(`dsh-session-cloudsync: 一次同步失败（${classified.kind}）：${classified.message}`)
    }

    this.running = false
    this.sessions = views
    this.live = []
    const finished = this.now()
    this.runView = {
      ...this.runView,
      state: 'finished',
      finishedAt: finished,
    }
    this.bump()
    if (errors.length > 0) {
      return this.fail(errors, finished)
    }
    this.retryCount = 0
    this.nextRetryAt = 0
    this.lastSuccess = finished
    this.lastError = undefined
    this.persistNow()
    return { ok: true, status: this.snapshot() }
  }

  /**
   * 新任务模式：先完成 scan，再按任务表单向执行。
   *
   * 手动同步的 scan 会把全部选中会话交给 hooks；校验完成的 up-to-date 行由
   * scan 自己移除。只有 scan Promise resolve 后才进入 transferring。
   * @param options - run 选项。
   * @param now - 本轮开始时间。
   * @returns 运行结果。
   */
  private async runTaskMode(options: {
    readonly manual?: boolean
    readonly trigger?: 'startup' | 'auto' | 'manual'
  }, now: number): Promise<SyncRunResult> {
    const runner = this.options.tasks!
    const mode: 'auto' | 'manual' = options.manual === true ? 'manual' : 'auto'
    this.running = true
    this.live = []
    this.taskViews = []
    this.lastAttempt = now
    this.runView = {
      id: this.runView.id + 1,
      trigger: options.trigger ?? (mode === 'manual' ? 'manual' : 'auto'),
      state: 'running',
      mode,
      phase: 'scanning',
      scan: { checked: 0, total: 0 },
      scope: 'round',
      startedAt: now,
      finishedAt: null,
    }
    this.bump()
    const errors: Array<{ kind: SyncErrorKind; message: string }> = []
    try {
      const scan = await runner.scan(mode, {
        setTasks: (tasks) => {
          this.taskViews = [...tasks]
          this.bump()
        },
        setScan: (checked, total, currentSessionId) => {
          this.runView = {
            ...this.runView,
            scan: {
              checked,
              total,
              ...currentSessionId === undefined ? {} : { currentSessionId },
            },
          }
          this.bump()
        },
      })
      this.taskViews = [...scan.tasks]
      this.runView = {
        ...this.runView,
        phase: 'transferring',
        scan: {
          checked: this.runView.scan?.total ?? this.taskViews.length,
          total: this.runView.scan?.total ?? this.taskViews.length,
        },
      }
      this.bump()
      await this.holdTasks(runner)
      try {
        await this.executeTaskList(errors)
      } finally {
        await runner.releaseHolds?.()
      }
    } catch (error: unknown) {
      const classified = classifySyncError(error)
      errors.push({ kind: classified.kind, message: classified.message })
      this.options.logger?.warn(`dsh-session-cloudsync: 一轮任务同步失败（${classified.kind}）：${classified.message}`)
    }

    this.running = false
    this.live = []
    const finished = this.now()
    const { phase: _finishedPhase, ...finishedRun } = this.runView
    this.runView = {
      ...finishedRun,
      state: 'finished',
      finishedAt: finished,
    }
    this.bump()
    if (errors.length > 0) return this.fail(errors, finished)
    this.retryCount = 0
    this.nextRetryAt = 0
    this.lastSuccess = finished
    this.lastError = undefined
    this.persistNow()
    return { ok: true, status: this.snapshot() }
  }

  /**
   * 更新一条任务；不存在时追加。
   * @param task - 新任务视图。
   */
  private updateTask(task: SyncTaskView): void {
    const previous = this.taskViews.find((item) => item.sessionId === task.sessionId)
    // 进度只增不减：下载完成后的 writing/flushing 阶段可能不再携带
    // total/done，不能把已经显示的进度和事件数清零。
    const merged: SyncTaskView = previous === undefined ? task : {
      ...previous,
      ...task,
      totalEvents: Math.max(previous.totalEvents, task.totalEvents),
      doneEvents: Math.max(previous.doneEvents, task.doneEvents),
      progress: Math.max(previous.progress, task.progress),
      ...task.stage === undefined && previous.stage !== undefined ? { stage: previous.stage } : {},
    }
    const next = this.taskViews.filter((item) => item.sessionId !== task.sessionId)
    next.push(merged)
    next.sort((left, right) => left.ordinal - right.ordinal)
    this.taskViews = next
    this.bump()
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /**
   * 执行前尝试占用 pull 会话的写句柄。
   *
   * hold 失败必须明确落到任务上：不改变 relation（仍保留 remote-ahead），
   * 也不恢复 composer；只是把这一条任务标成对应的执行结果。
   */
  private async holdTasks(runner: TaskRunner): Promise<void> {
    const pullTasks = this.taskViews.filter((task) =>
      task.direction === 'pull' && task.state !== 'blocked' && task.state !== 'done'
      && task.state !== 'failed' && task.state !== 'deferred')
    if (pullTasks.length === 0) return
    const failures = await runner.hold?.(pullTasks) ?? []
    for (const failure of failures) {
      const task = this.taskViews.find((item) => item.sessionId === failure.sessionId)
      if (task === undefined) continue
      this.updateTask({
        ...task,
        state: 'deferred',
        error: failure.message,
        outcome: failure.outcome,
      })
    }
  }

  /**
   * 把任务模式的 diverged 失败提升为持久 blocked；其他错误不进入 blocked。
   * @param task - 失败任务；携带规划时的会话生命周期。
   * @param kind - 错误分类。
   * @param message - 可读错误。
   * @param result - 任务结果中的生命周期兜底。
   */
  private blockTask(
    task: SyncTaskView,
    kind: SyncErrorKind,
    message: string,
    result?: { readonly createdAt?: number; readonly formatVersion?: number },
  ): void {
    if (kind !== 'diverged') return
    const createdAt = result?.createdAt ?? task.createdAt
    const formatVersion = result?.formatVersion ?? task.formatVersion
    if (createdAt === undefined || formatVersion === undefined) return
    this.block(task.sessionId, kind, message, createdAt, formatVersion)
  }

  private pullState(): PullState {
    return {
      revision: this.revision,
      ...this.cursor === undefined ? {} : { cursor: this.cursor },
      ...this.pending === undefined ? {} : { pending: this.pending },
      ...this.cwdPending.size === 0 ? {} : { cwdPending: [...this.cwdPending] },
      ...this.blocked.size === 0 ? {} : { blocked: [...this.blocked.values()] },
      ...this.blockedDecisions.size === 0 ? {} : { blockedDecisions: [...this.blockedDecisions.values()] },
      ...this.unmapped.size === 0 ? {} : { unmapped: [...this.unmapped.values()] },
    }
  }

  private persistNow(): void {
    this.options.persist(this.pullState())
  }

  private skipped(code: SyncSkipCode, message: string): SyncRunResult {
    return { ok: false, code, message, status: this.snapshot() }
  }

  private fail(
    errors: ReadonlyArray<{ kind: SyncErrorKind; message: string }>,
    finished: number,
  ): SyncRunResult {
    this.retryCount += 1
    const nonRetryable = errors.some((entry) => this.nonRetryable.has(entry.kind))
    const base = Math.max(this.options.intervalMs, 1000)
    const delay = nonRetryable
      ? Math.max(base, 5 * 60_000)
      : Math.min(base * 2 ** Math.min(this.retryCount, 5), 5 * 60_000)
    this.nextRetryAt = finished + delay
    const first = errors[0]!
    this.lastError = { kind: first.kind, message: first.message, at: finished }
    this.options.logger?.warn(`dsh-session-cloudsync: 将在 ${Math.round(delay / 1000)}s 后重试（retry=${this.retryCount}）`)
    this.bump()
    return { ok: false, message: first.message, status: this.snapshot() }
  }

  /** 把一次拉取里的未映射状态并入持久集合；返回集合是否变化。 */
  private trackUnmapped(session: PullSessionReport): boolean {
    if (session.status === 'unmapped' && session.workspaceKey !== undefined) {
      const previous = this.unmapped.get(session.sessionId)
      const createdAt = session.createdAt ?? previous?.createdAt
      const formatVersion = session.formatVersion ?? previous?.formatVersion
      const revision = session.revision ?? previous?.revision ?? 0
      if (previous !== undefined
        && previous.workspaceKey === session.workspaceKey
        && previous.revision === revision
        && previous.createdAt === createdAt
        && previous.formatVersion === formatVersion) return false
      this.unmapped.set(session.sessionId, {
        sessionId: session.sessionId,
        workspaceKey: session.workspaceKey,
        revision,
        at: previous?.at ?? this.now(),
        ...createdAt === undefined ? {} : { createdAt },
        ...formatVersion === undefined ? {} : { formatVersion },
      })
      return true
    }
    // 错误可能发生在解析 workspaceKey 之前；保留旧记录，等下一次成功拉取/回填再清。
    if (session.status !== 'error') return this.unmapped.delete(session.sessionId)
    return false
  }

  private collectPush(
    report: SyncReport,
    views: SyncDirectionStatus[],
    errors: Array<{ kind: SyncErrorKind; message: string }>,
  ): void {
    if (!report.configured) {
      errors.push({ kind: 'config', message: report.reason ?? '推送未配置' })
      return
    }
    const pushed = report.sessions.filter((session) => session.status === 'pushed')
    const failed = report.sessions.filter((session) => session.status === 'error')
    const skipped = report.sessions.length - pushed.length - failed.length
    if (pushed.length > 0 || failed.length > 0) {
      this.options.logger?.info(`dsh-session-cloudsync: 推送 ${pushed.length} 个会话，失败 ${failed.length}，跳过 ${skipped}`)
    }
    for (const session of report.sessions) views.push(pushView(session))
    for (const session of report.sessions) {
      if (session.status === 'error'
        && session.createdAt !== undefined
        && session.formatVersion !== undefined) {
        this.block(session.sessionId, session.kind ?? 'unknown', session.error ?? '未知错误', session.createdAt, session.formatVersion)
      }
    }
    for (const session of failed) {
      const kind = session.kind ?? 'unknown'
      errors.push({ kind, message: session.error ?? '未知错误' })
      this.options.logger?.warn(`dsh-session-cloudsync: ${session.sessionId} 失败（${kind}）：${session.error ?? '未知错误'}`)
    }
  }

  private collectPull(
    report: PullReport,
    views: SyncDirectionStatus[],
    errors: Array<{ kind: SyncErrorKind; message: string }>,
  ): void {
    if (!report.configured) return
    const failed = report.sessions.filter((session) => session.status === 'error')
    const applied = report.sessions.filter((session) => session.status === 'pulled' || session.status === 'partial')
    if (applied.length > 0 || failed.length > 0) {
      this.options.logger?.info(`dsh-session-cloudsync: 拉取 ${applied.length} 个会话，失败 ${failed.length}`)
    }
    for (const session of report.sessions) views.push(pullView(session))
    let unmappedChanged = false
    for (const session of report.sessions) {
      unmappedChanged = this.trackUnmapped(session) || unmappedChanged
      if (session.cwdNonPortable === true) {
        this.cwdPending.add(session.sessionId)
      } else if (session.status !== 'error') {
        this.cwdPending.delete(session.sessionId)
      }
      if (session.status === 'error'
        && session.createdAt !== undefined
        && session.formatVersion !== undefined) {
        this.block(session.sessionId, session.kind ?? 'unknown', session.error ?? '未知错误', session.createdAt, session.formatVersion)
      }
      else {
        const hadBlocked = this.blocked.delete(session.sessionId)
        const hadDecision = this.blockedDecisions.delete(session.sessionId)
        if (hadBlocked || hadDecision) this.persistNow()
      }
    }
    if (unmappedChanged) this.persistNow()
    for (const session of failed) {
      const kind = session.kind ?? 'unknown'
      errors.push({ kind, message: session.error ?? '未知错误' })
      this.options.logger?.warn(`dsh-session-cloudsync: 拉取 ${session.sessionId} 失败（${kind}）：${session.error ?? '未知错误'}`)
    }
  }
}

/** 生命周期匹配；任一方没有完整信息时退回按 sessionId。 */
function sameLifecycle(
  entry: { readonly createdAt: number; readonly formatVersion: number },
  createdAt: number,
  formatVersion: number,
): boolean {
  return entry.createdAt === createdAt && entry.formatVersion === formatVersion
}

/**
 * 由引擎结果生成稳定视图。
 * @param session - 推送结果。
 * @returns 客户端视图。
 */
function pushView(session: SessionSyncReport): SyncDirectionStatus {
  const totalEvents = session.totalEvents ?? 0
  const doneEvents = session.doneEvents ?? (session.status === 'pushed' ? totalEvents : 0)
  const stage = stageOfStatus('push', session.status)
  return {
    sessionId: session.sessionId,
    direction: 'push',
    phase: directionPhaseOf('push', session.status),
    ...stage === undefined ? {} : { stage },
    status: session.status,
    totalEvents,
    doneEvents,
    ...session.pendingEvents === undefined ? {} : { pendingEvents: session.pendingEvents },
    ...session.batches === undefined ? {} : { batches: session.batches },
    ...session.bytes === undefined ? {} : { bytes: session.bytes },
    ...session.compression === undefined ? {} : { compression: session.compression },
    ...session.tailOpen === undefined ? {} : { tailOpen: session.tailOpen },
    ...session.cwdNonPortable === undefined ? {} : { cwdNonPortable: session.cwdNonPortable },
    ...session.kind === undefined ? {} : { kind: session.kind },
    ...session.error === undefined ? {} : { error: session.error },
  }
}

/**
 * 由引擎结果生成稳定视图。
 * @param session - 拉取结果。
 * @returns 客户端视图。
 */
function pullView(session: PullSessionReport): SyncDirectionStatus {
  const doneEvents = session.applied ?? 0
  const totalEvents = session.totalEvents ?? doneEvents
  const stage = stageOfStatus('pull', session.status)
  return {
    sessionId: session.sessionId,
    direction: 'pull',
    phase: directionPhaseOf('pull', session.status),
    ...stage === undefined ? {} : { stage },
    status: session.status,
    totalEvents,
    doneEvents,
    ...session.pendingEvents === undefined ? {} : { pendingEvents: session.pendingEvents },
    ...session.applied === undefined ? {} : { applied: session.applied },
    ...session.compression === undefined ? {} : { compression: session.compression },
    ...session.cwdNonPortable === undefined ? {} : { cwdNonPortable: session.cwdNonPortable },
    ...session.workspaceKey === undefined ? {} : { workspaceKey: session.workspaceKey },
    ...session.kind === undefined ? {} : { kind: session.kind },
    ...session.error === undefined ? {} : { error: session.error },
  }
}

/** 引擎原始状态到方向的稳定阶段。 */
function directionPhaseOf(direction: 'push' | 'pull', status: string): SyncDirectionPhase {
  if (status === 'error') return 'failed'
  if (status === 'up-to-date') return 'up-to-date'
  if (status === 'pushed' || status === 'pulled') return 'done'
  if (status === 'skipped' || status === 'excluded' || status === 'tombstone') return 'skipped'
  if (status === 'remote-ahead' || status === 'partial'
    || status === 'local-active' || status === 'write-owned' || status === 'local-ahead' || status === 'unmapped') return 'deferred'
  if (direction === 'push' ? status === 'pushing' : status === 'pulling') return 'transferring'
  return 'planned'
}

/** 方向最终状态对应的细分阶段。 */
function stageOfStatus(_direction: 'push' | 'pull', status: string): SyncStage | undefined {
  if (status === 'error') return 'failed'
  if (status === 'pushed' || status === 'pulled' || status === 'up-to-date') return 'done'
  if (status === 'local-active') return 'waiting-live'
  if (status === 'write-owned') return 'waiting-write'
  if (status === 'unmapped') return 'waiting-cwd'
  if (status === 'partial') return 'applying'
  return undefined
}

/** 稳定聚合状态的内部中间态；对外只发布 SyncSessionStatus。 */
interface StableSessionState {
  readonly sessionId: string
  push?: SyncDirectionStatus
  pull?: SyncDirectionStatus
  live: boolean
  tailOpen: boolean
  remoteAhead: boolean
  cwdPending: boolean
  unmapped?: { readonly workspaceKey: string; readonly label?: string }
  blocked?: BlockedSessionView
  decision?: BlockedDecisionView
  updatedAt: number
}

interface MutableSessionStatus extends StableSessionState {
  /** 当前任务模式的临时任务（不写入 stableViews）。 */
  task?: SyncTaskView
}

/** 收束聚合视图并计算阶段/计数。 */
function finishSessionView(entry: MutableSessionStatus, now: number): SyncSessionStatus {
  const upload = entry.push === undefined
    ? 0
    : entry.push.status === 'remote-ahead'
      ? 0
      : Math.max(0, entry.push.totalEvents - entry.push.doneEvents)
  const download = entry.pull === undefined
    ? (entry.push?.pendingEvents ?? 0)
    : Math.max(0, entry.pull.totalEvents - entry.pull.doneEvents)
  const totalEvents = (entry.push?.totalEvents ?? 0) + (entry.pull?.totalEvents ?? 0)
  const doneEvents = (entry.push?.doneEvents ?? 0) + (entry.pull?.doneEvents ?? 0)
  const directions = [entry.push, entry.pull].filter((value): value is SyncDirectionStatus => value !== undefined)
  const stage = directions.map((direction) => direction.stage)
    .find((value) => value !== undefined && value !== 'done' && value !== 'failed')
    ?? directions.map((direction) => direction.stage).find((value) => value !== undefined)
  const compression = entry.pull?.compression ?? entry.push?.compression
  const relation = relationOf(entry)
  const execution = executionOf(entry, relation, stage, totalEvents, doneEvents)
  const lifecycleSource = entry.blocked ?? entry.decision
  const lifecycle = lifecycleSource !== undefined
    ? { createdAt: lifecycleSource.createdAt, formatVersion: lifecycleSource.formatVersion }
    : entry.task?.createdAt !== undefined && entry.task.formatVersion !== undefined
      ? { createdAt: entry.task.createdAt, formatVersion: entry.task.formatVersion }
      : undefined
  return {
    sessionId: entry.sessionId,
    relation,
    execution,
    resolution: entry.decision === undefined ? null : 'resolution.local-only',
    ...lifecycle === undefined ? {} : { lifecycle },
    ...entry.task?.localLastSeq === undefined ? {} : { localLastSeq: entry.task.localLastSeq },
    ...entry.task?.remoteLastSeq === undefined ? {} : { remoteLastSeq: entry.task.remoteLastSeq },
    ...entry.task?.headChainHash === undefined ? {} : { headChainHash: entry.task.headChainHash },
    ...entry.task?.formatVersion === undefined ? {} : { formatVersion: entry.task.formatVersion },
    pending: { upload, download },
    totalEvents,
    doneEvents,
    live: entry.live,
    tailOpen: entry.tailOpen,
    ...compression === undefined ? {} : { compression },
    cwdPending: entry.cwdPending,
    updatedAt: now,
  }
}

/** 从内部方向状态推断计划关系；任务模式优先使用 task.relation。 */
function relationOf(entry: MutableSessionStatus): PlanRelation {
  if (entry.task?.relation !== undefined) return entry.task.relation
  if (entry.blocked !== undefined || entry.decision !== undefined) return 'plan.history-diverged'
  if (entry.unmapped !== undefined || entry.pull?.status === 'unmapped') return 'plan.workspace-unmapped'
  if (entry.pull?.status === 'tombstone') return 'plan.remote-deleted'
  if (entry.pull && (entry.pull.status === 'pulling' || entry.pull.status === 'partial'
    || entry.pull.status === 'local-active' || entry.pull.status === 'write-owned')) return 'plan.remote-ahead'
  if (entry.pull && (entry.pull.status === 'pulled' || entry.pull.status === 'up-to-date')) {
    return entry.push?.status === 'local-ahead' ? 'plan.local-ahead' : 'plan.in-sync'
  }
  if (entry.push && (entry.push.status === 'pushing' || entry.push.phase === 'transferring'
    || entry.push.phase === 'committing')) return 'plan.local-ahead'
  if (entry.remoteAhead) return 'plan.remote-ahead'
  if (entry.push?.status === 'local-ahead' || entry.pull?.status === 'local-ahead') return 'plan.local-ahead'
  if (entry.push?.status === 'remote-ahead' || entry.pull?.status === 'remote-ahead') return 'plan.remote-ahead'
  if (entry.push?.status === 'planned' && entry.pull === undefined) return 'plan.local-ahead'
  if (entry.pull?.status === 'planned' && entry.push === undefined) return 'plan.remote-ahead'
  return 'plan.in-sync'
}

/** 由任务或旧方向视图推导新执行状态。 */
function executionOf(
  entry: MutableSessionStatus,
  relation: PlanRelation,
  legacyStage: SyncStage | undefined,
  totalEvents: number,
  doneEvents: number,
): SyncExecutionStatus {
  const task = entry.task
  if (task !== undefined) {
    const phase: ExecutionPhase = task.state === 'checking' || task.state === 'queued'
      ? 'exec.queued'
      : task.state === 'running'
        ? 'exec.running'
        : 'exec.finished'
    const outcome: ExecutionOutcome | undefined = task.outcome
      ?? (task.state === 'done'
        ? 'exec.succeeded'
        : task.state === 'failed'
          ? task.kind === 'diverged' ? 'exec.blocked' : 'exec.failed'
          : task.state === 'blocked'
            ? 'exec.blocked'
            : undefined)
    const errorKind = task.kind ?? (task.outcome === 'exec.write-owned' ? 'write-owned' : 'unknown')
    return {
      phase,
      ...outcome === undefined ? {} : { outcome },
      direction: task.direction,
      ...task.stage === undefined ? {} : { stage: task.stage },
      totalEvents: task.totalEvents,
      doneEvents: task.doneEvents,
      progress: task.progress,
      pendingEvents: Math.max(0, task.totalEvents - task.doneEvents),
      ...task.error === undefined ? {} : { error: { kind: errorKind, message: task.error } },
    }
  }
  const directions = [entry.push, entry.pull].filter((value): value is SyncDirectionStatus => value !== undefined)
  const active = directions.find((direction) =>
    direction.phase === 'transferring' || direction.phase === 'committing' || direction.phase === 'applying')
  const primary = active ?? entry.pull ?? entry.push
  const writeOwned = directions.some((direction) => direction.status === 'write-owned')
  const partial = directions.some((direction) => direction.status === 'partial')
  const failed = directions.some((direction) => direction.phase === 'failed')
  const outcome: ExecutionOutcome | undefined = writeOwned
    ? 'exec.write-owned'
    : partial
      ? 'exec.partial'
      : entry.blocked !== undefined || relation === 'plan.history-diverged'
        ? 'exec.blocked'
        : failed
          ? 'exec.failed'
          : directions.length === 0
            ? undefined
            : directions.every((direction) => direction.phase === 'done' || direction.phase === 'up-to-date'
              || direction.phase === 'skipped'
              || (direction.direction === 'push' && direction.status === 'remote-ahead' && !entry.remoteAhead))
              ? directions.every((direction) => direction.phase === 'skipped') ? 'exec.blocked' : 'exec.succeeded'
              : undefined
  const errorSource = entry.blocked !== undefined
    ? { kind: entry.blocked.kind, message: entry.blocked.message }
    : primary?.error !== undefined
      ? { kind: primary.kind ?? 'unknown', message: primary.error }
      : undefined
  return {
    phase: active !== undefined ? 'exec.running' : directions.length === 0 ? 'exec.idle' : 'exec.finished',
    ...outcome === undefined ? {} : { outcome },
    ...primary === undefined ? {} : { direction: primary.direction },
    ...primary?.stage !== undefined ? { stage: primary.stage } : legacyStage === undefined ? {} : { stage: legacyStage },
    totalEvents,
    doneEvents,
    ...primary?.pendingEvents === undefined ? {} : { pendingEvents: primary.pendingEvents },
    ...primary?.batches === undefined ? {} : { batches: primary.batches },
    ...primary?.applied === undefined ? {} : { applied: primary.applied },
    ...primary?.bytes === undefined ? {} : { bytes: primary.bytes },
    ...errorSource === undefined ? {} : { error: errorSource },
  }
}
