/**
 * M3 推送引擎：枚举本地会话，把事件批次推到自部署服务端。
 *
 * 不做拉取、不做客户端 UI；只负责“本地 → 服务端”的增量追加。链的第 0 个
 * 条目是封好的会话头（seq=-1），事件批次从下标 1 开始；服务端只存不透明
 * 密文，不解析内容。
 *
 * @module dsh-session-cloudsync/engine
 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  DEFAULT_BATCH_BYTES,
  DEFAULT_BATCH_EVENTS,
  eventBatchHash,
  headerChainHash,
  headerMetaOf,
  openEventBatch,
  openHeader,
  iterateEventBatches,
  sealEventBatch,
  sealEventBatchFromText,
  sealHeader,
  type SessionHeaderLike,
  type SessionHeaderMeta,
  type SyncEvent,
} from '../../shared/src/batches.ts'
import {
  BLOB_BATCH_CONTENT_TYPE,
  BLOB_BATCH_ENTRY_HEADER_BYTES,
  BLOB_BATCH_HEADER_BYTES,
  decodeBlobBatch,
  encodeBlobBatch,
  MAX_BATCH_BLOBS,
  MAX_BATCH_BODY_BYTES,
  MAX_BLOB_BYTES,
  type BlobKind,
} from '../../shared/src/blob-batch.ts'
import {
  ATTACHMENT_OVERHEAD_BYTES,
  collectAttachmentRefs,
  openAttachment,
  openAttachmentIndex,
  sealAttachment,
  sealAttachmentIndex,
  type AttachmentEntry,
  type AttachmentIndex,
  type AttachmentRef,
} from '../../shared/src/attachment.ts'

export type { AttachmentEntry, AttachmentIndex, AttachmentRef } from '../../shared/src/attachment.ts'
import { markerEquivalent, stableStringify } from '../../shared/src/chain.ts'
import { PROTOCOL_VERSION } from '../../shared/src/protocol.ts'
import { deriveMasterKeyAsync, sha256 } from '../../shared/src/crypto.ts'
import {
  sessionKeyOf,
  type SealedFrame,
  type SealedFrameRef,
} from '../../shared/src/sealed-frame.ts'
import { planSessionClosure } from './closure.ts'
import type { ProjectionWarmInput } from './projection-warm.ts'
import type { RemoteSessionSummary, SyncReceipt } from './sync-plan.ts'

/**
 * 本地附件读写的宿主桥。
 *
 * 实现由宿主用 `ctx.get('attachments')` 包出来：读要返回**校验过的明文**，
 * 写必须保证落盘对象的 `attachmentId` 与 ref 一致（图片归一化策略不同就报错，
 * 不要落一个 id 不同的对象）。
 */
export interface AttachmentBridge {
  /** 读本地附件正文；本地没有时返回 undefined。 */
  read(ref: AttachmentRef): Promise<Uint8Array | undefined>
  /** 本地是否已有该附件对象（不读正文）。 */
  exists(ref: AttachmentRef): Promise<boolean>
  /** 写入附件对象；实现必须校验写后 id 与 ref 一致。 */
  write(ref: AttachmentRef, data: Uint8Array): Promise<void>
}

/** 服务端能力缓存时长；服务端升级后一分钟内生效。 */
const CAPABILITY_TTL_MS = 60 * 1000
/** 规划阶段补读会话头批次引用的并发上限。 */
const METADATA_REF_CONCURRENCY = 4

/**
 * 跨设备插件版本同步的服务端能力。
 *
 * 客户端可以为这个能力提前做好设备颜色/peer 列表逻辑，但只有 `/health`
 * 明确声明后才发 `/v2/peers`；旧服务端不受影响，也不用把服务端改动塞进
 * 插件发版 tag。
 */
export const PLUGIN_SYNC_CAPABILITY = 'plugin-version-sync'

/** 服务端能力缓存：`base|token` → 能力集合与采集时间。 */
const capabilityCache = new Map<string, { readonly at: number; readonly capabilities: readonly string[] }>()
/** 同一服务地址/token 的能力检查并发合并，避免一批请求同时穿透缓存。 */
const capabilityInflight = new Map<string, Promise<readonly string[]>>()

/**
 * 读服务端 `/health` 的能力集合；带短缓存，供附件门控使用。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @returns 能力集合；请求失败时为空数组。
 */
export async function healthCapabilities(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
): Promise<readonly string[]> {
  const key = `${base}|${token}`
  const cached = capabilityCache.get(key)
  if (cached !== undefined && Date.now() - cached.at < CAPABILITY_TTL_MS) return cached.capabilities
  const pending = capabilityInflight.get(key)
  if (pending !== undefined) return await pending
  const check = (async (): Promise<readonly string[]> => {
    try {
      const { status, body } = await requestJson(fetchImpl, base, '/health', token)
      if (status !== 200 || body === null || typeof body !== 'object') return []
      const server = (body as Record<string, unknown>)['server']
      if (server === null || typeof server !== 'object') return []
      const raw = (server as Record<string, unknown>)['capabilities']
      const capabilities = Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : []
      capabilityCache.set(key, { at: Date.now(), capabilities })
      return capabilities
    } catch {
      return []
    } finally {
      capabilityInflight.delete(key)
    }
  })()
  capabilityInflight.set(key, check)
  return await check
}

/** 服务端会话头/快照里本引擎需要的字段。 */
export interface SnapshotLike {
  readonly header: SessionHeaderLike & { readonly id: string; readonly cwd?: string }
  readonly eventCount?: number
  readonly sizeBytes?: number
}

/** 读句柄的最小接口。 */
export interface ReadHandleLike {
  readonly header: SessionHeaderLike & { readonly id: string; readonly cwd?: string }
  readonly inheritedEventCount?: number
  read(): Promise<{ readonly events: readonly SyncEvent[] }>
  close(): Promise<void>
}

/** persistence 服务的最小接口。 */
export interface PersistenceLike {
  list(): Promise<readonly SnapshotLike[]>
  open(id: string, access: 'read'): Promise<ReadHandleLike>
}

/** 写句柄的最小接口。 */
export interface WriteHandleLike extends ReadHandleLike {
  append(events: readonly SyncEvent[]): Promise<void>
  flush(): Promise<void>
}

/** 创建本地会话头的字段。 */
export interface CreateHeaderLike {
  readonly version: number
  readonly id: string
  readonly createdAt: number
  readonly cwd: string
  readonly isSeeded: boolean
  readonly delegationDepth: number
  readonly agentPreset?: string
  readonly parentSession?: string
  readonly origin?: string
}

/** 创建会话的选项。 */
export interface CreateOptions {
  readonly inheritedEventCount?: number
}

/** 拉取所需的 persistence 接口。 */
export interface PullPersistenceLike {
  stat(id: string): Promise<SnapshotLike | undefined>
  create(header: CreateHeaderLike, options?: CreateOptions): Promise<WriteHandleLike>
  open(id: string, access: 'read' | 'write'): Promise<WriteHandleLike>
}

/** sessions 服务的最小接口。 */
export interface SessionsLike<Session> {
  get(id: string): Session | undefined
  flush(session: Session): Promise<boolean>
}

/** 一次同步的配置。 */
export interface EngineConfig {
  /** 服务端基地址，例如 `http://127.0.0.1:8787`。 */
  readonly serverUrl: string
  /** 设备 token。 */
  readonly token: string
  /** 同步口令；不落盘。 */
  readonly passphrase: string
  /** 可选：base64 的 16 字节 KDF 盐；缺省由服务端地址派生。 */
  readonly salt?: string
  /** 是否同步子代理会话，默认 true。 */
  readonly includeSubagents?: boolean
  /** 显式选中的根会话 id；缺省（undefined）只用于底层调用，等同于全选。 */
  readonly syncSessionIds?: readonly string[]
  /** 单批事件上限，默认 50。 */
  readonly batchEvents?: number
  /** 单批规范 JSON 字节上限，默认 256 KiB。 */
  readonly batchBytes?: number
  /** 单次 HTTP 读取超时（毫秒），默认 10s。 */
  readonly requestTimeoutMs?: number
  /** 当前 DSH 进程的 clientInstanceId；用于租约 owner。 */
  readonly clientId?: string
}

/** 默认单次 HTTP 读取超时。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000

/**
 * 当前引擎使用的 clientInstanceId。
 * @param config - 引擎配置。
 * @returns 配置值或测试用固定十六进制 id。
 */
export function clientIdOf(config: EngineConfig): string {
  return config.clientId ?? '0000000000000000'
}

/**
 * 给每次 fetch 加读取超时；调用方已有 signal 时尊重它。
 * @param fetchImpl - 底层 fetch。
 * @param timeoutMs - 超时毫秒；缺省 10s。
 * @returns 带超时信号的 fetch。
 */
function withRequestTimeout(fetchImpl: typeof fetch, timeoutMs?: number): typeof fetch {
  const ms = timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const signal = init?.signal ?? AbortSignal.timeout(ms)
    return fetchImpl(input, { ...init, signal })
  }) as typeof fetch
}

/** 日志接口。 */
export interface SyncLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

/** 一次同步操作内部的细分阶段。 */
export type SyncStage =
  | 'reading'
  | 'planning'
  | 'sealing'
  | 'uploading'
  | 'committing'
  | 'downloading'
  | 'verifying'
  | 'applying'
  | 'flushing'
  | 'projecting'
  | 'attaching'
  | 'waiting-write'
  | 'waiting-live'
  | 'waiting-cwd'
  | 'waiting-retry'
  | 'done'
  | 'failed'

/** 单个同步操作的墙钟样本；用于性能采集，不参与同步语义。 */
export interface SyncPerfSample {
  readonly direction: 'push' | 'pull'
  readonly sessionId: string
  readonly stage: 'read' | 'seal' | 'upload' | 'append' | 'download' | 'apply' | 'flush' | 'verify'
  readonly ms: number
  readonly bytes?: number
  /** 该操作本身同步占用主线程；histogram 来不及在 metric 前采样。 */
  readonly blocking?: boolean
}

/** 操作开始标记；采集器据此把事件循环延迟归因到具体操作。 */
export type SyncPerfStart = Pick<SyncPerfSample, 'direction' | 'sessionId' | 'stage'>

/** 一轮同步中某个会话的实时阶段。 */
export interface SyncProgress {
  /** 会话 id。 */
  readonly sessionId: string
  /** 推送或拉取。 */
  readonly direction: 'push' | 'pull'
  /** 当前阶段。 */
  readonly phase: 'start' | 'progress' | 'transferred' | 'committed' | 'done' | 'error'
  /** 当前细分阶段；缺省表示只上报粗粒度进度。 */
  readonly stage?: SyncStage
  /** 0–1 的粗粒度进度。 */
  readonly progress: number
  /** 本方向计划处理的事件数。 */
  readonly totalEvents?: number
  /** 本方向已完成的事件数。 */
  readonly doneEvents?: number
  /** 本方向计划处理的批次数。 */
  readonly totalBatches?: number
  /** 本方向已完成的批次数。 */
  readonly doneBatches?: number
  /** 本方向计划传输的密文字节数。 */
  readonly bytes?: number
  /** 本方向已传输的密文字节数。 */
  readonly doneBytes?: number
  /** 失败说明。 */
  readonly error?: string
  /** 本次推送的批次数量（完成时）。 */
  readonly batches?: number
}

/** 引擎依赖。 */
export interface SyncDeps<Session> {
  readonly persistence: PersistenceLike
  readonly sessions: SessionsLike<Session>
  readonly config: EngineConfig
  readonly logger?: SyncLogger
  /** 测试可替换；默认全局 fetch。 */
  readonly fetch?: typeof fetch
  /** 本地附件读写桥；缺省表示宿主没提供附件服务，附件通道整体跳过。 */
  readonly attachments?: AttachmentBridge
  /**
   * 判断事件尾巴是否还有未闭合的 turn；DSH 宿主传
   * `interruptedTurnClosers(events).length > 0`。缺省按闭合处理。
   */
  readonly isTailOpen?: (events: readonly SyncEvent[]) => boolean
  /** 打开写句柄；冷会话推送前补 end-seed 用，缺省时跳过补 marker。 */
  readonly openWrite?: (id: string) => Promise<WriteHandleLike>
  /** 实时阶段回调；不抛异常，调用方负责容错。 */
  readonly onProgress?: (progress: SyncProgress) => void
  /** 操作级墙钟样本；只在调试性能采集时提供。 */
  readonly onPerf?: (sample: SyncPerfSample) => void
  /** 操作开始标记；用于事件循环延迟归因。 */
  readonly onPerfStart?: (sample: SyncPerfStart) => void
  /** 由根会话的本机 cwd 解析 workspaceKey；V2 推送必需。 */
  readonly workspaceKeyOf: (sessionId: string, cwd: string) => string | undefined
  /** 已持久化的 receipt；有可信 v2 检查点时可用于跳过前缀校验。 */
  readonly receipt?: SyncReceipt
}

/** 会话封帧的压缩状态；mixed 表示旧帧未压缩、新帧 zstd。 */
export type SessionCompression = 'none' | 'zstd' | 'mixed'

/**
 * 由 manifest 条目推导压缩状态。
 * @param frames - 封帧引用（可含未压缩旧帧）。
 * @returns none / zstd / mixed。
 */
function compressionOfFrames(frames: readonly SealedFrameRef[]): SessionCompression {
  if (frames.length === 0) return 'none'
  const compressed = frames.reduce((count, frame) => count + (frame.compression === 'zstd' ? 1 : 0), 0)
  return compressed === 0 ? 'none' : compressed === frames.length ? 'zstd' : 'mixed'
}

/** 单个会话的同步结果。 */
export interface SessionSyncReport {
  readonly sessionId: string
  readonly status: 'pushed' | 'up-to-date' | 'remote-ahead' | 'skipped' | 'error'
  readonly compression?: SessionCompression
  readonly batches?: number
  readonly bytes?: number
  /** 本次计划上传的事件数。 */
  readonly totalEvents?: number
  /** 本次已完成上传的事件数。 */
  readonly doneEvents?: number
  /**
   * 推送完成（或已是最新）后，远端与本机共同到达的最末事件序号。
   * 调用方据此写回执；不要用规划阶段的估算值，否则下一轮会把刚上传的
   * 事件重新算成“待下载”。
   */
  readonly lastSeq?: number
  /** 推送完成后的链头哈希；无法确定时省略（回执按通配处理）。 */
  readonly headChainHash?: string
  /** 等待拉取的事件数（例如 push 看到 remote-ahead）。 */
  readonly pendingEvents?: number
  readonly error?: string
  readonly kind?: SyncErrorKind
  /** 本地尾巴是否还有未闭合的 turn；只在读到事件后可知。 */
  readonly tailOpen?: boolean
  /** 最后 cwd 是否在工作区外；只做本地警告，不影响哈希/同步身份。 */
  readonly cwdNonPortable?: boolean
  /** 会话生命周期，用于把阻塞决定绑定到具体一代会话。 */
  readonly createdAt?: number
  readonly formatVersion?: number
  /** 本次验证完成后可写回 receipt v2 的检查点。 */
  readonly receiptCheckpoint?: ReceiptCheckpoint
  /** 本次完整附件检查确认，或快速路径沿用的服务器附件计数。 */
  readonly remoteAttachmentCount?: number
}

/** receipt v2 中描述“已验证到哪里”的最小检查点。 */
export interface ReceiptCheckpoint {
  readonly verifiedThroughSeq: number
  readonly verifiedThroughBatchIndex: number
  readonly remoteBatchCount: number
}

/** 一次同步的总结果。 */
export interface SyncReport {
  readonly configured: boolean
  readonly reason?: string
  readonly sessions: readonly SessionSyncReport[]
}

/** 拉取依赖。 */
export interface PullDeps<Session> {
  readonly persistence: PullPersistenceLike
  readonly sessions: SessionsLike<Session>
  readonly config: EngineConfig
  /** 已持久化的 receipt；有可信 v2 检查点时可用于跳过前缀校验。 */
  readonly receipt?: SyncReceipt
  /** V2：由远端 workspaceKey 解析本机落点；未映射返回 undefined。 */
  readonly workspacePathOf: (workspaceKey: string) => string | undefined
  /** 拉取完成后挂回工作区；失败由调用方处理。 */
  readonly attach?: (sessionId: string, workspacePath?: string) => Promise<void>
  /** 首次拉取成功的根会话；宿主可据此加入上传选择。 */
  readonly onFirstPull?: (sessionId: string) => void
  /** 取启动时预占的写句柄（抢占成功时用它，避免再 open 撞所有权）；缺省时自行 open。 */
  readonly takeHeldHandle?: (id: string) => WriteHandleLike | undefined
  /**
   * 拉取后让宿主的投影缓存（标题、`sessionListMetadata`）追上本地日志。
   * 缓存是派生数据：实现必须自己吞掉失败，不能改变拉取结果。
   */
  readonly warm?: (input: ProjectionWarmInput) => Promise<void>
  readonly logger?: SyncLogger
  readonly fetch?: typeof fetch
  /** 本地附件读写桥；缺省表示宿主没提供附件服务，附件通道整体跳过。 */
  readonly attachments?: AttachmentBridge
  /** 在第一次本地写入之前落盘 pending 记录。 */
  readonly beforeApply?: (sessionId: string, targetSeq: number) => Promise<void>
  /**
   * 本地追加/flush 完成后清除 pending。`pullOnce` 会把工作区挂载延后到
   * 整轮 apply 结束，因此这里不代表已经 attach。
   */
  readonly afterApply?: (sessionId: string) => Promise<void>
  /** 实时阶段回调；不抛异常，调用方负责容错。 */
  readonly onProgress?: (progress: SyncProgress) => void
  /** 操作级墙钟样本；只在调试性能采集时提供。 */
  readonly onPerf?: (sample: SyncPerfSample) => void
  /** 操作开始标记；用于事件循环延迟归因。 */
  readonly onPerfStart?: (sample: SyncPerfStart) => void
}

/** 接收端 cwd 修正的依赖。 */
export interface CorrectCwdDeps<Session> {
  readonly persistence: PullPersistenceLike
  readonly sessions: SessionsLike<Session>
  readonly config: EngineConfig
  /** 本机目标工作区根；必须是已存在的 canonical workspace path。 */
  readonly targetPath: string
  readonly fetch?: typeof fetch
  readonly logger?: SyncLogger
}

/** 接收端 cwd 修正结果。 */
export interface CwdCorrectionResult {
  readonly ok: boolean
  readonly status: 'corrected' | 'already-portable' | 'needs-sync' | 'lease-held' | 'attached' | 'error'
  readonly message?: string
}

/** 一个等待人工处理、不能继续写入的会话。 */
export interface BlockedSessionState {
  readonly sessionId: string
  readonly createdAt: number
  readonly formatVersion: number
  readonly kind: SyncErrorKind
  readonly message: string
  readonly at: number
}

/** 用户对一个分叉会话的人工决定。 */
export interface BlockedDecision {
  readonly sessionId: string
  readonly createdAt: number
  readonly formatVersion: number
  /** 仅本地继续：不再自动提示分叉，也不参与后续同步。 */
  readonly action: 'ignore'
  readonly message: string
  readonly at: number
}

/** 一次未完成的拉取。 */
export interface PendingApply {
  readonly sessionId: string
  readonly targetSeq: number
  readonly at: number
}

/** 未映射的远端会话；持久化后即使游标越过也能继续提示和回填。 */
export interface UnmappedSessionState {
  /** 远端会话 id。 */
  readonly sessionId: string
  /** 远端 manifest 的 workspaceKey。 */
  readonly workspaceKey: string
  /** 该会话在服务端 cursor 里的 revision；回填从这里之前重放。 */
  readonly revision: number
  /** 会话创建时间（若有）。 */
  readonly createdAt?: number
  /** 会话格式代际（若有）。 */
  readonly formatVersion?: number
  /** 第一次记录的时间。 */
  readonly at: number
}

/** 拉取游标。 */
export interface PullState {
  /** 已处理到的服务端 revision；0 表示从头扫描。 */
  readonly revision: number
  /** `/v2/changes` 的不透明游标；缺省表示从第一页开始。 */
  readonly cursor?: string
  /** 上次崩溃前未完成的会话。 */
  readonly pending?: PendingApply
  /** 等待用户决定 cwd 修正/跳过的会话 id。 */
  readonly cwdPending?: readonly string[]
  /** 已分叉、等待人工处理的会话。 */
  readonly blocked?: readonly BlockedSessionState[]
  /** 用户已经选择仅本地继续的会话；抑制重复阻塞。 */
  readonly blockedDecisions?: readonly BlockedDecision[]
  /** 等待映射的远端会话；映射完成后用于回填。 */
  readonly unmapped?: readonly UnmappedSessionState[]
}

/** 单个会话的拉取结果。 */
export interface PullSessionReport {
  readonly sessionId: string
  readonly status: 'pulled' | 'up-to-date' | 'partial' | 'local-active' | 'write-owned' | 'local-ahead' | 'tombstone' | 'unmapped' | 'excluded' | 'error'
  readonly compression?: SessionCompression
  readonly applied?: number
  /** 本次计划处理/已经安全可见的事件数。 */
  readonly totalEvents?: number
  /** 仍未处理的事件数（开放尾等待安全边界、local-active 等）。 */
  readonly pendingEvents?: number
  readonly error?: string
  readonly kind?: SyncErrorKind
  /** 远端 manifest 的 workspaceKey（若有）。 */
  readonly workspaceKey?: string
  /** 最后 cwd 是否在工作区外；只做本地警告，不影响哈希/同步身份。 */
  readonly cwdNonPortable?: boolean
  /** 会话生命周期，用于把阻塞决定绑定到具体一代会话。 */
  readonly createdAt?: number
  readonly formatVersion?: number
  /** 该会话在 cursor 里的 revision；仅未映射会话回填使用。 */
  readonly revision?: number
  /** 本次验证完成后可写回 receipt v2 的检查点。 */
  readonly receiptCheckpoint?: ReceiptCheckpoint
}

/** 一次拉取的总结果。 */
export interface PullReport {
  readonly configured: boolean
  readonly reason?: string
  readonly sessions: readonly PullSessionReport[]
  readonly revision: number
  /** 下次拉取继续使用的 `/v2/changes` 不透明游标。 */
  readonly cursor?: string
}

/** 服务端 manifest 中本引擎需要的字段。 */
interface RemoteManifest {
  readonly sessionId: string
  readonly formatVersion: number
  readonly createdAt: number
  readonly lastSeq: number
  readonly workspaceKey?: string
  readonly tailOpen?: boolean
  readonly safeThroughSeq?: number
  readonly parentSession?: string
  readonly origin?: string
  readonly delegationDepth?: number
  readonly frames: readonly SealedFrameRef[]
  readonly batches?: readonly SealedFrameRef[]
  readonly batchCount?: number
  readonly headChainHash?: string
  readonly compression?: SessionCompression
  /** false 表示 frames 只含 header + 尾部帧，不能用于扫描历史附件覆盖。 */
  readonly framesComplete?: boolean
  readonly updatedAt: number
  readonly deletedAt?: number
}

/** 服务端错误。 */
export class SyncHttpError extends Error {
  /** HTTP 状态码。 */
  readonly status: number
  /** 服务端错误码（如果有）。 */
  readonly code: string | undefined

  /**
   * @param message - 错误说明。
   * @param status - HTTP 状态码。
   * @param code - 服务端错误码。
   */
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'SyncHttpError'
    this.status = status
    this.code = code
  }
}

/**
 * 规范化服务端地址；非法地址返回空串，避免把 `https;//...` 这类输入直接交给 fetch。
 * @param url - 配置里的地址。
 * @returns 去掉末尾斜杠的地址；空串表示地址非法。
 */
export function normalizeBase(url: string): string {
  const trimmed = url.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    // 盐与请求地址都从这里取：大小写、默认端口、尾斜杠必须归一到同一形态。
    if (parsed.search !== '' || parsed.hash !== '') return ''
    const path = parsed.pathname.replace(/\/+$/u, '')
    return `${parsed.protocol}//${parsed.host}${path}`
  } catch {
    return ''
  }
}

/** 同步错误的粗分类，供退避与 UI 文案使用。 */
export type SyncErrorKind =
  | 'auth'
  | 'forbidden'
  | 'not-found'
  | 'lease-held'
  | 'diverged'
  | 'gone'
  | 'quota'
  | 'rate-limited'
  | 'server'
  | 'network'
  | 'crypto'
  | 'format'
  | 'config'
  | 'attachment'
  | 'unknown'

/** 分类后的错误。 */
export interface ClassifiedSyncError {
  readonly kind: SyncErrorKind
  readonly message: string
  readonly retryable: boolean
}

/**
 * 把异常归类成稳定的错误种类。
 * @param error - 同步过程中抛出的异常。
 * @returns 种类、可读消息与是否值得自动重试。
 */
export function classifySyncError(error: unknown): ClassifiedSyncError {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof AttachmentSyncError) return { kind: 'attachment', message, retryable: true }
  if (error instanceof SyncHttpError) {
    switch (error.status) {
      case 401: return { kind: 'auth', message, retryable: false }
      case 403: return { kind: 'forbidden', message, retryable: false }
      case 404: return {
        kind: 'not-found',
        message: error.code === undefined
          ? `${message}；如果服务端是 0.0.x，请升级到 0.1.0（插件 0.1.0 只支持 /v2）`
          : message,
        retryable: false,
      }
      case 410: return { kind: 'gone', message, retryable: false }
      case 507: return { kind: 'quota', message, retryable: true }
      case 429: return { kind: 'rate-limited', message, retryable: true }
      default: break
    }
    if (error.status === 409) {
      if (error.code === 'lease-held') return { kind: 'lease-held', message, retryable: true }
      if (error.code === 'diverged') return { kind: 'diverged', message, retryable: false }
      return { kind: 'format', message, retryable: false }
    }
    if (error.status >= 500) return { kind: 'server', message, retryable: true }
    return { kind: 'unknown', message, retryable: true }
  }
  if (/认证失败|keyId|明文哈希|解密|密钥/u.test(message)) return { kind: 'crypto', message, retryable: false }
  if (/diverged|分叉/u.test(message)) return { kind: 'diverged', message, retryable: false }
  if (/seq|manifest|格式|会话头|批次/u.test(message)) return { kind: 'format', message, retryable: false }
  if (/fetch failed|ECONN|ETIMEDOUT|timeout|network|socket|ENOTFOUND/u.test(message)) return { kind: 'network', message, retryable: true }
  if (/未配置|配置/u.test(message)) return { kind: 'config', message, retryable: false }
  return { kind: 'unknown', message, retryable: true }
}

/**
 * 由服务端地址派生缺省盐；同一服务端的设备得到同一把盐。
 * @param base - 规范化后的服务端地址。
 * @returns 16 字节盐。
 */
function defaultSalt(base: string): Buffer {
  return Buffer.from(sha256(`dsh-session-cloudsync/v1|${base}`).slice(0, 32), 'hex')
}

/**
 * 解析配置里的盐；缺省时按服务端地址派生。
 * @param config - 同步配置。
 * @param base - 规范化后的服务端地址。
 * @returns 16 字节盐。
 */
function resolveSalt(config: Pick<EngineConfig, 'salt'>, base: string): Buffer {
  if (config.salt === undefined || config.salt === '') return defaultSalt(base)
  const salt = Buffer.from(config.salt, 'base64')
  if (salt.length !== 16) throw new Error('salt 必须是 base64 的 16 字节值')
  return salt
}

const MASTER_KEY_CACHE_LIMIT = 8
const masterKeyCache = new Map<string, Buffer>()

/**
 * 异步派生并缓存主密钥；缓存键不保存口令明文。
 * @param passphrase - 同步口令。
 * @param salt - keybox 盐。
 * @returns 32 字节主密钥。
 */
async function deriveMasterKeyCached(passphrase: string, salt: Buffer): Promise<Buffer> {
  const cacheKey = sha256(Buffer.concat([Buffer.from('v1\0', 'utf8'), Buffer.from(passphrase, 'utf8'), Buffer.from([0]), salt]))
  const cached = masterKeyCache.get(cacheKey)
  if (cached !== undefined) return cached
  const derived = await deriveMasterKeyAsync(passphrase, salt)
  if (masterKeyCache.size >= MASTER_KEY_CACHE_LIMIT) {
    const oldest = masterKeyCache.keys().next().value
    if (oldest !== undefined) masterKeyCache.delete(oldest)
  }
  masterKeyCache.set(cacheKey, derived)
  return derived
}

/**
 * 发一个请求并解析 JSON。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param path - 路径（以 `/` 开头）。
 * @param token - 设备 token。
 * @param init - 额外请求参数。
 * @returns 状态码与响应体。
 */
async function requestJson(
  fetchImpl: typeof fetch,
  base: string,
  path: string,
  token: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const response = await fetchImpl(`${base}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...init.headers,
    },
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text === '' ? undefined : JSON.parse(text) as unknown,
  }
}

/**
 * 从响应体里取错误信息。
 * @param body - 响应体。
 * @returns 错误码与消息。
 */
function errorOf(body: unknown): { code?: string; message: string } {
  if (body === null || typeof body !== 'object') return { message: '服务端返回了非 JSON 错误' }
  const error = (body as Record<string, unknown>)['error']
  if (error === null || typeof error !== 'object') return { message: '服务端返回了未知错误' }
  const record = error as Record<string, unknown>
  return {
    ...typeof record['code'] === 'string' ? { code: record['code'] } : {},
    message: typeof record['message'] === 'string' ? record['message'] : '服务端返回了未知错误',
  }
}

/**
 * 读取远端 manifest；404 视为不存在。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @returns manifest 或 undefined。
 */
async function readManifest(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
): Promise<RemoteManifest | undefined> {
  const { status, body } = await requestJson(fetchImpl, base, `/v2/sessions/${encodeURIComponent(sessionId)}/manifest`, token)
  if (status === 404) return undefined
  if (status !== 200) {
    const error = errorOf(body)
    throw new SyncHttpError(error.message, status, error.code)
  }
  if (body === null || typeof body !== 'object') throw new Error('manifest 响应不是对象')
  const value = (body as Record<string, unknown>)['value']
  if (value === null || typeof value !== 'object') throw new Error('manifest 响应缺少 value')
  const manifest = (value as Record<string, unknown>)['manifest']
  if (manifest === null || typeof manifest !== 'object') throw new Error('manifest 响应缺少 manifest')
  const record = manifest as Record<string, unknown>
  const refs = record['batches']
  if (!Array.isArray(refs)) throw new Error('manifest.batches 不是数组')
  return { ...record, frames: refs } as unknown as RemoteManifest
}

interface RemoteSummaryResponse {
  readonly sessionId: string
  readonly formatVersion: number
  readonly createdAt: number
  readonly lastSeq: number
  readonly headChainHash: string
  readonly manifestDigest?: string
  readonly batchCount?: number
  readonly workspaceKey?: string | null
  readonly tailOpen?: boolean | null
  readonly safeThroughSeq?: number | null
  readonly parentSession?: string | null
  readonly origin?: string | null
  readonly delegationDepth?: number | null
  readonly updatedAt?: number
  readonly deletedAt?: number | null
  readonly compression?: SessionCompression
}

/**
 * 读单个会话摘要；404 返回 undefined。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @returns 摘要或 undefined。
 */
async function readRemoteSummary(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
): Promise<RemoteSummaryResponse | undefined> {
  const { status, body } = await requestJson(
    fetchImpl, base, `/v2/sessions/${encodeURIComponent(sessionId)}/summary`, token,
  )
  if (status === 404) return undefined
  if (status !== 200) {
    const error = errorOf(body)
    throw new SyncHttpError(error.message, status, error.code)
  }
  if (body === null || typeof body !== 'object') throw new Error('summary 响应不是对象')
  const value = (body as Record<string, unknown>)['value']
  if (value === null || typeof value !== 'object') throw new Error('summary 响应缺少 value')
  return value as RemoteSummaryResponse
}

/**
 * 读一页批次引用，并用 expectedManifestDigest 检查版本。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param from - 起始帧下标。
 * @param limit - 本页上限。
 * @param manifestDigest - 期望的 manifest 摘要。
 * @returns 本页引用和远端总帧数。
 */
async function readRemoteBatchRefsPage(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  from: number,
  limit: number,
  manifestDigest: string,
): Promise<{ readonly batches: readonly SealedFrameRef[]; readonly batchCount: number }> {
  const params = new URLSearchParams({
    from: String(from),
    limit: String(limit),
    expectedManifestDigest: manifestDigest,
  })
  const { status, body } = await requestJson(
    fetchImpl, base, `/v2/sessions/${encodeURIComponent(sessionId)}/batches?${params.toString()}`, token,
  )
  if (status !== 200) {
    const error = errorOf(body)
    throw new SyncHttpError(error.message, status, error.code)
  }
  if (body === null || typeof body !== 'object') throw new Error('batches 响应不是对象')
  const value = (body as Record<string, unknown>)['value']
  if (value === null || typeof value !== 'object') throw new Error('batches 响应缺少 value')
  const page = value as Record<string, unknown>
  if (page['manifestDigest'] !== manifestDigest) throw new Error('batches 的 manifestDigest 与摘要不一致')
  const batches = page['batches']
  const batchCount = page['batchCount']
  if (!Array.isArray(batches) || typeof batchCount !== 'number' || !Number.isSafeInteger(batchCount)) {
    throw new Error('batches 响应缺少有效的 batches/batchCount')
  }
  return { batches: batches as SealedFrameRef[], batchCount }
}

/**
 * 有可信 receipt v2 时，用摘要 + 从已验证帧开始的尾部批次重建远端视图。
 * 无 receipt、旧服务端或摘要不完整时回退完整 manifest。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param receipt - 已持久化的 receipt。
 * @returns 远端 manifest（frames 可能只是 header + 尾部帧）或 undefined。
 */
async function readRemoteManifestForReceipt(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  receipt: SyncReceipt | undefined,
): Promise<RemoteManifest | undefined> {
  const version = receipt?.receiptVersion
  const fromIndex = receipt?.verifiedThroughBatchIndex
  const verifiedSeq = receipt?.verifiedThroughSeq
  const priorBatchCount = receipt?.remoteBatchCount
  if (receipt === undefined || version !== 2
    || fromIndex === undefined || verifiedSeq === undefined || priorBatchCount === undefined) {
    return readManifest(fetchImpl, base, token, sessionId)
  }
  const summary = await readRemoteSummary(fetchImpl, base, token, sessionId)
  if (summary === undefined) return undefined
  if (summary.manifestDigest === undefined || summary.batchCount === undefined
    || summary.updatedAt === undefined) {
    return readManifest(fetchImpl, base, token, sessionId)
  }
  if (!(await healthCapabilities(fetchImpl, base, token)).includes('batches')) {
    return readManifest(fetchImpl, base, token, sessionId)
  }
  if (fromIndex < 0 || fromIndex >= summary.batchCount
    || priorBatchCount < 1 || summary.batchCount < priorBatchCount) {
    return readManifest(fetchImpl, base, token, sessionId)
  }
  const headerRef = await readRemoteHeaderRefFromBatches(
    fetchImpl, base, token, sessionId, summary,
  )
  const tail: SealedFrameRef[] = []
  const unchangedHead = summary.headChainHash === receipt.remoteHeadChainHash
  const unchangedCount = summary.batchCount === priorBatchCount
  if (!(unchangedHead && unchangedCount)) {
    let from = Math.max(fromIndex, 1)
    while (from < summary.batchCount) {
      const page = await readRemoteBatchRefsPage(
        fetchImpl, base, token, sessionId, from, 1000, summary.manifestDigest,
      )
      if (page.batchCount !== summary.batchCount) throw new Error('batches 的 batchCount 与摘要不一致')
      if (page.batches.length === 0) throw new Error('batches 返回空页但尚未覆盖全部帧')
      tail.push(...page.batches)
      from += page.batches.length
    }
  }
  const frames = [headerRef, ...tail]
  return {
    sessionId,
    formatVersion: summary.formatVersion,
    createdAt: summary.createdAt,
    lastSeq: summary.lastSeq,
    headChainHash: summary.headChainHash,
    ...summary.compression === undefined ? {} : { compression: summary.compression },
    ...summary.workspaceKey === undefined || summary.workspaceKey === null ? {} : { workspaceKey: summary.workspaceKey },
    ...summary.tailOpen === undefined || summary.tailOpen === null ? {} : { tailOpen: summary.tailOpen },
    ...summary.safeThroughSeq === undefined || summary.safeThroughSeq === null ? {} : { safeThroughSeq: summary.safeThroughSeq },
    ...summary.parentSession === undefined || summary.parentSession === null ? {} : { parentSession: summary.parentSession },
    ...summary.origin === undefined || summary.origin === null ? {} : { origin: summary.origin },
    ...summary.delegationDepth === undefined || summary.delegationDepth === null ? {} : { delegationDepth: summary.delegationDepth },
    updatedAt: summary.updatedAt,
    ...summary.deletedAt === undefined || summary.deletedAt === null ? {} : { deletedAt: summary.deletedAt },
    frames,
    batches: frames,
    batchCount: summary.batchCount,
    framesComplete: false,
  }
}

/**
 * 从远端帧位置和已验证序号生成 receipt v2 检查点。
 * @param remote - 远端 manifest（frames 可以是尾部子集）。
 * @param verifiedThroughSeq - 已验证到的本地末序号。
 * @returns 检查点；找不到对应帧时为 undefined。
 */
function receiptCheckpointOf(remote: RemoteManifest, verifiedThroughSeq: number): ReceiptCheckpoint | undefined {
  const batchCount = remote.batchCount ?? remote.frames.length
  if (batchCount < 1) return undefined
  if (verifiedThroughSeq < 0) {
    return { verifiedThroughSeq, verifiedThroughBatchIndex: 0, remoteBatchCount: batchCount }
  }
  const frame = remote.frames.find((item) => item.index > 0 && item.seqFrom <= verifiedThroughSeq && item.seqTo >= verifiedThroughSeq)
  if (frame === undefined) return undefined
  return { verifiedThroughSeq, verifiedThroughBatchIndex: frame.index, remoteBatchCount: batchCount }
}

/**
 * 上传一个 blob。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param bytes - 密文字节。
 * @param kind - blob 类别，默认 `frame`。
 */
async function uploadBlob(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  bytes: Uint8Array,
  kind: BlobKind = 'frame',
): Promise<void> {
  const response = await fetchImpl(`${base}/v2/blobs?kind=${kind}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
    },
    body: bytes,
  })
  const text = await response.text()
  if (response.status !== 200 && response.status !== 201) {
    const body = text === '' ? undefined : JSON.parse(text) as unknown
    const error = errorOf(body)
    throw new SyncHttpError(error.message, response.status, error.code)
  }
}

/** 待上传的一个 blob。 */
interface BlobUploadEntry {
  readonly kind: BlobKind
  readonly bytes: Buffer
}

/**
 * 按服务端限制分批上传 blob：批量请求 8 MiB / 64 条，单条超过批量容量时
 * 回退单 blob 接口。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param entries - 待上传条目。
 */
async function uploadEntries(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  entries: readonly BlobUploadEntry[],
): Promise<void> {
  const flush = async (group: readonly BlobUploadEntry[]): Promise<void> => {
    if (group.length === 0) return
    const response = await fetchImpl(`${base}/v2/blobs/batch`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': BLOB_BATCH_CONTENT_TYPE,
      },
      body: encodeBlobBatch(group.map((entry) => ({ kind: entry.kind, data: entry.bytes }))),
    })
    const text = await response.text()
    if (response.status !== 200 && response.status !== 201) {
      const body = text === '' ? undefined : JSON.parse(text) as unknown
      const error = errorOf(body)
      throw new SyncHttpError(error.message, response.status, error.code)
    }
  }
  let group: BlobUploadEntry[] = []
  let groupBytes = BLOB_BATCH_HEADER_BYTES
  for (const entry of entries) {
    if (entry.bytes.length + BLOB_BATCH_ENTRY_HEADER_BYTES > MAX_BATCH_BODY_BYTES) {
      await flush(group)
      group = []
      groupBytes = BLOB_BATCH_HEADER_BYTES
      await uploadBlob(fetchImpl, base, token, entry.bytes, entry.kind)
      continue
    }
    if (group.length >= MAX_BATCH_BLOBS || groupBytes + entry.bytes.length + BLOB_BATCH_ENTRY_HEADER_BYTES > MAX_BATCH_BODY_BYTES) {
      await flush(group)
      group = []
      groupBytes = BLOB_BATCH_HEADER_BYTES
    }
    group.push(entry)
    groupBytes += entry.bytes.length + BLOB_BATCH_ENTRY_HEADER_BYTES
  }
  await flush(group)
}

/**
 * 批量上传封帧。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sealed - 已封好的帧。
 */
async function uploadBlobs(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sealed: readonly SealedFrame[],
): Promise<void> {
  await uploadEntries(fetchImpl, base, token, sealed.map((entry) => ({ kind: 'frame', bytes: entry.bytes })))
}

/** 附件同步失败：拉取/修复在 apply 之前中止。 */
export class AttachmentSyncError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AttachmentSyncError'
  }
}

/** 一次推送里某个附件的处理结果；同一附件跨批次只读/只加密一次。 */
type AttachmentRunEntry =
  | { readonly state: 'uploaded'; readonly blobSha256: string; readonly bytes: number }
  | { readonly state: 'tooLarge'; readonly bytes: number }
  | { readonly state: 'missing' }

/** 一个批次附件处理完后的帧字段。 */
interface FrameAttachmentFields {
  readonly attachmentIndexSha256: string
  readonly attachmentBlobs?: readonly string[]
}

/**
 * 读取远端所有附件索引，得到已登记/已标记 tooLarge 的附件 id。
 *
 * 仅用于“下一次真实帧顺带索引”的补传判断；单个坏索引不影响其它索引。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端基地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param sessionKey - 会话密钥。
 * @param remote - 远端 manifest。
 * @returns 已覆盖的附件 id。
 */
async function remoteAttachmentCoverage(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  sessionKey: Buffer,
  remote: RemoteManifest,
): Promise<Set<string>> {
  const covered = new Set<string>()
  for (const frame of remote.frames) {
    if (frame.attachmentIndexSha256 === undefined) continue
    try {
      const sealed = await downloadBlob(fetchImpl, base, token, frame.attachmentIndexSha256)
      const index = openAttachmentIndex({
        sessionKey,
        bytes: sealed,
        sessionId,
        frameIndex: frame.index,
        seqFrom: frame.seqFrom,
        seqTo: frame.seqTo,
      })
      for (const attachmentId of Object.keys(index.entries)) covered.add(attachmentId)
      for (const item of index.tooLarge ?? []) covered.add(item.attachmentId)
    } catch {
      // 坏索引不阻止本轮推送；下次再尝试。
    }
  }
  return covered
}

/**
 * 计算应从历史事件补传到下一次真实帧的附件。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端基地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param sessionKey - 会话密钥。
 * @param events - 本地完整事件。
 * @param remote - 远端 manifest；新会话不补历史。
 * @returns 尚未被远端索引覆盖的附件引用，以及远端已覆盖的去重附件数。
 */
async function attachmentBackfillRefs(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  sessionKey: Buffer,
  events: readonly SyncEvent[],
  remote: RemoteManifest | undefined,
): Promise<{ readonly refs: readonly AttachmentRef[]; readonly coveredCount: number }> {
  if (remote === undefined) return { refs: [], coveredCount: 0 }
  const refs = collectAttachmentRefs(events)
  if (refs.length === 0) return { refs: [], coveredCount: 0 }
  const covered = await remoteAttachmentCoverage(fetchImpl, base, token, sessionId, sessionKey, remote)
  return { refs: refs.filter((ref) => !covered.has(ref.attachmentId)), coveredCount: covered.size }
}

/**
 * 收集一个批次事件引用的附件，加密上传并封出该批次的索引。
 *
 * 顺序要求：附件密文与索引都先上传，append 才可能通过；超过单 blob 上限的
 * 附件不上传，只在索引的 `tooLarge` 里留记号，供另一端提示“文件过大”。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param sessionKey - 会话密钥。
 * @param bridge - 本地附件桥。
 * @param refs - 本批次引用的附件。
 * @param run - 本轮已处理附件的缓存。
 * @param frameIndex - 批次下标。
 * @param seqFrom - 批次首个事件 seq。
 * @param seqTo - 批次末个事件 seq。
 * @param logger - 可选日志。
 * @returns 帧上的附件字段；本批没有可同步附件时返回 undefined。
 */
async function pushBatchAttachments(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  sessionKey: Buffer,
  bridge: AttachmentBridge,
  refs: readonly AttachmentRef[],
  run: Map<string, AttachmentRunEntry>,
  frameIndex: number,
  seqFrom: number,
  seqTo: number,
  logger?: SyncLogger,
): Promise<FrameAttachmentFields | undefined> {
  if (refs.length === 0) return undefined
  const uploads: BlobUploadEntry[] = []
  const entries: Record<string, { readonly blobSha256: string; readonly bytes: number }> = {}
  const tooLarge: Array<{ readonly attachmentId: string; readonly bytes: number; readonly tooLarge: true }> = []
  for (const ref of refs) {
    let state = run.get(ref.attachmentId)
    if (state === undefined) {
      const data = await bridge.read(ref)
      if (data === undefined) {
        state = { state: 'missing' }
        logger?.warn(`附件 ${ref.attachmentId} 在本地缺失，跳过上传`)
      } else if (data.length + ATTACHMENT_OVERHEAD_BYTES > MAX_BLOB_BYTES) {
        state = { state: 'tooLarge', bytes: data.length }
      } else {
        const sealed = sealAttachment({ sessionKey, sessionId, attachmentId: ref.attachmentId, data })
        state = { state: 'uploaded', blobSha256: sha256(sealed), bytes: sealed.length }
        uploads.push({ kind: 'attachment', bytes: sealed })
      }
      run.set(ref.attachmentId, state)
    }
    if (state.state === 'uploaded') {
      entries[ref.attachmentId] = { blobSha256: state.blobSha256, bytes: state.bytes }
    } else if (state.state === 'tooLarge') {
      tooLarge.push({ attachmentId: ref.attachmentId, bytes: state.bytes, tooLarge: true })
    }
  }
  if (Object.keys(entries).length === 0 && tooLarge.length === 0) return undefined
  if (uploads.length > 0) await uploadEntries(fetchImpl, base, token, uploads)
  const index: AttachmentIndex = {
    v: 1,
    sessionId,
    frameIndex,
    seqFrom,
    seqTo,
    entries,
    ...tooLarge.length === 0 ? {} : { tooLarge },
  }
  const sealedIndex = sealAttachmentIndex({ sessionKey, index })
  await uploadEntries(fetchImpl, base, token, [{ kind: 'attachment-index', bytes: sealedIndex }])
  const blobs = [...new Set(Object.values(entries).map((entry) => entry.blobSha256))]
  return {
    attachmentIndexSha256: sha256(sealedIndex),
    ...blobs.length === 0 ? {} : { attachmentBlobs: blobs },
  }
}

/** 一个会话的附件对账统计；只读，不下载附件正文。 */
export interface AttachmentStatusReport {
  readonly sessionId: string
  /** 服务端是否声明 attachment-index 能力。 */
  readonly attachmentIndexSupported: boolean
  /** 本机事件引用的唯一附件数。 */
  readonly localReferenced: number
  /** 本机实际存在的唯一附件数。 */
  readonly localPresent: number
  /** 本机缺失、但服务器可能补回的附件数。 */
  readonly localMissing: number
  /** 服务器索引登记的唯一附件数。 */
  readonly serverIndexed: number
  /** 服务器索引标记为 tooLarge 的附件数。 */
  readonly serverTooLarge: number
  /** 本机存在、服务器尚未登记，下一次真实推送可补传的数量。 */
  readonly pendingBackfill: number
}

/** 只读本机附件预检结果；不访问远端 manifest。 */
export interface LocalAttachmentStatus {
  readonly sessionId: string
  readonly localReferenced: number
  readonly localPresent: number
  readonly localMissing: number
}

/**
 * 只检查本机会话日志引用的附件是否存在。
 *
 * 用于切换会话时的轻量预检；不读取远端索引，也不下载附件。
 * @param deps - 附件桥与本地持久化。
 * @param sessionId - 会话 id。
 * @returns 本机引用/存在/缺失数量。
 */
export async function localAttachmentStatus(
  deps: {
    readonly attachments?: AttachmentBridge
    readonly persistence: {
      open(id: string, access: 'read'): Promise<{
        read(): Promise<{ readonly events: readonly SyncEvent[] }>
        close(): Promise<void>
      }>
    }
  },
  sessionId: string,
): Promise<LocalAttachmentStatus> {
  const bridge = deps.attachments
  if (bridge === undefined) throw new AttachmentSyncError('宿主没有附件服务，无法查询附件状态')
  const handle = await deps.persistence.open(sessionId, 'read')
  let events: readonly SyncEvent[]
  try {
    events = (await handle.read()).events
  } finally {
    await handle.close()
  }
  const refs = collectAttachmentRefs(events)
  let localPresent = 0
  for (const ref of refs) {
    if (await bridge.exists(ref)) localPresent += 1
  }
  return {
    sessionId,
    localReferenced: refs.length,
    localPresent,
    localMissing: refs.length - localPresent,
  }
}

/** 远端索引的合并结果。 */
interface RemoteAttachmentCatalog {
  readonly entries: ReadonlyMap<string, AttachmentEntry>
  readonly tooLarge: ReadonlySet<string>
}

/**
 * 读取并合并一个会话的全部远端附件索引。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端基地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param sessionKey - 会话密钥。
 * @param remote - 远端 manifest。
 * @returns attachmentId → 密文条目，以及 tooLarge 集合。
 */
async function readRemoteAttachmentCatalog(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  sessionKey: Buffer,
  remote: RemoteManifest,
): Promise<RemoteAttachmentCatalog> {
  const entries = new Map<string, AttachmentEntry>()
  const tooLarge = new Set<string>()
  for (const frame of remote.frames) {
    if (frame.attachmentIndexSha256 === undefined) continue
    try {
      const sealed = await downloadBlob(fetchImpl, base, token, frame.attachmentIndexSha256)
      const index = openAttachmentIndex({
        sessionKey,
        bytes: sealed,
        sessionId,
        frameIndex: frame.index,
        seqFrom: frame.seqFrom,
        seqTo: frame.seqTo,
      })
      for (const [attachmentId, entry] of Object.entries(index.entries)) entries.set(attachmentId, entry)
      for (const item of index.tooLarge ?? []) tooLarge.add(item.attachmentId)
    } catch {
      // 坏索引跳过；下次修复重试。
    }
  }
  return { entries, tooLarge }
}

/**
 * 统计一个会话的附件本机/服务器差异；不下载附件正文。
 * @param deps - 附件依赖。
 * @param sessionId - 会话 id。
 * @returns 对账统计。
 */
export async function sessionAttachmentStatus(
  deps: AttachmentRepairDeps,
  sessionId: string,
): Promise<AttachmentStatusReport> {
  const bridge = deps.attachments
  if (bridge === undefined) throw new AttachmentSyncError('宿主没有附件服务，无法查询附件状态')
  const handle = await deps.persistence.open(sessionId, 'read')
  let events: readonly SyncEvent[]
  try {
    events = (await handle.read()).events
  } finally {
    await handle.close()
  }
  const refs = collectAttachmentRefs(events)
  let localPresent = 0
  const present = new Set<string>()
  for (const ref of refs) {
    if (await bridge.exists(ref)) {
      localPresent += 1
      present.add(ref.attachmentId)
    }
  }

  const base = normalizeBase(deps.config.serverUrl)
  if (base === '') throw new Error('serverUrl 非法')
  const master = await deriveMasterKeyCached(deps.config.passphrase, resolveSalt(deps.config, base))
  const sessionKey = sessionKeyOf(master, sessionId)
  const fetchImpl = withRequestTimeout(deps.fetch ?? fetch, deps.config.requestTimeoutMs)
  const attachmentIndexSupported = await healthCapabilities(fetchImpl, base, deps.config.token)
    .then((capabilities) => capabilities.includes('attachment-index'))
    .catch(() => false)
  const remote = await readManifest(fetchImpl, base, deps.config.token, sessionId)
  if (remote === undefined) throw new Error(`远端没有会话 ${sessionId}`)
  const catalog = await readRemoteAttachmentCatalog(fetchImpl, base, deps.config.token, sessionId, sessionKey, remote)
  const covered = new Set([...catalog.entries.keys(), ...catalog.tooLarge])
  const localMissing = refs.length - localPresent
  let pendingBackfill = 0
  for (const ref of refs) {
    if (present.has(ref.attachmentId) && !covered.has(ref.attachmentId)) pendingBackfill += 1
  }
  return {
    sessionId,
    attachmentIndexSupported,
    localReferenced: refs.length,
    localPresent,
    localMissing,
    serverIndexed: catalog.entries.size,
    serverTooLarge: catalog.tooLarge.size,
    pendingBackfill,
  }
}

/**
 * 指定会话的附件自检/修复结果。
 */
export interface AttachmentRepairFailure {
  readonly attachmentId: string
  /** 机器可读原因：`no-index` / `too-large` / `decrypt-failed` / `write-failed` 等。 */
  readonly reason: string
}

/** 附件修复报告。 */
export interface AttachmentRepairReport {
  readonly sessionId: string
  /** 本地事件里引用到的附件数。 */
  readonly scanned: number
  /** 本地缺失的附件数。 */
  readonly missing: number
  /** 本次补齐成功的附件数。 */
  readonly downloaded: number
  readonly failed: readonly AttachmentRepairFailure[]
}

/** 附件修复依赖。 */
export interface AttachmentRepairDeps {
  readonly config: EngineConfig
  readonly fetch?: typeof fetch
  readonly attachments?: AttachmentBridge
  readonly persistence: {
    open(id: string, access: 'read'): Promise<{
      read(): Promise<{ readonly events: readonly SyncEvent[] }>
      close(): Promise<void>
    }>
  }
}

/**
 * 扫描一个本地会话的附件引用，把缺失的从服务端补齐。
 *
 * 与拉取共用同一套索引/解密/校验逻辑；修复只补附件，不 apply 事件，因此
 * 可以随时重跑（幂等）。单个附件失败只记进报告，不中断其它附件。
 * @param deps - 修复依赖。
 * @param sessionId - 本地会话 id。
 * @returns 修复报告。
 * @throws 会话本地缺失或远端不存在时抛出。
 */
export async function repairSessionAttachments(
  deps: AttachmentRepairDeps,
  sessionId: string,
): Promise<AttachmentRepairReport> {
  const bridge = deps.attachments
  if (bridge === undefined) throw new AttachmentSyncError('宿主没有附件服务，无法修复附件')
  const handle = await deps.persistence.open(sessionId, 'read')
  let events: readonly SyncEvent[]
  try {
    events = (await handle.read()).events
  } finally {
    await handle.close()
  }
  const refs = collectAttachmentRefs(events)
  const missing: AttachmentRef[] = []
  for (const ref of refs) {
    if (!(await bridge.exists(ref))) missing.push(ref)
  }
  const empty = { sessionId, scanned: refs.length, missing: missing.length, downloaded: 0, failed: [] }
  if (missing.length === 0) return empty

  const base = normalizeBase(deps.config.serverUrl)
  if (base === '') throw new Error('serverUrl 非法')
  const master = await deriveMasterKeyCached(deps.config.passphrase, resolveSalt(deps.config, base))
  const sessionKey = sessionKeyOf(master, sessionId)
  const fetchImpl = withRequestTimeout(deps.fetch ?? fetch, deps.config.requestTimeoutMs)
  const remote = await readManifest(fetchImpl, base, deps.config.token, sessionId)
  if (remote === undefined) throw new Error(`远端没有会话 ${sessionId}`)

  const entriesById = new Map<string, AttachmentEntry>()
  const tooLargeIds = new Set<string>()
  const indexFrames = remote.frames.filter((frame) => frame.attachmentIndexSha256 !== undefined)
  for (const frame of indexFrames) {
    const sealed = await downloadBlob(fetchImpl, base, deps.config.token, frame.attachmentIndexSha256!)
    const index = openAttachmentIndex({
      sessionKey,
      bytes: sealed,
      sessionId,
      frameIndex: frame.index,
      seqFrom: frame.seqFrom,
      seqTo: frame.seqTo,
    })
    for (const [attachmentId, entry] of Object.entries(index.entries)) entriesById.set(attachmentId, entry)
    for (const item of index.tooLarge ?? []) tooLargeIds.add(item.attachmentId)
  }

  const failed: AttachmentRepairFailure[] = []
  let downloaded = 0
  for (const ref of missing) {
    const attachmentId = ref.attachmentId
    if (tooLargeIds.has(attachmentId)) {
      failed.push({ attachmentId, reason: 'too-large' })
      continue
    }
    const entry = entriesById.get(attachmentId)
    if (entry === undefined) {
      failed.push({ attachmentId, reason: 'no-index' })
      continue
    }
    try {
      const sealed = await downloadBlob(fetchImpl, base, deps.config.token, entry.blobSha256)
      const plain = openAttachment({ sessionKey, sessionId, attachmentId, bytes: sealed })
      if (`sha256:${sha256(Buffer.from(plain))}` !== attachmentId) {
        failed.push({ attachmentId, reason: 'digest-mismatch' })
        continue
      }
      await bridge.write(ref, plain)
      downloaded += 1
    } catch (error: unknown) {
      failed.push({ attachmentId, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { sessionId, scanned: refs.length, missing: missing.length, downloaded, failed }
}

/**
 * 拉取前把本批事件引用的附件补齐到本地。
 * @param deps - 拉取依赖（含附件桥）。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param sessionKey - 会话密钥。
 * @param frames - 本次实际解开的批次。
 * @param events - 本次要 apply 的事件。
 */
async function fetchFrameAttachments(
  deps: PullDeps<unknown>,
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  sessionKey: Buffer,
  frames: readonly SealedFrameRef[],
  events: readonly SyncEvent[],
): Promise<void> {
  const bridge = deps.attachments
  if (bridge === undefined) return
  const withIndex = frames.filter((frame) => frame.attachmentIndexSha256 !== undefined)
  if (withIndex.length === 0) return
  const capabilities = await healthCapabilities(fetchImpl, base, token)
  if (!capabilities.includes('attachment-index')) {
    throw new AttachmentSyncError('服务端不支持附件索引（需要服务端 0.1.5+）')
  }

  const indexes: AttachmentIndex[] = []
  for (const group of groupBlobDownloads(withIndex, () => 0, 8)) {
    const blobs = await downloadBlobs(fetchImpl, base, token, group.map((frame) => frame.attachmentIndexSha256!))
    for (const frame of group) {
      const sealed = blobs.get(frame.attachmentIndexSha256!)
      if (sealed === undefined) throw new AttachmentSyncError(`批次 ${frame.index} 的附件索引缺失`)
      indexes.push(openAttachmentIndex({
        sessionKey,
        bytes: sealed,
        sessionId,
        frameIndex: frame.index,
        seqFrom: frame.seqFrom,
        seqTo: frame.seqTo,
      }))
    }
  }

  const byId = new Map(collectAttachmentRefs(events).map((ref) => [ref.attachmentId, ref]))
  const missing = new Map<string, AttachmentEntry & { readonly ref: AttachmentRef }>()
  const blocked: string[] = []
  for (const index of indexes) {
    for (const item of index.tooLarge ?? []) {
      blocked.push(`${item.attachmentId}（${item.bytes} 字节，超过单附件上限）`)
    }
    for (const [attachmentId, entry] of Object.entries(index.entries)) {
      const ref = byId.get(attachmentId)
      if (ref === undefined) continue
      if (missing.has(attachmentId)) continue
      if (await bridge.exists(ref)) continue
      missing.set(attachmentId, { ...entry, ref })
    }
  }
  if (blocked.length > 0) throw new AttachmentSyncError(`附件未同步完成：${blocked.length} 个附件过大`)
  if (missing.size === 0) return

  const ops = [...missing.values()]
  const small = ops.filter((op) => op.bytes + BLOB_BATCH_ENTRY_HEADER_BYTES <= MAX_BATCH_BODY_BYTES)
  const large = ops.filter((op) => op.bytes + BLOB_BATCH_ENTRY_HEADER_BYTES > MAX_BATCH_BODY_BYTES)
  const ciphertexts = new Map<string, Buffer>()
  for (const group of groupBlobDownloads(small, (op) => op.bytes + ATTACHMENT_OVERHEAD_BYTES)) {
    const blobs = await downloadBlobs(fetchImpl, base, token, group.map((op) => op.blobSha256))
    for (const [sha, data] of blobs) ciphertexts.set(sha, data)
  }
  for (const op of large) ciphertexts.set(op.blobSha256, await downloadBlob(fetchImpl, base, token, op.blobSha256))

  for (const op of ops) {
    const sealed = ciphertexts.get(op.blobSha256)
    if (sealed === undefined) throw new AttachmentSyncError(`附件 ${op.ref.attachmentId} 的密文缺失`)
    let plain: Uint8Array
    try {
      plain = openAttachment({ sessionKey, sessionId, attachmentId: op.ref.attachmentId, bytes: sealed })
    } catch (error: unknown) {
      throw new AttachmentSyncError(`附件 ${op.ref.attachmentId} 解密失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (`sha256:${sha256(Buffer.from(plain))}` !== op.ref.attachmentId) {
      throw new AttachmentSyncError(`附件 ${op.ref.attachmentId} 内容哈希不符`)
    }
    try {
      await bridge.write(op.ref, plain)
    } catch (error: unknown) {
      throw new AttachmentSyncError(`附件 ${op.ref.attachmentId} 写入本地失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * 追加批次。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param input - 追加参数。
 */
async function appendFrames(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  clientId: string,
  input: {
    readonly baseIndex: number
    readonly baseChainHash: string | null
    readonly createdAt: number
    readonly formatVersion: number
    readonly frames: readonly SealedFrameRef[]
    readonly workspaceKey?: string
    readonly tailOpen?: boolean
    readonly safeThroughSeq?: number
    readonly parentSession?: string
    readonly origin?: string
    readonly delegationDepth?: number
  },
): Promise<void> {
  const { status, body } = await requestJson(
    fetchImpl,
    base,
    `/v2/sessions/${encodeURIComponent(sessionId)}/append`,
    token,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-id': clientId,
        // A group is identified by the first batch it appends; a retry of the
        // same group reuses the key, while a later group gets a new one.
        'idempotency-key': `${clientId}:${sessionId}:${input.baseIndex + 1}`,
      },
      body: JSON.stringify({ ...input, batches: input.frames }),
    },
  )
  if (status !== 200) {
    const error = errorOf(body)
    throw new SyncHttpError(error.message, status, error.code)
  }
}

function batchOptions(config: EngineConfig): { maxEvents?: number; maxBytes?: number } {
  return {
    ...config.batchEvents === undefined ? {} : { maxEvents: config.batchEvents },
    ...config.batchBytes === undefined ? {} : { maxBytes: config.batchBytes },
  }
}

/**
 * 一段事件的安全边界：尾巴闭合时是最后一个事件；开放时是最后一个
 * `turn/end`（没有则 -1）。
 * @param events - 完整本地事件。
 * @param tailOpen - 尾巴是否开放。
 * @returns 安全边界 seq。
 */
export function safeThroughSeqOf(events: readonly SyncEvent[], tailOpen: boolean): number {
  if (events.length === 0) return -1
  if (!tailOpen) return events[events.length - 1]!.seq
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if ((event as { readonly type?: unknown }).type === 'turn/end') return event.seq
  }
  return -1
}

/**
 * 尾部是否适合补一条 `session/end-seed`。
 *
 * 与 DSH 恢复会话时的规则一致（尾不是 marker 才补）。turn 未闭合时不能补；
 * 未闭合的 `compaction/start` 也不能补——DSH 会把"未闭合 compaction 之后的
 * end-seed"当成上一生命周期的残留而放行 compaction 锁（compaction-basic 的
 * assertCompactionInactive），补进去会让锁被误判为空闲。
 * @param events - 完整事件列表。
 * @param tailOpen - 是否还有未闭合的 turn。
 * @returns 是否可补。
 */
export function canAppendTailMarker(events: readonly SyncEvent[], tailOpen: boolean): boolean {
  if (events.length === 0 || tailOpen) return false
  const tail = events[events.length - 1]!
  if ((tail as { readonly type?: unknown }).type === 'session/end-seed') return false
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = (events[index] as { readonly type?: unknown }).type
    if (type === 'compaction/end') return true
    if (type === 'compaction/start') return false
  }
  return true
}

/**
 * 推送前保证本地尾是一条 `session/end-seed`，并返回补后的事件列表。
 *
 * live 会话走 `Session.append` + `flush`（不抢 DSH 的写句柄）；冷会话走
 * `open(id, 'write')`。补 marker 只是优化：任何失败都退回原事件，不让推送失败。
 * @param deps - 引擎依赖。
 * @param sessionId - 会话 id。
 * @param events - 当前完整事件。
 * @returns 可能是追加了 marker 的事件列表。
 */
async function appendTailMarker<Session>(
  deps: SyncDeps<Session>,
  sessionId: string,
  events: readonly SyncEvent[],
): Promise<readonly SyncEvent[]> {
  if (!canAppendTailMarker(events, deps.isTailOpen?.(events) ?? false)) return events
  try {
    const live = deps.sessions.get(sessionId) as unknown as
      { append?: (type: string, data: unknown) => SyncEvent } | undefined
    if (live !== undefined && typeof live.append === 'function') {
      live.append('session/end-seed', {})
      await deps.sessions.flush(live as never)
    } else {
      if (deps.openWrite === undefined) return events
      const marker = {
        type: 'session/end-seed',
        seq: events[events.length - 1]!.seq + 1,
        time: Date.now(),
        data: {},
      } as SyncEvent
      const handle = await deps.openWrite(sessionId)
      try {
        await handle.append([marker])
        await handle.flush()
      } finally {
        await handle.close()
      }
    }
    // 重新读一遍：追加可能作用在同一份快照上，别让调用方拿到重复尾巴。
    const rereadHandle = await deps.persistence.open(sessionId, 'read')
    try {
      const reread = await rereadHandle.read()
      return reread.events
    } finally {
      await rereadHandle.close()
    }
  } catch (error: unknown) {
    deps.logger?.warn(`dsh-session-cloudsync: ${sessionId} 补 end-seed 失败：${error instanceof Error ? error.message : String(error)}`)
    return events
  }
}

/**
 * 取会话最后一条 `working-directory/change` 的 cwd。
 * @param events - 完整事件。
 * @returns 最后 cwd；没有 change 事件时为 undefined。
 */
export function lastWorkingDirectoryOf(events: readonly SyncEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as { readonly type?: unknown; readonly data?: unknown }
    if (event.type !== 'working-directory/change') continue
    if (event.data === null || typeof event.data !== 'object') continue
    const cwd = (event.data as { readonly cwd?: unknown }).cwd
    if (typeof cwd === 'string') return cwd
  }
  return undefined
}

/**
 * cwd 是否位于工作区根之下（根自身也算）。
 * @param root - 本地工作区根。
 * @param cwd - 待检查路径。
 * @returns 是否在根内。
 */
export function cwdInsideWorkspace(root: string, cwd: string): boolean {
  if (root === '' || cwd === '') return false
  if (!isAbsolute(root) || !isAbsolute(cwd)) return false
  const rel = relative(resolve(root), resolve(cwd))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * 最后 cwd 是否在工作区外；没有 cwd 事件时视为 portable。
 * @param events - 完整事件。
 * @param root - 本地工作区根。
 * @returns 是否 nonPortable。
 */
export function cwdNonPortableOf(events: readonly SyncEvent[], root: string): boolean {
  const cwd = lastWorkingDirectoryOf(events)
  return cwd !== undefined && !cwdInsideWorkspace(root, cwd)
}

/**
 * 发一次实时阶段；回调异常不能打断同步。
 * @param deps - 带可选 onProgress 的依赖。
 * @param progress - 当前阶段。
 */
function notifyProgress(
  deps: { readonly onProgress?: (progress: SyncProgress) => void },
  progress: SyncProgress,
): void {
  try {
    deps.onProgress?.(progress)
  } catch {
    // UI 进度不是同步正确性的一部分。
  }
}

/**
 * 让出一个事件循环 turn，使状态/SSE 能在规划、封帧、上传之间发送。
 * @returns 下一 tick 后 resolve。
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

function notifyPerf(
  deps: { readonly onPerf?: (sample: SyncPerfSample) => void },
  sample: SyncPerfSample,
): void {
  try {
    deps.onPerf?.(sample)
  } catch {
    // 性能采集不能影响同步。
  }
}

function notifyPerfStart(
  deps: { readonly onPerfStart?: (sample: SyncPerfStart) => void },
  sample: SyncPerfStart,
): void {
  try {
    deps.onPerfStart?.(sample)
  } catch {
    // 性能采集不能影响同步。
  }
}

/**
 * 按远端批次边界收集本地连续事件；缺 seq 视为分叉。
 * @param bySeq - 本地事件索引。
 * @param seqFrom - 起始 seq。
 * @param seqTo - 结束 seq。
 * @returns 连续事件。
 */
function localEventRange(
  bySeq: ReadonlyMap<number, SyncEvent>,
  seqFrom: number,
  seqTo: number,
): SyncEvent[] {
  const events: SyncEvent[] = []
  for (let seq = seqFrom; seq <= seqTo; seq += 1) {
    const event = bySeq.get(seq)
    if (event === undefined) throw new Error(`本地缺少事件 seq ${seq}（diverged）`)
    events.push(event)
  }
  return events
}

/**
 * 校验远端共享前缀与本地 raw 事件一致。
 *
 * 本地和远端都不做 cwd 投影，因此直接按远端批次边界对 raw 事件算哈希。
 * 本地末尾落在远端批次中间时，下载该批次并比较重叠事件，不能跳过校验。
 *
 * 唯一的例外是「空标记对撞」：`session/end-seed` 是 DSH 打开/复活会话时补写
 * 的就绪标记，只携带 `{}` 或 `{ inherited: true }`。两台设备在同一已同步前缀
 * 之上、离线期间各自打开过同一会话，会在同一个 seq 上各写一条，只有 `time`
 * 不同。该事件不承载会话内容，按等价处理后继续同步，不再把「两端都打开过」
 * 判成历史分叉；本机的 marker 位于远端 lastSeq 之内，因而也不会被推上去。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端基地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param sessionKey - 会话密钥。
 * @param remote - 远端 manifest。
 * @param localEvents - 本地完整事件。
 * @returns 本次按等价处理的 end-seed seq（升序，去重）。
 */
async function verifySharedPrefix(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  sessionKey: Buffer,
  remote: RemoteManifest,
  localEvents: readonly SyncEvent[],
): Promise<readonly number[]> {
  const localLast = localEvents.length === 0 ? -1 : localEvents[localEvents.length - 1]!.seq
  if (localLast < 0) return []

  const bySeq = new Map<number, SyncEvent>()
  let scanned = 0
  for (const event of localEvents) {
    if (bySeq.has(event.seq)) throw new Error(`本地事件 seq ${event.seq} 重复（diverged）`)
    bySeq.set(event.seq, event)
    scanned += 1
    if (scanned % 4096 === 0) await yieldToEventLoop()
  }

  const adopted: number[] = []
  // 第 0 个引用是会话头，不是事件批次。
  let lastYieldAt = performance.now()
  for (const frame of remote.frames.slice(1)) {
    if (frame.seqFrom > localLast) break
    const covered = frame.seqTo <= localLast
    if (covered) {
      const local = localEventRange(bySeq, frame.seqFrom, frame.seqTo)
      if (eventBatchHash(local) === frame.chainHash) {
        if (performance.now() - lastYieldAt >= 8) {
          await yieldToEventLoop()
          lastYieldAt = performance.now()
        }
        continue
      }
    }

    // 哈希不等或本地末尾落在批次中间：下载该批次，逐事件比对（重叠段）。
    const sealed = await downloadBlob(fetchImpl, base, token, frame.blobSha256)
    const remoteEvents = openEventBatch(sealed, frame, sessionId, sessionKey)
    const localEquivalent: SyncEvent[] = []
    for (const remoteEvent of remoteEvents) {
      if (remoteEvent.seq > localLast) break
      const local = bySeq.get(remoteEvent.seq)
      if (local === undefined) throw new Error(`本地缺少事件 seq ${remoteEvent.seq}（diverged）`)
      if (stableStringify(local) === stableStringify(remoteEvent)) {
        localEquivalent.push(local)
        continue
      }
      if (!markerEquivalent(local, remoteEvent)) {
        throw new Error(`共享前缀事件 seq ${remoteEvent.seq} 不一致（diverged）`)
      }
      adopted.push(remoteEvent.seq)
      localEquivalent.push(remoteEvent)
    }
    if (covered && eventBatchHash(localEquivalent) !== frame.chainHash) {
      throw new Error(`共享前缀批次 ${frame.index} 不一致（diverged）`)
    }
    await yieldToEventLoop()
    lastYieldAt = performance.now()
  }
  return adopted
}

/**
 * 记录一次「空标记对撞」的自动对齐。
 * @param deps - 引擎依赖（只需 logger）。
 * @param sessionId - 会话 id。
 * @param adopted - 被等价处理的 seq。
 */
function reportMarkerAdoption(
  deps: { readonly logger?: SyncLogger },
  sessionId: string,
  adopted: readonly number[],
): void {
  if (adopted.length === 0) return
  deps.logger?.info(
    `sync: 会话 ${sessionId} 与远端在 seq ${adopted.join(',')} 各写了一条 end-seed 标记（仅 time 不同），已按等价处理`,
  )
}

/**
 * 同步一个会话。
 * @param deps - 引擎依赖。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param sessionKey - 会话密钥。
 * @param snapshot - 本地会话快照。
 * @param workspaceKey - 该根会话的逻辑工作区 key；V2 必需。
 * @returns 会话同步结果。
 */
async function syncSession<Session>(
  deps: SyncDeps<Session>,
  fetchImpl: typeof fetch,
  base: string,
  sessionKey: Buffer,
  snapshot: SnapshotLike,
  isRoot: boolean,
): Promise<SessionSyncReport> {
  const header = snapshot.header
  const sessionId = String(header.id)

  const live = deps.sessions.get(sessionId)
  if (live !== undefined) await deps.sessions.flush(live)

  const readStarted = performance.now()
  notifyPerfStart(deps, { direction: 'push', sessionId, stage: 'read' })
  const handle = await deps.persistence.open(sessionId, 'read')
  let events: readonly SyncEvent[]
  try {
    const read = await handle.read()
    events = read.events
    if (!Array.isArray(events)) throw new Error('持久化返回的事件不是数组')
  } finally {
    await handle.close()
    notifyPerf(deps, {
      direction: 'push',
      sessionId,
      stage: 'read',
      ms: performance.now() - readStarted,
    })
  }

  const meta = headerMetaOf(handle.header, handle.inheritedEventCount)
  const cwd = handle.header.cwd ?? ''
  let localLast = events.length === 0 ? -1 : events[events.length - 1]!.seq
  const tailOpen = deps.isTailOpen?.(events) ?? false
  const cwdNonPortable = cwdNonPortableOf(events, cwd)
  let safeThroughSeq = safeThroughSeqOf(events, tailOpen)
  const receipt = deps.receipt
  const localAttachmentCount = new Set(
    collectAttachmentRefs(events).map((ref) => ref.attachmentId),
  ).size
  const baseReceiptUsable = receipt?.receiptVersion === 2
    && receipt.verifiedThroughSeq !== undefined
    && receipt.verifiedThroughBatchIndex !== undefined
    && receipt.remoteBatchCount !== undefined
    && localLast >= receipt.verifiedThroughSeq
  const cachedAttachmentCount = baseReceiptUsable ? receipt?.remoteAttachmentCount : undefined
  const attachmentCountHit = cachedAttachmentCount !== undefined && localAttachmentCount <= cachedAttachmentCount
  // 有本地附件但没有可信数量缓存时，必须回到完整 manifest 做原始覆盖检查；
  // 数量命中时则直接复用 receipt，不再扫描历史附件索引。
  const needsAttachmentCoverageCheck = deps.attachments !== undefined
    && localAttachmentCount > 0
    && !attachmentCountHit
  const usableReceipt = baseReceiptUsable && !needsAttachmentCoverageCheck ? receipt : undefined
  const remote = await readRemoteManifestForReceipt(
    fetchImpl, base, deps.config.token, sessionId, usableReceipt,
  )
  const remoteCompression = remote === undefined
    ? undefined
    : (remote.compression ?? compressionOfFrames(remote.frames))

  // 已经有远端 manifest 的会话沿用远端 key：映射到本地路径后，旧会话不会
  // 因为路径的推送身份变化而被判成 diverged；新会话才使用本地解析的 key。
  const workspaceKey = isRoot
    ? (remote?.workspaceKey ?? deps.workspaceKeyOf(sessionId, cwd))
    : undefined
  if (isRoot && workspaceKey === undefined) {
    return { sessionId, status: 'skipped', error: 'workspaceKey 未解析（unmapped）', tailOpen, ...cwdNonPortable ? { cwdNonPortable } : {} }
  }

  if (remote !== undefined && remote.deletedAt !== undefined) {
    return { sessionId, status: 'skipped', error: '远端已有墓碑', tailOpen, ...cwdNonPortable ? { cwdNonPortable } : {} }
  }
  if (remote !== undefined) {
    if (remote.createdAt !== meta.createdAt) throw new Error('远端会话的 createdAt 与本地不一致')
    if (remote.formatVersion !== meta.formatVersion) throw new Error('远端会话的格式代际与本地不一致')
    if (remote.workspaceKey !== workspaceKey) throw new Error('远端会话的 workspaceKey 与本地不一致（diverged）')
    const head = remote.frames[0]
    if (head === undefined || head.chainHash !== headerChainHash(meta)) throw new Error('远端会话头与本地不一致（diverged）')
    notifyProgress(deps, {
      sessionId,
      direction: 'push',
      phase: 'progress',
      stage: 'verifying',
      progress: 0,
    })
    const verifyStarted = performance.now()
    notifyPerfStart(deps, { direction: 'push', sessionId, stage: 'verify' })
    reportMarkerAdoption(
      deps,
      sessionId,
      await verifySharedPrefix(fetchImpl, base, deps.config.token, sessionId, sessionKey, remote, events),
    )
    notifyPerf(deps, {
      direction: 'push',
      sessionId,
      stage: 'verify',
      ms: performance.now() - verifyStarted,
    })
    if (localLast < remote.lastSeq) {
      return {
        sessionId,
        status: 'remote-ahead',
        ...remoteCompression === undefined ? {} : { compression: remoteCompression },
        totalEvents: 0,
        doneEvents: 0,
        pendingEvents: remote.lastSeq - localLast,
        tailOpen,
        ...cwdNonPortable ? { cwdNonPortable } : {},
      }
    }
    if (remote.safeThroughSeq !== undefined) safeThroughSeq = Math.max(safeThroughSeq, remote.safeThroughSeq)
  }

  const startAfterSeq = remote?.lastSeq ?? -1
  let totalEvents = Math.max(0, events.length - (startAfterSeq + 1))
  if (remote !== undefined && totalEvents === 0) {
    const remoteBatchCount = remote.batchCount ?? remote.frames.length
    const headChainHash = remote.headChainHash ?? remote.frames.at(-1)?.chainHash
    return {
      sessionId, status: 'up-to-date', totalEvents: 0, doneEvents: 0, tailOpen,
      lastSeq: localLast,
      ...headChainHash === undefined ? {} : { headChainHash },
      ...remoteCompression === undefined ? {} : { compression: remoteCompression },
      ...cwdNonPortable ? { cwdNonPortable } : {},
      ...cachedAttachmentCount === undefined ? {} : { remoteAttachmentCount: cachedAttachmentCount },
      ...remoteBatchCount > 0 && remote.frames[0] !== undefined
        ? {
            receiptCheckpoint: {
              verifiedThroughSeq: localLast,
              verifiedThroughBatchIndex: remoteBatchCount - 1,
              remoteBatchCount,
            },
          }
        : {},
    }
  }

  // 已确认本轮真的要推送（持租约、远端不领先）：补一条 end-seed 再读。
  // 这样远端尾也是 marker，另一台设备打开时不会再补自己的，双 marker 从源头消失。
  const markedEvents = await appendTailMarker(deps, sessionId, events)
  // 有的后端 read 返回的是同一份数组（追加后引用不变），所以别用引用比较判断
  // 是否追加过；无条件按当前事件重算一遍。
  events = markedEvents
  localLast = events[events.length - 1]!.seq
  safeThroughSeq = Math.max(safeThroughSeq, safeThroughSeqOf(events, tailOpen))
  totalEvents = Math.max(0, events.length - (startAfterSeq + 1))

  notifyProgress(deps, {
    sessionId,
    direction: 'push',
    phase: 'progress',
    stage: 'planning',
    progress: 0,
    totalEvents,
    doneEvents: 0,
  })
  await yieldToEventLoop()

  const priorBatchCount = remote?.batchCount ?? remote?.frames.length ?? 0
  const priorHeadChainHash = remote?.headChainHash ?? remote?.frames.at(-1)?.chainHash
  let index = remote === undefined ? 1 : priorBatchCount
  const baseIndex = remote === undefined ? -1 : priorBatchCount - 1
  const baseChainHash = remote === undefined
    ? null
    : priorHeadChainHash ?? null
  const frames: SealedFrameRef[] = []
  let pushedBatches = 0
  let doneEvents = 0
  let doneBatches = 0
  let totalBytes = 0
  let doneBytes = 0

  const notifyUpload = (): void => {
    notifyProgress(deps, {
      sessionId,
      direction: 'push',
      phase: 'progress',
      stage: 'uploading',
      progress: totalEvents === 0 ? 1 : doneEvents / totalEvents,
      totalEvents,
      doneEvents,
      doneBatches,
      bytes: totalBytes,
      doneBytes,
    })
  }

  const pendingUploads: Array<{ readonly sealed: SealedFrame; readonly events: number }> = []
  const encodedBytesOf = (entries: readonly { readonly sealed: SealedFrame }[]): number =>
    entries.reduce((total, entry) => total + BLOB_BATCH_ENTRY_HEADER_BYTES + entry.sealed.bytes.length,
      BLOB_BATCH_HEADER_BYTES)

  const flushUploads = async (): Promise<void> => {
    if (pendingUploads.length === 0) return
    const group = pendingUploads.splice(0)
    const uploadStarted = performance.now()
    notifyPerfStart(deps, { direction: 'push', sessionId, stage: 'upload' })
    await uploadBlobs(fetchImpl, base, deps.config.token, group.map((entry) => entry.sealed))
    let bytes = 0
    let events = 0
    for (const item of group) {
      frames.push(item.sealed.ref)
      bytes += item.sealed.ref.bytes
      totalBytes += item.sealed.ref.bytes
      doneBytes += item.sealed.ref.bytes
      events += item.events
      if (item.events > 0) doneBatches += 1
    }
    doneEvents += events
    notifyPerf(deps, {
      direction: 'push',
      sessionId,
      stage: 'upload',
      ms: performance.now() - uploadStarted,
      bytes,
    })
    notifyUpload()
  }

  const upload = async (entry: SealedFrame, eventsInBatch: number): Promise<void> => {
    const entryBytes = BLOB_BATCH_ENTRY_HEADER_BYTES + entry.bytes.length
    if (pendingUploads.length > 0
      && (pendingUploads.length >= MAX_BATCH_BLOBS
        || encodedBytesOf(pendingUploads) + entryBytes > MAX_BATCH_BODY_BYTES)) {
      await flushUploads()
    }
    pendingUploads.push({ sealed: entry, events: eventsInBatch })
    if (pendingUploads.length >= MAX_BATCH_BLOBS
      || encodedBytesOf(pendingUploads) >= MAX_BATCH_BODY_BYTES) {
      await flushUploads()
    }
  }

  notifyProgress(deps, {
    sessionId,
    direction: 'push',
    phase: 'progress',
    stage: 'sealing',
    progress: 0,
    totalEvents,
    doneEvents: 0,
  })
  await yieldToEventLoop()

  if (remote === undefined) {
    const sealStarted = performance.now()
    notifyPerfStart(deps, { direction: 'push', sessionId, stage: 'seal' })
    const headerEntry = sealHeader(meta, sessionId, sessionKey, 'zstd')
    notifyPerf(deps, {
      direction: 'push',
      sessionId,
      stage: 'seal',
      ms: performance.now() - sealStarted,
      blocking: true,
    })
    await upload(headerEntry, 0)
  }

  // 附件通道按服务端能力门控：旧服务端不认识 attachment-index，整条链路跳过，
  // 事件同步保持原样。
  const attachmentBridge = deps.attachments
  const attachmentsEnabled = attachmentBridge !== undefined
    && (await healthCapabilities(fetchImpl, base, deps.config.token)).includes('attachment-index')
  const attachmentRun = new Map<string, AttachmentRunEntry>()
  const frameAttachments = new Map<number, FrameAttachmentFields>()
  let attachmentCoverageCount = attachmentCountHit ? cachedAttachmentCount : undefined
  // 历史缺失附件：只在下一次真实事件帧上补一次索引；不伪造空帧或改尾帧。
  // receipt 与服务器附件数量缓存都可用时直接跳过覆盖扫描；缓存缺失或本地
  // 附件数量已超过缓存值，就回退完整 manifest 的原始覆盖检查。
  let backfillRefs: AttachmentRef[] = []
  if (attachmentsEnabled && remote !== undefined && remote.framesComplete !== false
    && localAttachmentCount > 0 && !attachmentCountHit) {
    try {
      const scan = await attachmentBackfillRefs(
        fetchImpl, base, deps.config.token, sessionId, sessionKey, events, remote,
      )
      backfillRefs = [...scan.refs]
      // 只有确认当前所有本地附件都被覆盖时才记录数量；仍有缺失就让下一次
      // 再走原始检查，避免把不完整结果当成缓存。
      if (backfillRefs.length === 0) attachmentCoverageCount = scan.coveredCount
    } catch (error: unknown) {
      deps.logger?.warn(`附件索引补传检测失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let lastYieldAt = Date.now()
  for (const batch of iterateEventBatches(events, startAfterSeq, batchOptions(deps.config))) {
    const sealStarted = performance.now()
    notifyPerfStart(deps, { direction: 'push', sessionId, stage: 'seal' })
    const entry = sealEventBatchFromText(batch.text, sessionId, index, batch.seqFrom, batch.seqTo, sessionKey, 'zstd')
    notifyPerf(deps, {
      direction: 'push',
      sessionId,
      stage: 'seal',
      ms: performance.now() - sealStarted,
      bytes: entry.ref.bytes,
      blocking: true,
    })
    if (attachmentsEnabled && attachmentBridge !== undefined) {
      const batchRefs = collectAttachmentRefs(batch.events)
      const capacity = Math.max(0, 256 - batchRefs.length)
      const extra = backfillRefs.slice(0, capacity)
      const refs = [...batchRefs, ...extra]
      const fields = await pushBatchAttachments(
        fetchImpl, base, deps.config.token, sessionId, sessionKey, attachmentBridge, refs,
        attachmentRun, entry.ref.index, batch.seqFrom, batch.seqTo, deps.logger,
      )
      if (fields !== undefined) frameAttachments.set(entry.ref.index, fields)
      if (extra.length > 0) backfillRefs = backfillRefs.slice(extra.length)
    }
    await upload(entry, batch.events.length)
    index += 1
    pushedBatches += 1
    if (Date.now() - lastYieldAt >= 8) {
      await yieldToEventLoop()
      lastYieldAt = Date.now()
    }
  }
  await flushUploads()
  if (doneEvents !== totalEvents) {
    throw new Error(`推送规划只覆盖 ${doneEvents}/${totalEvents} 个事件`)
  }

  notifyProgress(deps, {
    sessionId,
    direction: 'push',
    phase: 'progress',
    stage: 'committing',
    progress: 1,
    totalEvents,
    doneEvents: totalEvents,
    totalBatches: pushedBatches,
    doneBatches: pushedBatches,
    bytes: totalBytes,
    doneBytes: totalBytes,
  })

  const appendStarted = performance.now()
  notifyPerfStart(deps, { direction: 'push', sessionId, stage: 'append' })
  await appendFrames(fetchImpl, base, deps.config.token, sessionId, clientIdOf(deps.config), {
    baseIndex,
    baseChainHash,
    createdAt: meta.createdAt,
    formatVersion: meta.formatVersion,
    frames: frames.map((ref) => {
      const attachment = frameAttachments.get(ref.index)
      return attachment === undefined ? ref : { ...ref, ...attachment }
    }),
    ...workspaceKey === undefined ? {} : { workspaceKey },
    ...meta.parentSession === undefined ? {} : { parentSession: meta.parentSession },
    ...meta.origin === undefined ? {} : { origin: meta.origin },
    ...meta.delegationDepth === undefined ? {} : { delegationDepth: meta.delegationDepth },
    tailOpen,
    safeThroughSeq,
  })
  notifyPerf(deps, {
    direction: 'push',
    sessionId,
    stage: 'append',
    ms: performance.now() - appendStarted,
  })

  return {
    sessionId,
    status: 'pushed',
    compression: remote?.compression ?? compressionOfFrames([...(remote?.frames ?? []), ...frames]),
    batches: pushedBatches,
    bytes: totalBytes,
    totalEvents,
    doneEvents: totalEvents,
    lastSeq: localLast,
    ...frames.at(-1) === undefined ? {} : { headChainHash: frames.at(-1)!.chainHash },
    receiptCheckpoint: {
      verifiedThroughSeq: localLast,
      verifiedThroughBatchIndex: priorBatchCount + frames.length - 1,
      remoteBatchCount: priorBatchCount + frames.length,
    },
    ...attachmentCoverageCount === undefined ? {} : { remoteAttachmentCount: attachmentCoverageCount },
    tailOpen,
    ...cwdNonPortable ? { cwdNonPortable } : {},
  }
}

/** 解析根会话选择：undefined 只保留给底层调用（全选），插件配置总是传数组。 */
function sessionSelection(config: EngineConfig): {
  readonly all: boolean
  readonly selected?: ReadonlySet<string>
} {
  if (config.syncSessionIds === undefined) return { all: true }
  return { all: false, selected: new Set(config.syncSessionIds) }
}

/**
 * 执行一次推送；单个会话失败不影响其他会话。
 * @param deps - 引擎依赖。
 * @returns 汇总结果。
 */
export async function syncOnce<Session>(deps: SyncDeps<Session>): Promise<SyncReport> {
  const config = deps.config
  if (config.serverUrl.trim() === '' || config.token.trim() === '' || config.passphrase === '') {
    return { configured: false, reason: 'serverUrl / token / passphrase 未配置全', sessions: [] }
  }
  const base = normalizeBase(config.serverUrl)
  if (base === '') return { configured: false, reason: 'serverUrl 非法', sessions: [] }
  const salt = resolveSalt(config, base)
  const master = await deriveMasterKeyCached(config.passphrase, salt)
  const fetchImpl = withRequestTimeout(deps.fetch ?? fetch, deps.config.requestTimeoutMs)
  const snapshots = await deps.persistence.list()
  const selection = sessionSelection(config)
  const plan = planSessionClosure(snapshots, {
    includeSubagents: config.includeSubagents !== false,
    ...selection.selected === undefined ? {} : { selectedSessionIds: [...selection.selected] },
  })
  const sessions: SessionSyncReport[] = []

  for (const skipped of plan.skipped) {
    sessions.push({ sessionId: String(skipped.snapshot.header.id), status: 'skipped', error: skipped.reason })
  }

  for (const entry of plan.planned) {
    const sessionId = String(entry.snapshot.header.id)
    notifyProgress(deps, { sessionId, direction: 'push', phase: 'start', stage: 'reading', progress: 0 })
    await yieldToEventLoop()
    try {
      const sessionKey = sessionKeyOf(master, sessionId)
      const report = await syncSession(deps, fetchImpl, base, sessionKey, entry.snapshot, entry.depth === 0)
      sessions.push(report)
      notifyProgress(deps, {
        sessionId, direction: 'push',
        phase: report.status === 'error' ? 'error' : 'done',
        stage: report.status === 'error' ? 'failed' : 'done',
        progress: report.status === 'error' ? 0 : 1,
        ...report.totalEvents === undefined ? {} : { totalEvents: report.totalEvents },
        ...report.doneEvents === undefined ? {} : { doneEvents: report.doneEvents },
        ...report.batches === undefined ? {} : {
          batches: report.batches,
          totalBatches: report.batches,
          doneBatches: report.batches,
        },
        ...report.bytes === undefined ? {} : { bytes: report.bytes, doneBytes: report.bytes },
        ...report.error === undefined ? {} : { error: report.error },
      })
    } catch (error: unknown) {
      const classified = classifySyncError(error)
      deps.logger?.warn(`dsh-session-cloudsync: ${sessionId} 同步失败：${classified.message}`)
      sessions.push({
        sessionId,
        status: 'error',
        error: classified.message,
        kind: classified.kind,
        ...entry.snapshot.header.createdAt === undefined ? {} : { createdAt: entry.snapshot.header.createdAt },
        ...entry.snapshot.header.version === undefined ? {} : { formatVersion: entry.snapshot.header.version },
      })
      notifyProgress(deps, { sessionId, direction: 'push', phase: 'error', stage: 'failed', progress: 0, error: classified.message })
    }
  }

  return { configured: true, sessions }
}

/**
 * 执行一个单向 push 任务。
 *
 * 与 `syncOnce` 不同，这里只处理调用方明确选中的会话；不会重新枚举或夹带
 * pull。调用方负责在任务完成/失败后更新 receipt 和任务表。
 * @param deps - 引擎依赖。
 * @param snapshot - 本地会话快照。
 * @param isRoot - 是否为根会话。
 * @returns 推送报告。
 */
export async function pushSessionTask<Session>(
  deps: SyncDeps<Session>,
  snapshot: SnapshotLike,
  isRoot: boolean,
): Promise<SessionSyncReport> {
  const config = deps.config
  if (config.serverUrl.trim() === '' || config.token.trim() === '' || config.passphrase === '') {
    throw new Error('serverUrl / token / passphrase 未配置全')
  }
  const base = normalizeBase(config.serverUrl)
  if (base === '') throw new Error('serverUrl 非法')
  const master = await deriveMasterKeyCached(config.passphrase, resolveSalt(config, base))
  const fetchImpl = withRequestTimeout(deps.fetch ?? fetch, deps.config.requestTimeoutMs)
  const sessionId = String(snapshot.header.id)
  notifyProgress(deps, { sessionId, direction: 'push', phase: 'start', stage: 'reading', progress: 0 })
  const sessionKey = sessionKeyOf(master, sessionId)
  const report = await syncSession(deps, fetchImpl, base, sessionKey, snapshot, isRoot)
  notifyProgress(deps, {
    sessionId,
    direction: 'push',
    phase: report.status === 'error' ? 'error' : 'done',
    stage: report.status === 'error' ? 'failed' : 'done',
    progress: report.status === 'error' ? 0 : 1,
    ...report.totalEvents === undefined ? {} : { totalEvents: report.totalEvents },
    ...report.doneEvents === undefined ? {} : { doneEvents: report.doneEvents },
    ...report.bytes === undefined ? {} : { bytes: report.bytes, doneBytes: report.bytes },
    ...report.error === undefined ? {} : { error: report.error },
  })
  return report
}

/** 服务端摘要没有树字段时，从加密会话头补读的最小元数据。 */
export interface RemoteSessionMeta {
  readonly sessionId: string
  readonly formatVersion: number
  readonly createdAt: number
  readonly lastSeq: number
  readonly headChainHash: string
  readonly workspaceKey?: string
  readonly safeThroughSeq?: number
  readonly tailOpen?: boolean
  readonly parentSession?: string
  readonly origin?: string
  readonly delegationDepth?: number
  readonly deletedAt?: number
}

/**
 * 从远端加密头读取树元数据，供尚未提供摘要树字段的旧服务端兼容使用。
 * 新服务端优先使用已有摘要 + `/batches` 首页，不再为读一个 header 拉整份 manifest。
 * @param deps - 至少包含 config 与可选 fetch。
 * @param sessionId - 远端会话 id。
 * @param summary - 已从 `/v2/sessions` 快照取得的同一会话摘要；有它时可走 batches 快路径。
 * @returns 元数据；服务端缺少会话时抛出。
 */
export async function readRemoteSessionMeta<Session>(
  deps: Pick<PullDeps<Session>, 'config' | 'fetch'>,
  sessionId: string,
  summary?: RemoteSessionSummary,
): Promise<RemoteSessionMeta> {
  const config = deps.config
  if (config.serverUrl.trim() === '' || config.token.trim() === '' || config.passphrase === '') {
    throw new Error('serverUrl / token / passphrase 未配置全')
  }
  const base = normalizeBase(config.serverUrl)
  if (base === '') throw new Error('serverUrl 非法')
  const master = await deriveMasterKeyCached(config.passphrase, resolveSalt(config, base))
  const fetchImpl = withRequestTimeout(deps.fetch ?? fetch, deps.config.requestTimeoutMs)
  if (summary !== undefined && summary.manifestDigest !== undefined
    && (await healthCapabilities(fetchImpl, base, config.token)).includes('batches')) {
    const header = await readRemoteHeaderFromBatches(
      fetchImpl, base, config.token, master, sessionId, summary,
    )
    return remoteSessionMetaFromSummary(summary, header)
  }
  const loaded = await loadRemoteHeader(fetchImpl, base, config.token, master, sessionId)
  const remote = loaded.remote
  const head = remote.frames[remote.frames.length - 1]
  if (head === undefined) throw new Error('远端 manifest 没有帧')
  return {
    sessionId,
    formatVersion: remote.formatVersion,
    createdAt: remote.createdAt,
    lastSeq: remote.lastSeq,
    headChainHash: head.chainHash,
    ...remote.workspaceKey === undefined ? {} : { workspaceKey: remote.workspaceKey },
    ...remote.safeThroughSeq === undefined ? {} : { safeThroughSeq: remote.safeThroughSeq },
    ...remote.tailOpen === undefined ? {} : { tailOpen: remote.tailOpen },
    ...loaded.meta?.parentSession === undefined ? {} : { parentSession: loaded.meta.parentSession },
    ...loaded.meta?.origin === undefined ? {} : { origin: loaded.meta.origin },
    ...loaded.meta?.delegationDepth === undefined ? {} : { delegationDepth: loaded.meta.delegationDepth },
    ...remote.deletedAt === undefined ? {} : { deletedAt: remote.deletedAt },
  }
}

/**
 * 用 summary 的 manifestDigest 锁定版本，读 `/batches` 首页的 header 引用。
 * @param fetchImpl - 带超时的 fetch。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param summary - 已读取的会话摘要。
 * @returns 会话头引用。
 */
async function readRemoteHeaderRefFromBatches(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  summary: Pick<RemoteSessionSummary, 'manifestDigest' | 'createdAt' | 'formatVersion'>,
): Promise<SealedFrameRef> {
  const params = new URLSearchParams({ from: '0', limit: '1' })
  if (summary.manifestDigest !== undefined) params.set('expectedManifestDigest', summary.manifestDigest)
  const { status, body } = await requestJson(
    fetchImpl,
    base,
    `/v2/sessions/${encodeURIComponent(sessionId)}/batches?${params.toString()}`,
    token,
  )
  if (status !== 200) {
    const error = errorOf(body)
    throw new SyncHttpError(error.message, status, error.code)
  }
  if (body === null || typeof body !== 'object') throw new Error('batches 响应不是对象')
  const value = (body as Record<string, unknown>)['value']
  if (value === null || typeof value !== 'object') throw new Error('batches 响应缺少 value')
  const page = value as Record<string, unknown>
  if (summary.manifestDigest !== undefined && page['manifestDigest'] !== summary.manifestDigest) {
    throw new Error('batches 的 manifestDigest 与摘要不一致')
  }
  const refs = page['batches']
  if (!Array.isArray(refs)) throw new Error('batches 响应的 batches 不是数组')
  const headerRef = refs[0] as SealedFrameRef | undefined
  if (headerRef === undefined) throw new Error('batches 响应缺少会话头')
  if (headerRef.index !== 0) throw new Error('batches 首页不是会话头')
  return headerRef
}

/**
 * 解密并校验会话头。
 * @param sealed - header blob 密文。
 * @param headerRef - header 引用。
 * @param master - 主密钥。
 * @param sessionId - 会话 id。
 * @param summary - 摘要。
 * @returns 会话头元数据。
 */
function openRemoteHeader(
  sealed: Buffer,
  headerRef: SealedFrameRef,
  master: Buffer,
  sessionId: string,
  summary: Pick<RemoteSessionSummary, 'manifestDigest' | 'createdAt' | 'formatVersion'>,
): SessionHeaderMeta {
  const meta = openHeader(sealed, headerRef, sessionId, sessionKeyOf(master, sessionId))
  if (meta.createdAt !== summary.createdAt) throw new Error('会话头 createdAt 与摘要不一致')
  if (meta.formatVersion !== summary.formatVersion) throw new Error('会话头 formatVersion 与摘要不一致')
  return meta
}

/**
 * 用 summary 的 manifestDigest 锁定版本，读 `/batches` 首页的 header 引用并解密。
 * @param fetchImpl - 带超时的 fetch。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param master - 主密钥。
 * @param sessionId - 会话 id。
 * @param summary - 已读取的会话摘要。
 * @returns 会话头元数据。
 */
async function readRemoteHeaderFromBatches(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  master: Buffer,
  sessionId: string,
  summary: Pick<RemoteSessionSummary, 'manifestDigest' | 'createdAt' | 'formatVersion'>,
): Promise<SessionHeaderMeta> {
  const headerRef = await readRemoteHeaderRefFromBatches(fetchImpl, base, token, sessionId, summary)
  const sealed = await downloadBlob(fetchImpl, base, token, headerRef.blobSha256)
  return openRemoteHeader(sealed, headerRef, master, sessionId, summary)
}

/** 规划补读的一个会话摘要。 */
export interface RemoteSessionMetaInput {
  readonly sessionId: string
  readonly summary: RemoteSessionSummary
}

/** 批量补读结果：成功项和逐会话错误。 */
export interface RemoteSessionMetaBatchResult {
  readonly metas: ReadonlyMap<string, RemoteSessionMeta>
  readonly errors: ReadonlyMap<string, string>
}

/**
 * 批量补读多个会话的加密树元数据。
 *
 * 有 `batches` capability 且摘要带 `manifestDigest` 时，先并发取各会话的
 * `/batches` 首页引用，再把 header blob 合并成批量读取；任何一项失败只记入
 * errors，不拖累其他会话。旧服务端仍回退到逐会话 manifest。
 * @param deps - 至少包含 config 与可选 fetch。
 * @param requests - 需要补读的会话摘要。
 * @returns 成功项与逐会话错误。
 */
export async function readRemoteSessionMetas<Session>(
  deps: Pick<PullDeps<Session>, 'config' | 'fetch'>,
  requests: readonly RemoteSessionMetaInput[],
): Promise<RemoteSessionMetaBatchResult> {
  const metas = new Map<string, RemoteSessionMeta>()
  const errors = new Map<string, string>()
  if (requests.length === 0) return { metas, errors }

  const config = deps.config
  if (config.serverUrl.trim() === '' || config.token.trim() === '' || config.passphrase === '') {
    throw new Error('serverUrl / token / passphrase 未配置全')
  }
  const base = normalizeBase(config.serverUrl)
  if (base === '') throw new Error('serverUrl 非法')
  const master = await deriveMasterKeyCached(config.passphrase, resolveSalt(config, base))
  const fetchImpl = withRequestTimeout(deps.fetch ?? fetch, deps.config.requestTimeoutMs)
  const batchesSupported = (await healthCapabilities(fetchImpl, base, config.token)).includes('batches')

  const fallback: RemoteSessionMetaInput[] = []
  const eligible: RemoteSessionMetaInput[] = []
  for (const request of requests) {
    if (batchesSupported && request.summary.manifestDigest !== undefined) eligible.push(request)
    else fallback.push(request)
  }

  for (const request of fallback) {
    try {
      metas.set(request.sessionId, await readRemoteSessionMeta(deps, request.sessionId, request.summary))
    } catch (error: unknown) {
      errors.set(request.sessionId, error instanceof Error ? error.message : String(error))
    }
  }

  if (eligible.length > 0) {
    const refs = await mapWithConcurrency(eligible, METADATA_REF_CONCURRENCY, async (request) => {
      try {
        const headerRef = await readRemoteHeaderRefFromBatches(
          fetchImpl, base, config.token, request.sessionId, request.summary,
        )
        return { request, headerRef }
      } catch (error: unknown) {
        errors.set(request.sessionId, error instanceof Error ? error.message : String(error))
        return undefined
      }
    })
    const valid = refs.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    let blobs: ReadonlyMap<string, Buffer> | undefined
    if (valid.length > 0) {
      const unique = [...new Set(valid.map((entry) => entry.headerRef.blobSha256))]
      try {
        blobs = await downloadBlobs(fetchImpl, base, config.token, unique)
      } catch {
        blobs = undefined
      }
    }
    for (const { request, headerRef } of valid) {
      try {
        let sealed = blobs?.get(headerRef.blobSha256)
        if (sealed === undefined) {
          sealed = await downloadBlob(fetchImpl, base, config.token, headerRef.blobSha256)
        }
        const meta = openRemoteHeader(sealed, headerRef, master, request.sessionId, request.summary)
        metas.set(request.sessionId, remoteSessionMetaFromSummary(request.summary, meta))
      } catch (error: unknown) {
        errors.set(request.sessionId, error instanceof Error ? error.message : String(error))
      }
    }
  }

  return { metas, errors }
}

/**
 * 用摘要和会话头组装规划元数据。
 * @param summary - 会话摘要。
 * @param header - 解密后的会话头元数据。
 * @returns 规划元数据。
 */
function remoteSessionMetaFromSummary(
  summary: RemoteSessionSummary,
  header: SessionHeaderMeta,
): RemoteSessionMeta {
  return {
    sessionId: summary.sessionId,
    formatVersion: summary.formatVersion,
    createdAt: summary.createdAt,
    lastSeq: summary.lastSeq,
    headChainHash: summary.headChainHash,
    ...summary.workspaceKey == null ? {} : { workspaceKey: summary.workspaceKey },
    ...summary.safeThroughSeq === undefined ? {} : { safeThroughSeq: summary.safeThroughSeq },
    ...summary.tailOpen === undefined ? {} : { tailOpen: summary.tailOpen },
    ...header.parentSession === undefined ? {} : { parentSession: header.parentSession },
    ...header.origin === undefined ? {} : { origin: header.origin },
    ...header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth },
    ...summary.deletedAt == null ? {} : { deletedAt: summary.deletedAt },
  }
}

/**
 * 按固定并发上限执行异步任务，保持结果顺序。
 * @param items - 输入项。
 * @param limit - 最大并发数。
 * @param worker - 单任务处理函数。
 * @returns 与输入同序的结果。
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const run = async (): Promise<void> => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index]!, index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => run()))
  return results
}

/** `/health` 的相关字段。 */
export interface ServerProbeHealth {
  readonly version: string
  readonly protocols: readonly number[]
  readonly capabilities: readonly string[]
}

/** `/v2/me` 的相关字段。 */
export interface ServerProbeMe {
  readonly role: 'device' | 'admin'
  readonly device?: {
    readonly deviceId: string
    readonly label: string
    readonly createdAt: number
    readonly lastSeenAt?: number
    /** 服务端分配的设备颜色；旧服务端没有时省略。 */
    readonly color?: string
  }
}

/** 设备颜色/名称，用于跨设备插件版本矩阵。 */
export interface PeerDevice {
  readonly deviceId: string
  readonly label: string
  readonly color?: string
  readonly lastSeenAt?: number
}

/** 连接探测结果：不读配置、不落盘。 */
export interface ServerProbe {
  readonly health: ServerProbeHealth
  readonly me: ServerProbeMe
  readonly server?: {
    readonly version: string
    readonly protocolVersion: number
    readonly quotaBytes: number
    readonly usedBytes: number
  }
  readonly counts?: { readonly workspaces: number; readonly sessions: number }
  /** 仅当服务端声明 {@link PLUGIN_SYNC_CAPABILITY} 时才读取。 */
  readonly peers?: readonly PeerDevice[]
}

export interface ServerProbeResult {
  readonly ok: boolean
  readonly kind?: SyncErrorKind
  readonly message?: string
  readonly probe?: ServerProbe
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * 读取设备 token 可见的设备列表（名称/颜色/最后在线）。
 *
 * 只应由声明了 {@link PLUGIN_SYNC_CAPABILITY} 的服务端调用；失败返回空数组，
 * 不影响连接探测本身。
 *
 * @param fetchImpl - 带超时的 fetch。
 * @param base - 规范化后的服务端基地址。
 * @param token - 设备 token。
 * @returns 可用的 peer 设备。
 */
function parsePeerDevices(body: unknown): readonly PeerDevice[] {
  const items = recordOf(body)?.['value']
  if (!Array.isArray(items)) return []
  return items.flatMap((item) => {
    const record = recordOf(item)
    if (record === undefined) return []
    const deviceId = record['deviceId']
    const label = record['label']
    if (typeof deviceId !== 'string' || typeof label !== 'string') return []
    const color = typeof record['color'] === 'string' && record['color'] !== '' ? record['color'] : undefined
    const lastSeenAt = Number.isSafeInteger(record['lastSeenAt'])
      ? record['lastSeenAt'] as number
      : undefined
    return [{
      deviceId,
      label,
      ...color === undefined ? {} : { color },
      ...lastSeenAt === undefined ? {} : { lastSeenAt },
    }]
  })
}

/**
 * 读取设备列表；能力缺失或请求失败时返回 undefined，让调用方回退。
 * @param input - 服务端地址、token 与请求超时。
 * @returns 设备列表，或 undefined。
 */
export async function readPeerDevices(input: {
  readonly serverUrl: string
  readonly token: string
  readonly requestTimeoutMs?: number
  readonly fetch?: typeof fetch
}): Promise<readonly PeerDevice[] | undefined> {
  const base = normalizeBase(input.serverUrl)
  if (base === '' || input.token.trim() === '') return undefined
  const fetchImpl = withRequestTimeout(input.fetch ?? fetch, input.requestTimeoutMs)
  try {
    const capabilities = await healthCapabilities(fetchImpl, base, input.token)
    if (!capabilities.includes(PLUGIN_SYNC_CAPABILITY)) return undefined
    const response = await requestJson(fetchImpl, base, '/v2/peers', input.token)
    if (response.status !== 200) return undefined
    return parsePeerDevices(response.body)
  } catch {
    return undefined
  }
}

/**
 * 连接探测里的 peers 读取；失败返回空数组，不影响探测结果。
 * @param fetchImpl - 带超时的 fetch。
 * @param base - 规范化后的服务端基地址。
 * @param token - 设备 token。
 * @returns 可用的 peer 设备。
 */
async function probePeerDevices(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
): Promise<readonly PeerDevice[]> {
  try {
    const response = await requestJson(fetchImpl, base, '/v2/peers', token)
    if (response.status !== 200) return []
    return parsePeerDevices(response.body)
  } catch {
    return []
  }
}

/**
 * 用给定的地址与 token 探测服务端：`/health` 判可达与版本，`/v2/me` 判 token 与设备信息。
 * 不读取已保存的配置，适合首启向导与设置页的“测试”。
 * @param input - 服务端地址与设备 token。
 * @param fetchImpl - fetch 实现。
 * @param requestTimeoutMs - 请求超时。
 * @returns 探测结果；失败不抛异常。
 */
export async function probeServer(
  input: { readonly serverUrl: string; readonly token: string },
  fetchImpl: typeof fetch = fetch,
  requestTimeoutMs?: number,
): Promise<ServerProbeResult> {
  const base = normalizeBase(input.serverUrl)
  if (base === '') return { ok: false, kind: 'config', message: '服务端地址不合法' }
  if (input.token.trim() === '') return { ok: false, kind: 'config', message: '设备 token 不能为空' }
  const timed = withRequestTimeout(fetchImpl, requestTimeoutMs)
  try {
    const health = await requestJson(timed, base, '/health', input.token)
    if (health.status !== 200) {
      return { ok: false, kind: 'server', message: `/health 返回 ${health.status}` }
    }
    // /health 不是 {ok,value} 包络：server 直接在顶层。
    const healthValue = recordOf(health.body)
    const server = recordOf(healthValue?.server)
    if (server === undefined || typeof server['version'] !== 'string') {
      return { ok: false, kind: 'format', message: '/health 响应缺少 server.version' }
    }
    const protocols = Array.isArray(server['protocols']) ? server['protocols'] as number[] : []
    const capabilities = Array.isArray(server['capabilities']) ? server['capabilities'] as string[] : []
    const me = await requestJson(timed, base, '/v2/me', input.token)
    if (me.status === 401) {
      return { ok: false, kind: 'auth', message: '设备 token 无效或已被吊销' }
    }
    if (me.status !== 200) {
      return { ok: false, kind: 'server', message: `/v2/me 返回 ${me.status}` }
    }
    const meValue = recordOf(recordOf(me.body)?.value)
    if (meValue === undefined) {
      return { ok: false, kind: 'format', message: '/v2/me 响应缺少 value' }
    }
    const role = meValue['role'] === 'admin' ? 'admin' as const : 'device' as const
    const device = recordOf(meValue['device'])
    const serverInfo = recordOf(meValue['server'])
    const counts = recordOf(meValue['counts'])
    const peers = capabilities.includes(PLUGIN_SYNC_CAPABILITY)
      ? await probePeerDevices(timed, base, input.token)
      : undefined
    return {
      ok: true,
      probe: {
        health: {
          version: server['version'] as string,
          protocols,
          capabilities,
        },
        me: {
          role,
          ...role !== 'device' || device === undefined ? {} : {
            device: {
              deviceId: String(device['deviceId'] ?? ''),
              label: String(device['label'] ?? ''),
              createdAt: Number(device['createdAt'] ?? 0),
              ...Number.isSafeInteger(device['lastSeenAt']) ? { lastSeenAt: device['lastSeenAt'] as number } : {},
              ...typeof device['color'] === 'string' && device['color'] !== '' ? { color: device['color'] } : {},
            },
          },
        },
        ...peers === undefined ? {} : { peers },
        ...serverInfo === undefined ? {} : {
          server: {
            version: String(serverInfo['version'] ?? ''),
            protocolVersion: Number(serverInfo['protocolVersion'] ?? 0),
            quotaBytes: Number(serverInfo['quotaBytes'] ?? 0),
            usedBytes: Number(serverInfo['usedBytes'] ?? 0),
          },
        },
        ...counts === undefined ? {} : {
          counts: {
            workspaces: Number(counts['workspaces'] ?? 0),
            sessions: Number(counts['sessions'] ?? 0),
          },
        },
      },
    }
  } catch (error: unknown) {
    const classified = classifySyncError(error)
    return { ok: false, kind: classified.kind, message: classified.message }
  }
}

/** 口令验证结果。 */
export interface PassphraseCheck {
  readonly ok: boolean
  /** 是否有远端数据并且成功解开了它。 */
  readonly verified: boolean
  readonly message?: string
}

/**
 * 用给定口令解密一个远端会话头，判断口令是否与云端数据匹配。
 * 远端没有会话时返回 `verified: false`（无法验证，不等于口令错）。
 * @param input - 地址、token、口令与可选 salt。
 * @param fetchImpl - fetch 实现。
 * @param requestTimeoutMs - 请求超时。
 * @returns 验证结果；网络错误不抛异常。
 */
export async function verifyPassphrase(
  input: {
    readonly serverUrl: string
    readonly token: string
    readonly passphrase: string
    readonly salt?: string
  },
  fetchImpl: typeof fetch = fetch,
  requestTimeoutMs?: number,
): Promise<PassphraseCheck> {
  const base = normalizeBase(input.serverUrl)
  if (base === '') return { ok: false, verified: false, message: '服务端地址不合法' }
  if (input.token.trim() === '') return { ok: false, verified: false, message: '设备 token 不能为空' }
  if (input.passphrase === '') return { ok: false, verified: false, message: '同步口令不能为空' }
  const timed = withRequestTimeout(fetchImpl, requestTimeoutMs)
  try {
    const list = await requestJson(timed, base, '/v2/sessions?limit=1', input.token)
    if (list.status === 401) return { ok: false, verified: false, message: '设备 token 无效' }
    if (list.status !== 200) return { ok: false, verified: false, message: `/v2/sessions 返回 ${list.status}` }
    const sessions = recordOf(recordOf(list.body)?.value)?.['sessions']
    const first = Array.isArray(sessions) ? recordOf(sessions[0]) : undefined
    const sessionId = typeof first?.['sessionId'] === 'string' ? first['sessionId'] as string : ''
    if (sessionId === '') return { ok: true, verified: false, message: '远端还没有会话，无法验证口令' }
    const master = await deriveMasterKeyCached(input.passphrase, resolveSalt(input.salt === undefined ? {} : { salt: input.salt }, base))
    const remote = await readManifest(timed, base, input.token, sessionId)
    if (remote === undefined) return { ok: false, verified: false, message: '远端会话没有 manifest' }
    const headerRef = remote.frames[0]
    if (headerRef === undefined) return { ok: false, verified: false, message: 'manifest 缺少会话头' }
    const sealed = await downloadBlob(timed, base, input.token, headerRef.blobSha256)
    try {
      openHeader(sealed, headerRef, sessionId, sessionKeyOf(master, sessionId))
    } catch {
      return { ok: false, verified: false, message: '口令与云端数据不匹配' }
    }
    return { ok: true, verified: true }
  } catch (error: unknown) {
    const classified = classifySyncError(error)
    return { ok: false, verified: false, message: classified.message }
  }
}


/**
 * 执行一个单向 pull 任务。
 *
 * 已存在的会话走 `attachMode=none`，不重复挂载；只有本地不存在的新会话才
 * 挂回工作区。两边都会在写盘/确认追平后用完整本地日志预热投影缓存，让会话
 * 列表的标题和最后消息时间跟着这次拉取更新。
 * @param deps - 拉取依赖。
 * @param sessionId - 远端会话 id。
 * @param localExists - 本机是否已有该会话。
 * @returns 拉取报告。
 */
export async function pullSessionTask<Session>(
  deps: PullDeps<Session>,
  sessionId: string,
  localExists: boolean,
): Promise<PullSessionReport> {
  const config = deps.config
  if (config.serverUrl.trim() === '' || config.token.trim() === '' || config.passphrase === '') {
    throw new Error('serverUrl / token / passphrase 未配置全')
  }
  if (deps.workspacePathOf === undefined) throw new Error('workspace 绑定未初始化')
  const base = normalizeBase(config.serverUrl)
  if (base === '') throw new Error('serverUrl 非法')
  const master = await deriveMasterKeyCached(config.passphrase, resolveSalt(config, base))
  const fetchImpl = withRequestTimeout(deps.fetch ?? fetch, deps.config.requestTimeoutMs)
  const loaded = await loadRemoteHeader(fetchImpl, base, config.token, master, sessionId, deps.receipt)
  if (loaded.remote.deletedAt !== undefined) return { sessionId, status: 'tombstone', totalEvents: 0 }
  const workspaceKey = await resolveWorkspaceKey(loaded, fetchImpl, base, config.token, master, () => undefined)
  const workspacePath = workspaceKey === undefined ? undefined : deps.workspacePathOf(workspaceKey)
  if (workspacePath === undefined) {
    return {
      sessionId,
      status: 'unmapped',
      ...workspaceKey === undefined ? {} : { workspaceKey },
    }
  }
  const report = await pullSession(
    deps,
    fetchImpl,
    base,
    master,
    sessionId,
    workspacePath,
    loaded,
    localExists ? 'none' : 'new',
  )
  // 任务模式直接调用 pullSession，不像 pullOnce 那样在外层统一收口；
  // 必须在成功 apply/确认 up-to-date 后清掉 durable pending，否则会话会
  // 永远停在“正在应用云端写入”。
  if (report.status === 'pulled' || report.status === 'partial'
    || report.status === 'up-to-date' || report.status === 'tombstone'
    || report.status === 'local-ahead') {
    await deps.afterApply?.(sessionId)
  }
  if (report.status !== 'pulled' && report.status !== 'partial' && report.status !== 'up-to-date') return report
  const safe = loaded.remote.safeThroughSeq ?? loaded.remote.lastSeq
  const checkpoint = receiptCheckpointOf(loaded.remote, safe)
    ?? (deps.receipt?.receiptVersion === 2 && deps.receipt.verifiedThroughSeq === safe
      && deps.receipt.verifiedThroughBatchIndex !== undefined
      && deps.receipt.remoteBatchCount !== undefined
      ? {
          verifiedThroughSeq: safe,
          verifiedThroughBatchIndex: deps.receipt.verifiedThroughBatchIndex,
          remoteBatchCount: deps.receipt.remoteBatchCount,
        }
      : undefined)
  return checkpoint === undefined ? report : { ...report, receiptCheckpoint: checkpoint }
}

/**
 * 只补热一个本地会话的投影缓存：读本地日志 + `coldSnapshot`，不回源校验、不写日志。
 *
 * 给旧版本留下的“已追平但缓存落后”会话做一次性回填；是否需要补热由调用方
 * 用缓存水位判断，这里不做远端比较。
 * @param deps - 只读持久化与预热依赖。
 * @param sessionId - 本地会话 id。
 * @returns 拉取报告形状的结果；本地会话不存在时也返回 `up-to-date`。
 */
export async function warmSessionTask(
  deps: WarmProjectionTaskDeps,
  sessionId: string,
): Promise<PullSessionReport> {
  const snapshot = await deps.persistence.stat(sessionId)
  if (snapshot === undefined) return { sessionId, status: 'up-to-date', totalEvents: 0 }
  const handle = await deps.persistence.open(sessionId, 'read')
  const header = handle.header
  const inheritedEventCount = handle.inheritedEventCount ?? 0
  let events: readonly SyncEvent[]
  try {
    events = (await handle.read()).events
  } finally {
    await handle.close()
  }
  await warmProjection(deps, sessionId, header, inheritedEventCount, events)
  return { sessionId, status: 'up-to-date', totalEvents: 0 }
}

/** 连接测试结果。 */
export interface SyncTestResult {
  /** 服务端可达且 `/health` 响应正常。 */
  readonly ok: boolean
  /** 失败分类。 */
  readonly kind?: SyncErrorKind
  /** 可读说明。 */
  readonly message?: string
  /** 成功时服务端报告的版本。 */
  readonly version?: string
  /** 成功时服务端报告的协议版本。 */
  readonly protocol?: number
}

/**
 * 测试服务端地址是否可达；只请求公开的 `/health`。
 *
 * 不读取已保存的配置，也不携带设备 token：首启向导第 1 步只关心“地址通不通”，
 * 凭据是否有效由后续同步阶段的认证错误来暴露。
 *
 * @param serverUrl - 待测试的服务端地址（来自当前输入，而不是配置文件）。
 * @param fetchImpl - fetch 实现（测试可替换）。
 * @param requestTimeoutMs - 超时；缺省用请求默认值。
 * @returns 测试结果；失败不抛异常。
 */
export async function testConnection(
  serverUrl: string,
  fetchImpl: typeof fetch = fetch,
  requestTimeoutMs?: number,
): Promise<SyncTestResult> {
  const raw = serverUrl.trim()
  if (raw === '') return { ok: false, kind: 'config', message: 'serverUrl 未配置' }
  const base = normalizeBase(raw)
  if (base === '') return { ok: false, kind: 'config', message: 'serverUrl 非法' }
  let target: URL
  try {
    target = new URL(base)
  } catch {
    return { ok: false, kind: 'config', message: 'serverUrl 非法' }
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return { ok: false, kind: 'config', message: 'serverUrl 必须是 http(s) 地址' }
  }
  const timedFetch = withRequestTimeout(fetchImpl, requestTimeoutMs)
  try {
    const response = await timedFetch(`${base}/health`, { headers: { accept: 'application/json' } })
    if (response.status === 200) {
      const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined
      if (body === undefined || body['ok'] !== true || body['server'] === null || typeof body['server'] !== 'object') {
        return { ok: false, kind: 'server', message: '服务端 /health 响应不合法（0.0.x 旧服务端可能不支持此格式）' }
      }
      const server = body['server'] as Record<string, unknown>
      const protocols = Array.isArray(server['protocols'])
        ? server['protocols'].filter((value): value is number => Number.isSafeInteger(value))
        : []
      const apiVersions = Array.isArray(server['apiVersions'])
        ? server['apiVersions'].filter((value): value is number => Number.isSafeInteger(value))
        : []
      if (!apiVersions.includes(2) || !protocols.includes(PROTOCOL_VERSION)) {
        return {
          ok: false,
          kind: 'config',
          message: `服务端版本不兼容：插件 0.1.0 需要 v2 API / protocol ${PROTOCOL_VERSION}；请把服务端升级到 0.1.0`,
        }
      }
      return {
        ok: true,
        ...typeof server['version'] === 'string' ? { version: server['version'] } : {},
        ...typeof protocols[0] === 'number' ? { protocol: protocols[0] } : {},
      }
    }
    if (response.status === 404) {
      return {
        ok: false,
        kind: 'not-found',
        message: '服务端没有 /health，可能是 0.0.x 旧服务端；插件 0.1.0 需要服务端 0.1.0（v2-only）',
      }
    }
    return { ok: false, kind: 'server', message: `服务端返回 HTTP ${response.status}` }
  } catch (error: unknown) {
    const classified = classifySyncError(error)
    return { ok: false, kind: classified.kind, message: classified.message }
  }
}

/** 变更流里的一个会话。 */
interface CursorSession {
  readonly sessionId: string
  readonly revision: number
  readonly deletedAt: number | null
}

/** 变更流里的墓碑。 */
interface CursorTombstone {
  readonly sessionId: string
  readonly deletedAt: number
}

/** `/v2/changes` 的一页。 */
interface CursorValue {
  readonly revision: number
  readonly cursor?: string
  readonly sessions: readonly CursorSession[]
  readonly tombstones: readonly CursorTombstone[]
  readonly hasMore: boolean
}

/**
 * 读取 `/v2/changes` 的一页。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param since - 已处理的 revision，仅用于计算本页数值高水位。
 * @param cursor - 上一页返回的不透明游标；第一页省略。
 * @returns 变更页与下一页游标。
 */
async function readCursor(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  since: number,
  cursor?: string,
): Promise<CursorValue> {
  const query = cursor === undefined ? 'limit=200' : `cursor=${encodeURIComponent(cursor)}&limit=200`
  const { status, body } = await requestJson(fetchImpl, base, `/v2/changes?${query}`, token)
  if (status !== 200) {
    const error = errorOf(body)
    throw new SyncHttpError(error.message, status, error.code)
  }
  if (body === null || typeof body !== 'object') throw new Error('changes 响应不是对象')
  const value = (body as Record<string, unknown>)['value']
  if (value === null || typeof value !== 'object') throw new Error('changes 响应缺少 value')
  const record = value as Record<string, unknown>
  if (!Array.isArray(record['sessions']) || !Array.isArray(record['tombstones'])) throw new Error('changes 响应缺少数组')
  const sessions = record['sessions'] as CursorSession[]
  const nextCursor = typeof record['nextCursor'] === 'string' && record['nextCursor'] !== ''
    ? record['nextCursor']
    : undefined
  return {
    revision: Math.max(since, 0, ...sessions.map((session) => session.revision)),
    ...nextCursor === undefined ? {} : { cursor: nextCursor },
    sessions,
    tombstones: record['tombstones'] as CursorTombstone[],
    hasMore: record['hasMore'] === true,
  }
}

/**
 * 下载一个 blob。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sha256 - 密文哈希。
 * @returns blob 字节。
 */
async function downloadBlob(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sha256: string,
): Promise<Buffer> {
  const response = await fetchImpl(`${base}/v2/blobs/${sha256}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (response.status !== 200) {
    const text = await response.text()
    throw new SyncHttpError(text === '' ? `blob ${sha256} 下载失败` : text, response.status)
  }
  return Buffer.from(await response.arrayBuffer())
}

/**
 * 按编码后的实际字节预算切分 blob 下载组。
 *
 * 不能只按 64 条切：64 个较大的帧/附件会超过服务端批量响应 8 MiB 上限。
 * 单个条目本身就超限时单独成组，由 {@link downloadBlobs} 走单 blob 接口。
 * @param items - 待下载条目。
 * @param bytesOf - 条目的密文字节数。
 * @param maxItems - 单组最大条数。
 * @returns 分组。
 */
function groupBlobDownloads<T>(
  items: readonly T[],
  bytesOf: (item: T) => number,
  maxItems = MAX_BATCH_BLOBS,
): T[][] {
  const groups: T[][] = []
  let group: T[] = []
  let total = BLOB_BATCH_HEADER_BYTES
  const flush = (): void => {
    if (group.length > 0) groups.push(group)
    group = []
    total = BLOB_BATCH_HEADER_BYTES
  }
  for (const item of items) {
    const bytes = Math.max(0, Math.trunc(bytesOf(item)))
    if (group.length > 0
      && (group.length >= maxItems || total + bytes + BLOB_BATCH_ENTRY_HEADER_BYTES > MAX_BATCH_BODY_BYTES)) {
      flush()
    }
    group.push(item)
    total += bytes + BLOB_BATCH_ENTRY_HEADER_BYTES
    if (total > MAX_BATCH_BODY_BYTES) flush()
  }
  flush()
  return groups
}

/**
 * 批量下载多个 blob；单条仍走单 blob 接口。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param hashes - 要下载的密文哈希。
 * @returns 按 sha256 索引的字节。
 */
async function downloadBlobs(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  hashes: readonly string[],
): Promise<Map<string, Buffer>> {
  const unique = [...new Set(hashes)]
  if (unique.length === 0) return new Map()
  if (unique.length === 1) return new Map([[unique[0]!, await downloadBlob(fetchImpl, base, token, unique[0]!)]])
  const response = await fetchImpl(`${base}/v2/blobs/batch/read`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ sha256: unique }),
  })
  if (response.status !== 200) {
    const text = await response.text()
    // 旧调用方可能没有携带大小信息；服务端明确报告总量超限时二分重试，
    // 避免一个大会话因为 64 条分组直接下载失败。
    if (unique.length > 1 && /批量 blob 超过上限/u.test(text)) {
      const middle = Math.ceil(unique.length / 2)
      const left = await downloadBlobs(fetchImpl, base, token, unique.slice(0, middle))
      const right = await downloadBlobs(fetchImpl, base, token, unique.slice(middle))
      return new Map([...left, ...right])
    }
    throw new SyncHttpError(text === '' ? '批量 blob 下载失败' : text, response.status)
  }
  const entries = decodeBlobBatch(Buffer.from(await response.arrayBuffer()))
  const result = new Map<string, Buffer>()
  for (const entry of entries) {
    if (sha256(entry.data) !== entry.sha256) throw new Error(`批量 blob ${entry.sha256} 内容哈希不符`)
    if (!unique.includes(entry.sha256)) throw new Error(`批量 blob 返回了未请求的条目 ${entry.sha256}`)
    result.set(entry.sha256, entry.data)
  }
  for (const hash of unique) {
    if (!result.has(hash)) throw new Error(`批量 blob 缺少 ${hash}`)
  }
  return result
}

/**
 * 下载并解开 `(localLast, safeThroughSeq]` 区间的事件。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param sessionId - 会话 id。
 * @param frames - manifest 的全部条目（含 header）。
 * @param localLast - 本地已有的最后一个 seq。
 * @param safe - 安全边界。
 * @param sessionKey - 会话密钥。
 * @param onProgress - 每下载完一帧后的累计事件数回调（可选）。
 * @returns 按 seq 升序的事件。
 */
async function downloadSafeEvents(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  sessionId: string,
  frames: readonly SealedFrameRef[],
  localLast: number,
  safe: number,
  sessionKey: Buffer,
  onProgress?: (doneEvents: number, totalEvents: number) => void,
): Promise<{ readonly events: SyncEvent[]; readonly frames: SealedFrameRef[] }> {
  const events: SyncEvent[] = []
  const totalEvents = safe - localLast
  const selected = frames.slice(1).filter((frame) => frame.seqFrom <= safe && frame.seqTo > localLast)
  for (const group of groupBlobDownloads(selected, (frame) => frame.bytes)) {
    const blobs = await downloadBlobs(fetchImpl, base, token, group.map((frame) => frame.blobSha256))
    for (const frame of group) {
      const sealed = blobs.get(frame.blobSha256)
      if (sealed === undefined) throw new Error(`批量下载缺少批次 ${frame.index}`)
      for (const event of openEventBatch(sealed, frame, sessionId, sessionKey)) {
        if (event.seq > localLast && event.seq <= safe) events.push(event)
      }
    }
    if (totalEvents > 0) onProgress?.(events.length, totalEvents)
  }
  events.sort((left, right) => left.seq - right.seq)
  events.forEach((event, offset) => {
    if (event.seq !== localLast + offset + 1) throw new Error(`拉取到的事件 seq 不连续：期望 ${localLast + offset + 1}，实际 ${event.seq}`)
  })
  return { events, frames: selected }
}

/**
 * 预先读好的远端会话头：拉取排序与真正的 apply 复用同一份数据。
 */
interface LoadedRemote {
  /** manifest。 */
  readonly remote: RemoteManifest
  /** 解开的会话头；墓碑没有。 */
  readonly meta?: SessionHeaderMeta
}

/**
 * 读取 manifest 并解开会话头。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param master - 主密钥。
 * @param sessionId - 会话 id。
 * @returns manifest 与会话头。
 */
async function loadRemoteHeader(
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  master: Buffer,
  sessionId: string,
  receipt?: SyncReceipt,
): Promise<LoadedRemote> {
  const remote = await readRemoteManifestForReceipt(fetchImpl, base, token, sessionId, receipt)
  if (remote === undefined) throw new Error('游标指向的会话没有 manifest')
  if (remote.deletedAt !== undefined) return { remote }
  const sessionKey = sessionKeyOf(master, sessionId)
  const headerRef = remote.frames[0]
  if (headerRef === undefined) throw new Error('manifest 缺少会话头')
  const headerSealed = await downloadBlob(fetchImpl, base, token, headerRef.blobSha256)
  const meta = openHeader(headerSealed, headerRef, sessionId, sessionKey)
  if (meta.createdAt !== remote.createdAt) throw new Error('会话头 createdAt 与 manifest 不一致')
  if (meta.formatVersion !== remote.formatVersion) throw new Error('会话头 formatVersion 与 manifest 不一致')
  return { remote, meta }
}

/**
 * 解析一个远端会话的 workspaceKey：根读取 manifest，子代理沿父链找根。
 * @param loaded - 当前会话。
 * @param fetchImpl - fetch。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param master - 主密钥。
 * @param lookup - 本轮已读会话索引。
 * @returns key 或 undefined（unmapped）。
 */
async function resolveWorkspaceKey(
  loaded: LoadedRemote,
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  master: Buffer,
  lookup: (sessionId: string) => LoadedRemote | undefined,
): Promise<string | undefined> {
  let current = loaded
  const seen = new Set<string>()
  while (current.remote.workspaceKey === undefined) {
    const parentId = current.meta?.origin === 'subagent' ? current.meta.parentSession : undefined
    if (parentId === undefined || seen.has(parentId)) return undefined
    seen.add(parentId)
    const cached = lookup(parentId)
    current = cached ?? await loadRemoteHeader(fetchImpl, base, token, master, parentId)
  }
  return current.remote.workspaceKey
}

/**
 * 沿父链找到会话所属的根会话 id。
 * @param loaded - 当前会话。
 * @param fetchImpl - fetch。
 * @param base - 服务端地址。
 * @param token - 设备 token。
 * @param master - 主密钥。
 * @param lookup - 本轮已读会话索引。
 * @returns 根会话 id；无法解析父链时返回当前会话 id。
 */
async function resolveRootSessionId(
  loaded: LoadedRemote,
  fetchImpl: typeof fetch,
  base: string,
  token: string,
  master: Buffer,
  lookup: (sessionId: string) => LoadedRemote | undefined,
): Promise<string> {
  let current = loaded
  const seen = new Set<string>()
  while (current.meta?.origin === 'subagent') {
    const parentId = current.meta.parentSession
    if (parentId === undefined || seen.has(parentId)) return current.remote.sessionId
    seen.add(parentId)
    const cached = lookup(parentId)
    try {
      current = cached ?? await loadRemoteHeader(fetchImpl, base, token, master, parentId)
    } catch {
      return current.remote.sessionId
    }
  }
  return current.remote.sessionId
}

/**
 * 拉取一个会话。
 * @param deps - 拉取依赖。
 * @param fetchImpl - fetch 实现。
 * @param base - 服务端地址。
 * @param master - 主密钥。
 * @param sessionId - 会话 id。
 * @param preloaded - 已读取的 manifest/会话头；缺省现读。
 * @returns 会话拉取结果。
 */
/** DSH 的写所有权冲突；由持久化 provider 统一抛出。 */
function isSessionAlreadyOwned(error: unknown): boolean {
  return error instanceof Error
    && (error.name === 'SessionAlreadyOwnedError'
      || /already owned by an active write handle/u.test(error.message))
}

/**
 * 把拉取到的事件分批写入本地。
 *
 * DSH 的 session store 在 append 里同步编码/压缩；一次性塞入几万条事件会占住
 * host 事件循环，表现为本地端口整体卡顿。这里按事件数切片，并在批次之间让出
 * 事件循环，写入总量不变，但端口/SSE 能持续响应。
 * @param handle - 本地写句柄。
 * @param events - 已按 seq 排好序的事件。
 */
async function appendPulledEvents(handle: WriteHandleLike, events: readonly SyncEvent[]): Promise<void> {
  const chunkSize = 500
  for (let offset = 0; offset < events.length; offset += chunkSize) {
    await handle.append(events.slice(offset, offset + chunkSize))
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
}

/** 新任务模式下的挂载策略：已存在会话不重复 attach；缓存预热独立进行。 */
type PullAttachMode = 'always' | 'new' | 'none'

/** 只补热本地投影缓存所需的最小依赖。 */
export interface WarmProjectionTaskDeps {
  readonly persistence: Pick<PullPersistenceLike, 'stat' | 'open'>
  readonly warm?: (input: ProjectionWarmInput) => Promise<void>
  readonly logger?: SyncLogger
  readonly onProgress?: (progress: SyncProgress) => void
}

/**
 * 把本次拉取得到的完整日志交给宿主刷新投影缓存。
 *
 * 只在本地已有完整日志时调用（拉取本来就读过/写过一遍），不额外读盘。
 * 预热失败只告警：列表里的旧标题/旧排序时间比拉取失败轻得多。
 * @param deps - 预热依赖。
 * @param sessionId - 会话 id。
 * @param header - 本地持久化的会话头。
 * @param inheritedEventCount - seeded 会话的继承前缀长度。
 * @param events - 完整有序日志（seq 从 0 开始）。
 */
async function warmProjection(
  deps: Pick<WarmProjectionTaskDeps, 'warm' | 'logger' | 'onProgress'>,
  sessionId: string,
  header: ReadHandleLike['header'],
  inheritedEventCount: number,
  events: readonly SyncEvent[],
): Promise<void> {
  if (deps.warm === undefined) return
  notifyProgress(deps, {
    sessionId, direction: 'pull', phase: 'progress', stage: 'projecting', progress: 1,
  })
  const lastSeq = events.length === 0 ? -1 : events[events.length - 1]!.seq
  try {
    await deps.warm({ sessionId, header, inheritedEventCount, events, lastSeq })
  } catch (error: unknown) {
    deps.logger?.warn(`dsh-session-cloudsync: 刷新 ${sessionId} 的投影缓存失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

async function pullSession<Session>(
  deps: PullDeps<Session>,
  fetchImpl: typeof fetch,
  base: string,
  master: Buffer,
  sessionId: string,
  workspacePath: string,
  preloaded?: LoadedRemote,
  attachMode: PullAttachMode = 'always',
): Promise<PullSessionReport> {
  const loaded = preloaded ?? await loadRemoteHeader(fetchImpl, base, deps.config.token, master, sessionId)
  const remote = loaded.remote
  if (remote.deletedAt !== undefined) return { sessionId, status: 'tombstone', totalEvents: 0 }
  const meta = loaded.meta
  if (meta === undefined) throw new Error('缺少会话头')

  const sessionKey = sessionKeyOf(master, sessionId)
  const headerRef = remote.frames[0]
  if (headerRef === undefined) throw new Error('manifest 缺少会话头')

  const safe = remote.safeThroughSeq ?? remote.lastSeq
  if (!Number.isSafeInteger(safe) || safe < -1 || safe > remote.lastSeq) throw new Error('manifest 的 safeThroughSeq 非法')

  const live = deps.sessions.get(sessionId)
  const local = await deps.persistence.stat(sessionId)
  if (local !== undefined) {
    const readLocal = async (handle: ReadHandleLike): Promise<{
      readonly events: readonly SyncEvent[]
      readonly last: number
      readonly cwdNonPortable: boolean
    }> => {
      const readStarted = performance.now()
      notifyPerfStart(deps, { direction: 'pull', sessionId, stage: 'read' })
      const read = await handle.read()
      notifyPerf(deps, {
        direction: 'pull',
        sessionId,
        stage: 'read',
        ms: performance.now() - readStarted,
      })
      const localMeta = headerMetaOf(handle.header, handle.inheritedEventCount)
      if (headerChainHash(localMeta) !== headerRef.chainHash) throw new Error('本地会话头与远端不一致（diverged）')
      notifyProgress(deps, {
        sessionId,
        direction: 'pull',
        phase: 'progress',
        stage: 'verifying',
        progress: 0,
      })
      const verifyStarted = performance.now()
      notifyPerfStart(deps, { direction: 'pull', sessionId, stage: 'verify' })
      reportMarkerAdoption(
        deps,
        sessionId,
        await verifySharedPrefix(fetchImpl, base, deps.config.token, sessionId, sessionKey, remote, read.events),
      )
      notifyPerf(deps, {
        direction: 'pull',
        sessionId,
        stage: 'verify',
        ms: performance.now() - verifyStarted,
      })
      return {
        events: read.events,
        last: read.events.length === 0 ? -1 : read.events[read.events.length - 1]!.seq,
        cwdNonPortable: cwdNonPortableOf(read.events, workspacePath),
      }
    }

    // 先读再判断是否需要写：read 不申请写所有权，可安全观察 live/官方
    // 正在写入的会话；只有确实落后时才去抢 write。
    const reader = await deps.persistence.open(sessionId, 'read')
    const readerHeader = reader.header
    const readerInherited = reader.inheritedEventCount ?? 0
    let observed: Awaited<ReturnType<typeof readLocal>>
    try {
      observed = await readLocal(reader)
    } finally {
      await reader.close()
    }
    if (observed.last > safe) {
      return { sessionId, status: 'local-ahead', totalEvents: 0, ...observed.cwdNonPortable ? { cwdNonPortable: true } : {} }
    }
    if (observed.last === safe) {
      // 已追平的会话也要补热：升级前拉过的会话缓存可能一直落后，
      // 列表里的标题和排序时间会停在旧位置。
      if (live === undefined) await warmProjection(deps, sessionId, readerHeader, readerInherited, observed.events)
      if (attachMode === 'always' && live === undefined && !observed.cwdNonPortable) {
        await deps.attach?.(sessionId, workspacePath)
      }
      return { sessionId, status: 'up-to-date', totalEvents: 0, ...observed.cwdNonPortable ? { cwdNonPortable: true } : {} }
    }
    if (live !== undefined) {
      const pendingEvents = safe - observed.last
      return {
        sessionId,
        status: 'local-active',
        totalEvents: pendingEvents,
        pendingEvents,
        ...observed.cwdNonPortable ? { cwdNonPortable: true } : {},
      }
    }

    let handle: WriteHandleLike
    try {
      handle = deps.takeHeldHandle?.(sessionId) ?? await deps.persistence.open(sessionId, 'write')
    } catch (error: unknown) {
      if (isSessionAlreadyOwned(error)) {
        const pendingEvents = safe - observed.last
        return {
          sessionId,
          status: 'write-owned',
          totalEvents: pendingEvents,
          pendingEvents,
          ...observed.cwdNonPortable ? { cwdNonPortable: true } : {},
        }
      }
      throw error
    }
    try {
      observed = await readLocal(handle)
      if (observed.last > safe) {
        return { sessionId, status: 'local-ahead', totalEvents: 0, ...observed.cwdNonPortable ? { cwdNonPortable: true } : {} }
      }
      if (observed.last === safe) {
        await warmProjection(deps, sessionId, handle.header, handle.inheritedEventCount ?? 0, observed.events)
        if (attachMode === 'always' && !observed.cwdNonPortable) await deps.attach?.(sessionId, workspacePath)
        return { sessionId, status: 'up-to-date', totalEvents: 0, ...observed.cwdNonPortable ? { cwdNonPortable: true } : {} }
      }
      const totalEvents = safe - observed.last
      const notifyDownload = (doneEvents: number): void => {
        notifyProgress(deps, {
          sessionId,
          direction: 'pull',
          phase: 'progress',
          progress: totalEvents === 0 ? 1 : doneEvents / totalEvents,
          totalEvents,
          doneEvents,
        })
      }
      notifyDownload(0)
      notifyProgress(deps, { sessionId, direction: 'pull', phase: 'progress', stage: 'downloading', progress: 0 })
      const downloadStarted = performance.now()
      notifyPerfStart(deps, { direction: 'pull', sessionId, stage: 'download' })
      const downloaded = await downloadSafeEvents(
        fetchImpl, base, deps.config.token, sessionId, remote.frames, observed.last, safe, sessionKey,
        (doneEvents) => { notifyDownload(doneEvents) },
      )
      const events = downloaded.events
      notifyPerf(deps, {
        direction: 'pull',
        sessionId,
        stage: 'download',
        ms: performance.now() - downloadStarted,
      })
      if (events.length === 0) throw new Error(`远端承诺到 ${safe}，但没有拉到新事件`)
      // 在 append 之前拍下完整日志：句柄 read() 返回的数组归调用方所有，
      // 但测试/其他后端可能返回会随写入增长的视图，不能等 append 再拼。
      const fullLog = [...observed.events, ...events]
      notifyProgress(deps, { sessionId, direction: 'pull', phase: 'progress', stage: 'verifying', progress: 0.9 })
      await fetchFrameAttachments(deps, fetchImpl, base, deps.config.token, sessionId, sessionKey, downloaded.frames, events)
      const applyStarted = performance.now()
      notifyPerfStart(deps, { direction: 'pull', sessionId, stage: 'apply' })
      await deps.beforeApply?.(sessionId, safe)
      notifyProgress(deps, { sessionId, direction: 'pull', phase: 'progress', stage: 'applying', progress: 0.95 })
      await appendPulledEvents(handle, events)
      notifyPerf(deps, {
        direction: 'pull',
        sessionId,
        stage: 'apply',
        ms: performance.now() - applyStarted,
      })
      notifyProgress(deps, { sessionId, direction: 'pull', phase: 'progress', stage: 'flushing', progress: 0.99 })
      const flushStarted = performance.now()
      notifyPerfStart(deps, { direction: 'pull', sessionId, stage: 'flush' })
      await handle.flush()
      notifyPerf(deps, {
        direction: 'pull',
        sessionId,
        stage: 'flush',
        ms: performance.now() - flushStarted,
      })
      const nextCwdNonPortable = cwdNonPortableOf(fullLog, workspacePath)
      // 先补热再挂载：列表刷新时缓存里已经是新标题和新的最后消息时间。
      await warmProjection(deps, sessionId, handle.header, handle.inheritedEventCount ?? 0, fullLog)
      if (attachMode === 'always' && !nextCwdNonPortable) await deps.attach?.(sessionId, workspacePath)
      return {
        sessionId,
        status: safe < remote.lastSeq ? 'partial' : 'pulled',
        applied: events.length,
        totalEvents: events.length,
        pendingEvents: safe < remote.lastSeq ? remote.lastSeq - safe : 0,
        ...nextCwdNonPortable ? { cwdNonPortable: true } : {},
      }
    } finally {
      await handle.close()
    }
  }

  // 没有本地 artifact 却是活跃会话：同样不能 create/写，等它关闭。
  if (live !== undefined) {
    return { sessionId, status: 'local-active', totalEvents: safe + 1, pendingEvents: safe + 1 }
  }

  const totalEvents = safe + 1
  const notifyDownload = (doneEvents: number): void => {
    notifyProgress(deps, {
      sessionId,
      direction: 'pull',
      phase: 'progress',
      progress: totalEvents === 0 ? 1 : doneEvents / totalEvents,
      totalEvents,
      doneEvents,
    })
  }
  notifyDownload(0)
  notifyProgress(deps, { sessionId, direction: 'pull', phase: 'progress', stage: 'downloading', progress: 0 })
  const downloadStarted = performance.now()
  notifyPerfStart(deps, { direction: 'pull', sessionId, stage: 'download' })
  const downloaded = await downloadSafeEvents(
    fetchImpl, base, deps.config.token, sessionId, remote.frames, -1, safe, sessionKey,
    (doneEvents) => { notifyDownload(doneEvents) },
  )
  const events = downloaded.events
  notifyPerf(deps, {
    direction: 'pull',
    sessionId,
    stage: 'download',
    ms: performance.now() - downloadStarted,
  })
  await fetchFrameAttachments(deps, fetchImpl, base, deps.config.token, sessionId, sessionKey, downloaded.frames, events)
  const header: CreateHeaderLike = {
    version: meta.formatVersion,
    id: sessionId,
    createdAt: meta.createdAt,
    cwd: workspacePath,
    isSeeded: meta.isSeeded,
    delegationDepth: meta.delegationDepth,
    ...meta.agentPreset === undefined ? {} : { agentPreset: meta.agentPreset },
    ...meta.parentSession === undefined ? {} : { parentSession: meta.parentSession },
    ...meta.origin === undefined ? {} : { origin: meta.origin },
  }
  const options = meta.isSeeded ? { inheritedEventCount: meta.inheritedEventCount ?? 0 } : undefined
  notifyProgress(deps, { sessionId, direction: 'pull', phase: 'progress', stage: 'verifying', progress: 0.9 })
  await deps.beforeApply?.(sessionId, safe)
  notifyProgress(deps, { sessionId, direction: 'pull', phase: 'progress', stage: 'applying', progress: 0.95 })
  const applyStarted = performance.now()
  notifyPerfStart(deps, { direction: 'pull', sessionId, stage: 'apply' })
  const handle = await deps.persistence.create(header, options)
  const warmHeader = handle.header
  const warmInherited = handle.inheritedEventCount ?? 0
  try {
    if (events.length > 0) await appendPulledEvents(handle, events)
    notifyPerf(deps, {
      direction: 'pull',
      sessionId,
      stage: 'apply',
      ms: performance.now() - applyStarted,
    })
    notifyProgress(deps, { sessionId, direction: 'pull', phase: 'progress', stage: 'flushing', progress: 0.99 })
    const flushStarted = performance.now()
    notifyPerfStart(deps, { direction: 'pull', sessionId, stage: 'flush' })
    await handle.flush()
    notifyPerf(deps, {
      direction: 'pull',
      sessionId,
      stage: 'flush',
      ms: performance.now() - flushStarted,
    })
  } finally {
    await handle.close()
  }
  const cwdNonPortable = cwdNonPortableOf(events, workspacePath)
  // 写句柄已关闭再补热：等待缓存写回时不必占着这个会话的写所有权。
  await warmProjection(deps, sessionId, warmHeader, warmInherited, events)
  if (attachMode !== 'none' && !cwdNonPortable) await deps.attach?.(sessionId, workspacePath)
  if (!cwdNonPortable && meta.parentSession === undefined && meta.delegationDepth === 0) deps.onFirstPull?.(sessionId)
  return {
    sessionId,
    status: safe < remote.lastSeq ? 'partial' : 'pulled',
    applied: events.length,
    totalEvents: events.length,
    pendingEvents: safe < remote.lastSeq ? remote.lastSeq - safe : 0,
    ...cwdNonPortable ? { cwdNonPortable: true } : {},
  }
}

/**
 * 接收端把当前 cwd 修正到本地工作区根。
 *
 * 这是 append-only 操作：不重写历史；先申请租约，确认远端没有推进，再追加并推送。
 * 如果本地已 portable、会话正在运行、或远端还有未同步事件，则不修改。
 * @param deps - 修正依赖。
 * @param sessionId - 会话 id。
 * @returns 修正结果。
 */
export async function correctCwd<Session>(
  deps: CorrectCwdDeps<Session>,
  sessionId: string,
): Promise<CwdCorrectionResult> {
  if (deps.targetPath.trim() === '' || !isAbsolute(deps.targetPath)) {
    return { ok: false, status: 'error', message: 'targetPath 未配置或不是绝对路径' }
  }
  if (deps.sessions.get(sessionId) !== undefined) {
    return { ok: false, status: 'error', message: '会话正在运行，不能修改 cwd' }
  }
  const local = await deps.persistence.stat(sessionId)
  if (local === undefined) return { ok: false, status: 'error', message: '本地会话不存在' }

  const base = normalizeBase(deps.config.serverUrl)
  if (base === '') return { ok: false, status: 'error', message: 'serverUrl 非法' }
  const master = await deriveMasterKeyCached(deps.config.passphrase, resolveSalt(deps.config, base))
  const fetchImpl = withRequestTimeout(deps.fetch ?? fetch, deps.config.requestTimeoutMs)
  const handle = await deps.persistence.open(sessionId, 'write')
  try {
    const read = await handle.read()
    const events = read.events
    const last = lastWorkingDirectoryOf(events)
    const localLast = events.length === 0 ? -1 : events[events.length - 1]!.seq
    const remote = await readManifest(fetchImpl, base, deps.config.token, sessionId)
    if (last === undefined || cwdInsideWorkspace(deps.targetPath, last)) {
      // 本地已经 portable；如果远端还落后，说明上次修正只落了本地，必须先推送。
      if (remote === undefined || (remote.deletedAt === undefined && remote.lastSeq === localLast)) {
        return { ok: true, status: 'already-portable' }
      }
      return { ok: false, status: 'needs-sync', message: '本地已有未推送的 cwd 事件，请先完成同步' }
    }
    if (remote === undefined || remote.deletedAt !== undefined) {
      return { ok: false, status: 'error', message: '远端会话不存在或已删除' }
    }
    if (remote.lastSeq !== localLast || remote.tailOpen === true
      || (remote.safeThroughSeq ?? remote.lastSeq) !== remote.lastSeq) {
      return { ok: false, status: 'needs-sync', message: '远端还有未同步事件，请先完成同步' }
    }

    // 全局单写者租约由宿主在进入本函数前确保；服务端 append 会再次校验。
    // 再读一次，防止 manifest 在检查与追加之间被别的设备推进。
    const current = await readManifest(fetchImpl, base, deps.config.token, sessionId)
    if (current === undefined || current.deletedAt !== undefined
      || current.lastSeq !== localLast || current.tailOpen === true
      || (current.safeThroughSeq ?? current.lastSeq) !== current.lastSeq) {
      return { ok: false, status: 'needs-sync', message: '会话已变化，请先重新同步' }
    }
    if (current.createdAt !== handle.header.createdAt || current.formatVersion !== handle.header.version) {
      return { ok: false, status: 'needs-sync', message: '远端会话头已变化，请先重新同步' }
    }
    const headerRef = current.frames[0]
    if (headerRef === undefined
      || headerRef.chainHash !== headerChainHash(headerMetaOf(handle.header, handle.inheritedEventCount))) {
      return { ok: false, status: 'needs-sync', message: '远端会话头与本地不一致，请先重新同步' }
    }
    reportMarkerAdoption(
      deps,
      sessionId,
      await verifySharedPrefix(fetchImpl, base, deps.config.token, sessionId, sessionKeyOf(master, sessionId), current, events),
    )

    const lastTime = (events[events.length - 1] as { readonly time?: unknown } | undefined)?.time
    const correction = {
      type: 'working-directory/change',
      seq: localLast + 1,
      time: Math.max(Date.now(), (typeof lastTime === 'number' && Number.isFinite(lastTime) ? lastTime : 0) + 1),
      data: { cwd: deps.targetPath },
    }
    await handle.append([correction])
    await handle.flush()

    const sealed = sealEventBatch([correction], sessionId, current.frames.length, sessionKeyOf(master, sessionId), 'zstd')
    await uploadBlob(fetchImpl, base, deps.config.token, sealed.bytes)
    const baseFrame = current.frames[current.frames.length - 1]
    if (baseFrame === undefined) throw new Error('manifest 缺少最后一个批次')
    await appendFrames(fetchImpl, base, deps.config.token, sessionId, clientIdOf(deps.config), {
      baseIndex: current.frames.length - 1,
      baseChainHash: baseFrame.chainHash,
      createdAt: handle.header.createdAt,
      formatVersion: handle.header.version,
      frames: [sealed.ref],
      ...handle.header.parentSession === undefined ? {} : { parentSession: handle.header.parentSession },
      ...handle.header.origin === undefined ? {} : { origin: handle.header.origin },
      ...handle.header.delegationDepth === undefined ? {} : { delegationDepth: handle.header.delegationDepth },
      tailOpen: false,
      safeThroughSeq: correction.seq,
    })
    return { ok: true, status: 'corrected' }
  } catch (error: unknown) {
    return { ok: false, status: 'error', message: error instanceof Error ? error.message : String(error) }
  } finally {
    await handle.close()
  }
}

/**
 * 执行一次拉取；失败时不推进 revision，下一次会重试同一批。
 * @param deps - 拉取依赖。
 * @param state - 已处理的 revision。
 * @returns 汇总与新的 revision。
 */
export async function pullOnce<Session>(deps: PullDeps<Session>, state: PullState = { revision: 0 }): Promise<PullReport> {
  const config = deps.config
  if (config.serverUrl.trim() === '' || config.token.trim() === '' || config.passphrase === '') {
    return {
      configured: false,
      reason: 'serverUrl / token / passphrase 未配置全',
      sessions: [],
      revision: state.revision,
    }
  }
  if (deps.workspacePathOf === undefined) {
    return { configured: false, reason: 'workspace 绑定未初始化', sessions: [], revision: state.revision }
  }
  const base = normalizeBase(config.serverUrl)
  if (base === '') return { configured: false, reason: 'serverUrl 非法', sessions: [], revision: state.revision }
  const salt = resolveSalt(config, base)
  const master = await deriveMasterKeyCached(config.passphrase, salt)
  const fetchImpl = withRequestTimeout(deps.fetch ?? fetch, deps.config.requestTimeoutMs)

  const reports: PullSessionReport[] = []
  let revision = state.revision
  // local-active / local-ahead 是“暂时不能 apply”，不是成功；游标必须停在
  // 它之前，等会话关闭或本地追平后重试。否则游标越过，push 会一直 remote-ahead
  // 并触发 UI 的安全边界拦截，形成死锁。
  let deferredRevision: number | undefined
  const resolvePath = (workspaceKey: string | undefined): string | undefined => {
    if (workspaceKey === undefined) return undefined
    return deps.workspacePathOf(workspaceKey)
  }
  // 拉取期间只收集待挂载会话，等整轮 apply 完再挂到工作区；这样前端不会在
  // 子代理/根会话只到一半时刷新列表。pending 在 append+flush 后即清除，
  // 挂载失败时下一轮会因本地已是最新而重试挂载。
  const attachments: Array<{ readonly sessionId: string; readonly workspacePath?: string }> = []
  const finalizeAfterAttach = new Set<string>()
  let applyStarted: string | undefined
  let recoveredPendingId: string | undefined
  const applyDeps: PullDeps<Session> = {
    ...deps,
    ...(deps.attach === undefined ? {} : {
      attach: async (sessionId: string, workspacePath?: string): Promise<void> => {
        attachments.push({ sessionId, ...workspacePath === undefined ? {} : { workspacePath } })
      },
    }),
    beforeApply: async (sessionId: string, targetSeq: number): Promise<void> => {
      applyStarted = sessionId
      await deps.beforeApply?.(sessionId, targetSeq)
    },
    afterApply: async (sessionId: string): Promise<void> => {
      await deps.afterApply?.(sessionId)
      if (applyStarted === sessionId) applyStarted = undefined
    },
  }

  // 上次崩溃留下的 pending：先把它补完，再继续游标。
  if (state.pending !== undefined) {
    try {
      const loaded = await loadRemoteHeader(fetchImpl, base, config.token, master, state.pending.sessionId)
      const workspaceKey = await resolveWorkspaceKey(loaded, fetchImpl, base, config.token, master, () => undefined)
      const workspacePath = resolvePath(workspaceKey)
      if (workspacePath === undefined) {
        reports.push({
          sessionId: state.pending.sessionId,
          status: 'unmapped',
          revision: state.revision,
          compression: compressionOfFrames(loaded.remote.frames),
          ...workspaceKey === undefined ? {} : { workspaceKey },
        })
        return { configured: true, sessions: reports, revision: state.revision, ...state.cursor === undefined ? {} : { cursor: state.cursor } }
      }
      const recovered = await pullSession(applyDeps, fetchImpl, base, master, state.pending.sessionId, workspacePath, loaded)
      reports.push({ ...recovered, compression: compressionOfFrames(loaded.remote.frames) })
      recoveredPendingId = state.pending.sessionId
      // local-active / write-owned 代表这次没有真正 apply，pending 必须留给
      // 下一次；其余状态在 attach 成功后结束，cwd/nonPortable 没有 attach。
      if (recovered.status !== 'local-active' && recovered.status !== 'write-owned') {
        if (deps.attach === undefined || recovered.cwdNonPortable === true
          || recovered.status === 'local-ahead' || recovered.status === 'up-to-date') {
          await deps.afterApply?.(state.pending.sessionId)
        } else {
          finalizeAfterAttach.add(state.pending.sessionId)
        }
      }
    } catch (error: unknown) {
      const classified = classifySyncError(error)
      deps.logger?.warn(`dsh-session-cloudsync: 恢复 ${state.pending.sessionId} 失败：${classified.message}`)
      reports.push({ sessionId: state.pending.sessionId, status: 'error', error: classified.message, kind: classified.kind })
      return { configured: true, sessions: reports, revision: state.revision, ...state.cursor === undefined ? {} : { cursor: state.cursor } }
    }
  }

  let changesCursor = state.cursor
  for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
    const page = await readCursor(fetchImpl, base, config.token, revision, changesCursor)
    const prepared: Array<{ readonly sessionId: string; readonly loaded: LoadedRemote; readonly revision: number }> = []
    for (const change of page.sessions) {
      if (change.sessionId === recoveredPendingId) continue
      if (change.deletedAt !== null) {
        reports.push({ sessionId: change.sessionId, status: 'tombstone' })
        continue
      }
      try {
        prepared.push({
          sessionId: change.sessionId,
          revision: change.revision,
          loaded: await loadRemoteHeader(fetchImpl, base, config.token, master, change.sessionId),
        })
      } catch (error: unknown) {
        const classified = classifySyncError(error)
        deps.logger?.warn(`dsh-session-cloudsync: 读取 ${change.sessionId} 的会话头失败：${classified.message}`)
        reports.push({ sessionId: change.sessionId, status: 'error', error: classified.message, kind: classified.kind })
        continue
      }
    }

    // 子代理先建、根后建：深度从大到小。同级按创建时间，保证稳定。
    prepared.sort((left, right) =>
      (right.loaded.meta?.delegationDepth ?? -1) - (left.loaded.meta?.delegationDepth ?? -1)
      || (left.loaded.meta?.createdAt ?? 0) - (right.loaded.meta?.createdAt ?? 0)
      || left.sessionId.localeCompare(right.sessionId))
    const preparedById = new Map(prepared.map((item) => [item.sessionId, item.loaded]))

    for (const item of prepared) {
      if (item.loaded.remote.deletedAt !== undefined) {
        reports.push({ sessionId: item.sessionId, status: 'tombstone' })
        continue
      }
      notifyProgress(deps, { sessionId: item.sessionId, direction: 'pull', phase: 'start', stage: 'reading', progress: 0 })
      applyStarted = undefined
      try {
        const workspaceKey = await resolveWorkspaceKey(
          item.loaded,
          fetchImpl,
          base,
          config.token,
          master,
          (sessionId) => preparedById.get(sessionId),
        )
        const workspacePath = resolvePath(workspaceKey)
        if (workspacePath === undefined) {
          reports.push({
            sessionId: item.sessionId,
            status: 'unmapped',
            revision: item.revision,
            compression: compressionOfFrames(item.loaded.remote.frames),
            ...workspaceKey === undefined ? {} : { workspaceKey },
            ...item.loaded.meta === undefined ? {} : {
              createdAt: item.loaded.meta.createdAt,
              formatVersion: item.loaded.meta.formatVersion,
            },
          })
          notifyProgress(deps, {
            sessionId: item.sessionId, direction: 'pull', phase: 'done',
            stage: 'waiting-cwd', progress: 1,
            error: '未映射工作区：unmapped',
          })
          continue
        }
        const report = await pullSession(applyDeps, fetchImpl, base, master, item.sessionId, workspacePath, item.loaded)
        reports.push({ ...report, compression: compressionOfFrames(item.loaded.remote.frames) })
        if (report.status === 'local-active' || report.status === 'write-owned' || report.status === 'local-ahead') {
          deferredRevision = deferredRevision === undefined
            ? item.revision
            : Math.min(deferredRevision, item.revision)
        } else if (deps.attach === undefined || report.cwdNonPortable === true || report.status === 'up-to-date') {
          await deps.afterApply?.(item.sessionId)
        } else {
          // 真正清 pending 要等本轮 attach 成功，不能 append/flush 后就清。
          finalizeAfterAttach.add(item.sessionId)
        }
        notifyProgress(deps, {
          sessionId: item.sessionId, direction: 'pull',
          phase: report.status === 'error' ? 'error' : 'done',
          stage: report.status === 'error' ? 'failed' : 'done',
          progress: report.status === 'error' ? 0 : 1,
          ...report.totalEvents === undefined ? {} : { totalEvents: report.totalEvents },
          ...report.applied === undefined ? {} : { doneEvents: report.applied },
          ...report.error === undefined ? {} : { error: report.error },
        })
      } catch (error: unknown) {
        const classified = classifySyncError(error)
        deps.logger?.warn(`dsh-session-cloudsync: 拉取 ${item.sessionId} 失败：${classified.message}`)
        reports.push({
          sessionId: item.sessionId,
          status: 'error',
          error: classified.message,
          kind: classified.kind,
          ...item.loaded.meta === undefined ? {} : {
            createdAt: item.loaded.meta.createdAt,
            formatVersion: item.loaded.meta.formatVersion,
          },
        })
        notifyProgress(deps, { sessionId: item.sessionId, direction: 'pull', phase: 'error', stage: 'failed', progress: 0, error: classified.message })
        // 已经调用 beforeApply 的失败会留下 pending；此时必须停下，不能
        // 让下一个会话覆盖唯一一条恢复记录。只读阶段的分叉/格式错误没有
        // pending，可以跳过该会话，继续处理其他安全会话。
        if (applyStarted !== undefined) return { configured: true, sessions: reports, revision: state.revision, ...state.cursor === undefined ? {} : { cursor: state.cursor } }
        continue
      }
    }
    for (const tombstone of page.tombstones) {
      reports.push({ sessionId: tombstone.sessionId, status: 'tombstone' })
    }
    const maxRevision = Math.max(
      revision,
      ...page.sessions.map((change) => change.revision),
      ...page.tombstones.map((tombstone) => tombstone.deletedAt),
    )
    // Deferred sessions keep the previous cursor so the next round re-reads
    // this page; advancing past them would strand local-active/write-owned rows.
    if (deferredRevision !== undefined) break
    if (!page.hasMore) {
      revision = Math.max(page.revision, maxRevision)
      changesCursor = page.cursor
      break
    }
    revision = maxRevision
    if (page.cursor === undefined || page.cursor === changesCursor) break
    changesCursor = page.cursor
  }

  if (deps.attach !== undefined) {
    const unique = new Map<string, string | undefined>()
    for (const attachment of attachments) {
      if (!unique.has(attachment.sessionId)) unique.set(attachment.sessionId, attachment.workspacePath)
    }
    for (const [sessionId, workspacePath] of unique) {
      try {
        await deps.attach(sessionId, workspacePath)
        if (finalizeAfterAttach.delete(sessionId)) await deps.afterApply?.(sessionId)
      } catch (error: unknown) {
        const classified = classifySyncError(error)
        deps.logger?.warn(`dsh-session-cloudsync: 挂载 ${sessionId} 失败：${classified.message}`)
        reports.push({ sessionId, status: 'error', error: classified.message, kind: classified.kind })
        return { configured: true, sessions: reports, revision: state.revision, ...state.cursor === undefined ? {} : { cursor: state.cursor } }
      }
    }
  }

  const nextRevision = reports.some((report) => report.status === 'error')
    ? state.revision
    : deferredRevision === undefined
      ? revision
      : Math.min(revision, Math.max(0, deferredRevision - 1))
  return {
    configured: true,
    sessions: reports,
    revision: nextRevision,
    ...changesCursor === undefined ? {} : { cursor: changesCursor },
  }
}

/** 导出默认值，便于配置/测试。 */
export { DEFAULT_BATCH_BYTES, DEFAULT_BATCH_EVENTS }
