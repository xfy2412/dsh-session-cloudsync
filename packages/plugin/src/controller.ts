/**
 * 一次同步的执行器与状态机：串行化任务、维护退避、记录逐会话结果。
 *
 * 控制器不碰 DSH 服务，只拿注入点：任务扫描/执行/写句柄 hold 与 persist。
 * 这样它既能在宿主里跑，也能在测试里用假的 runner 驱动；`index.ts` 只负责
 * 把真实服务接进来。
 *
 * @module dsh-session-cloudsync/controller
 */
import {
  classifySyncError,
  type BlockedDecision,
  type BlockedSessionState,
  type PullState,
  type SyncErrorKind,
  type SyncLogger,
  type UnmappedSessionState,
} from './engine.ts'
import type {
  DeviceLeaseView,
  ExecutionOutcome,
  ExecutionPhase,
  PlanRelation,
  SyncErrorView,
  SyncExecutionStatus,
  SyncRunView,
  SyncSchedulerView,
  SyncSessionStatus,
  SyncStatus,
  SyncTaskView,
} from './status.ts'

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
  /** 拉取完成后确认的 cwd 非便携性；用于持久化 cwdPending。 */
  readonly cwdNonPortable?: boolean
  /** 未映射会话所属的远端工作区；用于持久化 unmapped。 */
  readonly workspaceKey?: string
}

/** hold 失败：显式返回，不静默跳过。 */
export interface HoldFailure {
  readonly sessionId: string
  readonly message: string
  readonly outcome: 'exec.write-owned' | 'exec.blocked' | 'exec.failed'
}

/** 任务模式注入。 */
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
  /** 唯一的生产执行路径：扫描任务、逐条执行、管理写句柄。 */
  readonly tasks: TaskRunner
  /** 持久化 revision/pending/用户决定；写失败由注入方负责记录。 */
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
  private taskViews: readonly SyncTaskView[] = []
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
   * @param options - 任务执行、持久化与时钟注入点。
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
        tasks: this.taskViews,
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
    const map = new Map<string, SessionAggregate>()
    const ensure = (sessionId: string): SessionAggregate => {
      let value = map.get(sessionId)
      if (value === undefined) {
        if (!this.ordinals.has(sessionId)) {
          this.ordinals.set(sessionId, this.nextOrdinal)
          this.nextOrdinal += 1
        }
        value = {
          sessionId,
          cwdPending: false,
          updatedAt: now,
        }
        map.set(sessionId, value)
      }
      return value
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
      value.blocked = entry
      value.updatedAt = now
    }
    for (const [sessionId, entry] of this.blockedDecisions) {
      const value = ensure(sessionId)
      value.decision = entry
      value.updatedAt = now
    }
    // 任务表是主路径；规划完成即可发布 relation，不必等传输结束再补。
    for (const task of this.taskViews) {
      const value = ensure(task.sessionId)
      value.task = task
      value.updatedAt = now
    }
    return [...map.values()]
      .map((entry) => finishSessionView(entry, now))
      .sort((left, right) => {
        const leftOrdinal = this.ordinals.get(left.sessionId) ?? Number.MAX_SAFE_INTEGER
        const rightOrdinal = this.ordinals.get(right.sessionId) ?? Number.MAX_SAFE_INTEGER
        return leftOrdinal - rightOrdinal || left.sessionId.localeCompare(right.sessionId)
      })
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
      this.bump()
      this.persistNow()
    } else {
      this.persistNow()
    }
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
   * 逐个执行任务表（展示顺序由 ordinal 固定；新拉取的子代理先于父会话创建）。
   * @param errors - 收集失败项。
   */
  private async executeTaskList(
    errors: Array<{ kind: SyncErrorKind; message: string }>,
  ): Promise<void> {
    const runner = this.options.tasks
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
          this.applyTaskResult(task.sessionId, result)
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
          const {
            cwdNonPortable: _cwdNonPortable,
            workspaceKey: _workspaceKey,
            ...taskResult
          } = result
          this.updateTask({
            ...current,
            ...taskResult,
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
          kind: classified.kind,
          error: classified.message,
          outcome: classified.kind === 'diverged' ? 'exec.blocked' : 'exec.failed',
          ...classified.kind === 'diverged' ? { relation: 'plan.history-diverged' } : {},
        })
        this.options.logger?.warn(`dsh-session-cloudsync: ${task.sessionId} 任务失败（${classified.kind}）：${classified.message}`)
      }
    }
  }

  /** 把任务执行结果中的会话条件并入持久状态。 */
  private applyTaskResult(sessionId: string, result: TaskExecutionResult): void {
    let changed = false
    if (result.cwdNonPortable === true) {
      if (!this.cwdPending.has(sessionId)) {
        this.cwdPending.add(sessionId)
        changed = true
      }
    } else if (result.state === 'done' && this.cwdPending.delete(sessionId)) {
      changed = true
    }
    if (result.relation === 'plan.workspace-unmapped' && result.workspaceKey !== undefined) {
      const previous = this.unmapped.get(sessionId)
      if (previous === undefined || previous.workspaceKey !== result.workspaceKey) {
        this.unmapped.set(sessionId, {
          sessionId,
          workspaceKey: result.workspaceKey,
          revision: previous?.revision ?? 0,
          at: previous?.at ?? this.now(),
          ...result.createdAt === undefined ? {} : { createdAt: result.createdAt },
          ...result.formatVersion === undefined ? {} : { formatVersion: result.formatVersion },
        })
        changed = true
      }
    } else if (result.state === 'done' && this.unmapped.delete(sessionId)) {
      changed = true
    }
    if (result.state === 'done') {
      if (this.blocked.delete(sessionId)) changed = true
      if (this.blockedDecisions.delete(sessionId)) changed = true
    }
    if (changed) {
      this.bump()
      this.persistNow()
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
    this.running = true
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
    return this.runTaskMode(options, now)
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
    const runner = this.options.tasks
    const mode: 'auto' | 'manual' = options.manual === true ? 'manual' : 'auto'
    this.running = true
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
}

/** 生命周期匹配；任一方没有完整信息时退回按 sessionId。 */
function sameLifecycle(
  entry: { readonly createdAt: number; readonly formatVersion: number },
  createdAt: number,
  formatVersion: number,
): boolean {
  return entry.createdAt === createdAt && entry.formatVersion === formatVersion
}

/** 稳定聚合状态的内部中间态；对外只发布 SyncSessionStatus。 */
interface SessionAggregate {
  readonly sessionId: string
  task?: SyncTaskView
  cwdPending: boolean
  blocked?: BlockedSessionState
  decision?: BlockedDecision
  unmapped?: { readonly workspaceKey: string }
  updatedAt: number
}

/** 收束聚合视图并计算阶段/计数。 */
function finishSessionView(entry: SessionAggregate, now: number): SyncSessionStatus {
  const task = entry.task
  const totalEvents = task?.totalEvents ?? 0
  const doneEvents = task?.doneEvents ?? 0
  const remaining = Math.max(0, totalEvents - doneEvents)
  const upload = task?.direction === 'push' ? remaining : 0
  const download = task?.direction === 'pull' ? remaining : 0
  const relation = relationOf(entry)
  const execution = executionOf(entry)
  const lifecycleSource = entry.blocked ?? entry.decision
  const lifecycle = lifecycleSource !== undefined
    ? { createdAt: lifecycleSource.createdAt, formatVersion: lifecycleSource.formatVersion }
    : task?.createdAt !== undefined && task.formatVersion !== undefined
      ? { createdAt: task.createdAt, formatVersion: task.formatVersion }
      : undefined
  return {
    sessionId: entry.sessionId,
    relation,
    execution,
    resolution: entry.decision === undefined ? null : 'resolution.local-only',
    ...lifecycle === undefined ? {} : { lifecycle },
    ...task?.localLastSeq === undefined ? {} : { localLastSeq: task.localLastSeq },
    ...task?.remoteLastSeq === undefined ? {} : { remoteLastSeq: task.remoteLastSeq },
    ...task?.headChainHash === undefined ? {} : { headChainHash: task.headChainHash },
    ...task?.formatVersion === undefined ? {} : { formatVersion: task.formatVersion },
    pending: { upload, download },
    totalEvents,
    doneEvents,
    live: false,
    tailOpen: false,
    cwdPending: entry.cwdPending,
    updatedAt: now,
  }
}

/** 从任务或持久化条件推断计划关系。 */
function relationOf(entry: SessionAggregate): PlanRelation {
  if (entry.task?.relation !== undefined) return entry.task.relation
  if (entry.blocked !== undefined || entry.decision !== undefined) return 'plan.history-diverged'
  if (entry.unmapped !== undefined) return 'plan.workspace-unmapped'
  switch (entry.task?.reason) {
    case 'local-ahead': return 'plan.local-ahead'
    case 'remote-ahead': return 'plan.remote-ahead'
    case 'local-missing': return 'plan.local-missing'
    case 'remote-missing': return 'plan.remote-missing'
    case 'blocked': return 'plan.history-diverged'
    default: return 'plan.in-sync'
  }
}

/** 由任务或持久化条件推导新执行状态。 */
function executionOf(entry: SessionAggregate): SyncExecutionStatus {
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
    const errorKind = task.kind
      ?? (task.outcome === 'exec.write-owned'
        ? 'write-owned'
        : task.relation === 'plan.history-diverged' ? 'diverged' : 'unknown')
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
  const blocked = entry.blocked
  const decision = entry.decision
  return {
    phase: 'exec.idle',
    ...blocked !== undefined || decision !== undefined ? { outcome: 'exec.blocked' as const } : {},
    totalEvents: 0,
    doneEvents: 0,
    ...blocked === undefined ? {} : { error: { kind: blocked.kind, message: blocked.message } },
  }
}
