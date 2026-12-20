/**
 * 插件持久化状态：拉取 revision 与未完成的 pending。
 *
 * 文件很小，写入用临时文件 + rename 原子替换；解析失败视为空状态，避免
 * 一个损坏的 state.json 阻塞整个插件。
 *
 * @module dsh-session-cloudsync/state
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { BlockedDecision, BlockedSessionState, PendingApply, UnmappedSessionState } from './engine.ts'
import type { SyncReceipt } from './sync-plan.ts'

/** 状态文件格式版本。 */
export const STATE_VERSION = 1

/** 拉取状态。 */
export interface PullJournal {
  readonly version: 1
  readonly revision: number
  /** `/v2/changes` 的不透明游标；旧状态没有该字段时从第一页重扫。 */
  readonly cursor?: string
  readonly pending?: PendingApply
  readonly cwdPending?: readonly string[]
  readonly blocked?: readonly BlockedSessionState[]
  readonly blockedDecisions?: readonly BlockedDecision[]
  readonly unmapped?: readonly UnmappedSessionState[]
  /** 上次成功对齐的会话 receipt；没有 receipt 的会话走完整检查。 */
  readonly receipts?: Readonly<Record<string, SyncReceipt>>
}

/**
 * 读取状态文件；不存在或损坏时返回 revision=0 的空状态。
 * @param file - 状态文件路径。
 * @returns 拉取状态。
 */
export function readPullJournal(file: string): PullJournal {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { version: STATE_VERSION, revision: 0 }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { version: STATE_VERSION, revision: 0 }
  const record = parsed as Record<string, unknown>
  const revision = record['revision']
  if (!Number.isSafeInteger(revision) || (revision as number) < 0) return { version: STATE_VERSION, revision: 0 }
  const cursor = typeof record['cursor'] === 'string' && record['cursor'] !== '' ? record['cursor'] : undefined
  const cwdPending = Array.isArray(record['cwdPending'])
    ? record['cwdPending'].filter((id): id is string => typeof id === 'string' && id !== '')
    : undefined
  const blocked = blockedFrom(record['blocked'])
  const blockedDecisions = decisionsFrom(record['blockedDecisions'])
  const unmapped = unmappedFrom(record['unmapped'])
  const receipts = receiptsFrom(record['receipts'])
  const extra = {
    ...cursor === undefined ? {} : { cursor },
    ...cwdPending === undefined || cwdPending.length === 0 ? {} : { cwdPending },
    ...blocked === undefined ? {} : { blocked },
    ...blockedDecisions === undefined ? {} : { blockedDecisions },
    ...unmapped === undefined ? {} : { unmapped },
    ...receipts === undefined ? {} : { receipts },
  }
  const pending = record['pending']
  if (pending === undefined) {
    return { version: STATE_VERSION, revision: revision as number, ...extra }
  }
  if (pending === null || typeof pending !== 'object' || Array.isArray(pending)) {
    return { version: STATE_VERSION, revision: revision as number, ...extra }
  }
  const entry = pending as Record<string, unknown>
  const sessionId = entry['sessionId']
  const targetSeq = entry['targetSeq']
  const at = entry['at']
  if (typeof sessionId !== 'string' || sessionId === ''
    || !Number.isSafeInteger(targetSeq) || (targetSeq as number) < -1
    || !Number.isSafeInteger(at)) {
    return { version: STATE_VERSION, revision: revision as number, ...extra }
  }
  return {
    version: STATE_VERSION,
    revision: revision as number,
    pending: { sessionId, targetSeq: targetSeq as number, at: at as number },
    ...extra,
  }
}

/** 只接受当前已定义的阻塞类型，损坏记录静默丢弃。 */
function blockedFrom(value: unknown): readonly BlockedSessionState[] | undefined {
  if (!Array.isArray(value)) return undefined
  const blocked: BlockedSessionState[] = []
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const sessionId = entry['sessionId']
    const kind = entry['kind']
    const message = entry['message']
    const at = entry['at']
    const createdAt = entry['createdAt']
    const formatVersion = entry['formatVersion']
    if (typeof sessionId !== 'string' || sessionId === ''
      || kind !== 'diverged'
      || typeof message !== 'string' || message === ''
      || !Number.isSafeInteger(at)
      || !Number.isSafeInteger(createdAt)
      || !Number.isSafeInteger(formatVersion)) continue
    blocked.push({
      sessionId, kind, message, at: at as number,
      createdAt: createdAt as number,
      formatVersion: formatVersion as number,
    })
  }
  return blocked.length === 0 ? undefined : blocked
}

/** 解析用户的分叉决定；损坏记录不阻止启动。 */
function decisionsFrom(value: unknown): readonly BlockedDecision[] | undefined {
  if (!Array.isArray(value)) return undefined
  const decisions: BlockedDecision[] = []
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const sessionId = entry['sessionId']
    const action = entry['action']
    const at = entry['at']
    const createdAt = entry['createdAt']
    const formatVersion = entry['formatVersion']
    const message = entry['message']
    if (typeof sessionId !== 'string' || sessionId === ''
      || action !== 'ignore'
      || !Number.isSafeInteger(at)
      || !Number.isSafeInteger(createdAt)
      || !Number.isSafeInteger(formatVersion)
      || typeof message !== 'string' || message === '') continue
    decisions.push({
      sessionId, action, at: at as number,
      createdAt: createdAt as number,
      formatVersion: formatVersion as number,
      message,
    })
  }
  return decisions.length === 0 ? undefined : decisions
}

/** 解析未映射会话；损坏记录静默丢弃。 */
function unmappedFrom(value: unknown): readonly UnmappedSessionState[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries = new Map<string, UnmappedSessionState>()
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const sessionId = entry['sessionId']
    const workspaceKey = entry['workspaceKey']
    const revision = entry['revision']
    const at = entry['at']
    if (typeof sessionId !== 'string' || sessionId === ''
      || typeof workspaceKey !== 'string' || workspaceKey === ''
      || !Number.isSafeInteger(revision) || (revision as number) < 0
      || !Number.isSafeInteger(at)) continue
    const createdAt = entry['createdAt']
    const formatVersion = entry['formatVersion']
    entries.set(sessionId, {
      sessionId,
      workspaceKey,
      revision: revision as number,
      at: at as number,
      ...Number.isSafeInteger(createdAt) ? { createdAt: createdAt as number } : {},
      ...Number.isSafeInteger(formatVersion) ? { formatVersion: formatVersion as number } : {},
    })
  }
  return entries.size === 0 ? undefined : [...entries.values()]
}

/**
 * 解析 receipt 表；损坏记录静默丢弃。
 * @param value - 原始 JSON 值。
 * @returns receipt 表或 undefined。
 */
function receiptsFrom(value: unknown): Readonly<Record<string, SyncReceipt>> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const receipts: Record<string, SyncReceipt> = {}
  for (const [sessionId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (sessionId === '' || raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const entry = raw as Record<string, unknown>
    const localEventCount = entry['localEventCount']
    const localLastSeq = entry['localLastSeq']
    const remoteLastSeq = entry['remoteLastSeq']
    const remoteHeadChainHash = entry['remoteHeadChainHash']
    const formatVersion = entry['formatVersion']
    const checkedAt = entry['checkedAt']
    const receiptVersion = entry['receiptVersion']
    const verifiedThroughSeq = entry['verifiedThroughSeq']
    const verifiedThroughBatchIndex = entry['verifiedThroughBatchIndex']
    const remoteBatchCount = entry['remoteBatchCount']
    const remoteAttachmentCount = entry['remoteAttachmentCount']
    const localRevision = typeof entry['localRevision'] === 'string' && entry['localRevision'] !== ''
      ? entry['localRevision'] : undefined
    const localSizeBytes = entry['localSizeBytes']
    if (!Number.isSafeInteger(localEventCount) || (localEventCount as number) < 0
      || !Number.isSafeInteger(localLastSeq) || (localLastSeq as number) < -1
      || !Number.isSafeInteger(remoteLastSeq) || (remoteLastSeq as number) < -1
      || typeof remoteHeadChainHash !== 'string'
      || (remoteHeadChainHash !== '' && !/^[0-9a-f]{64}$/u.test(remoteHeadChainHash))
      || !Number.isSafeInteger(formatVersion) || (formatVersion as number) < 1
      || !Number.isSafeInteger(checkedAt)) continue
    const v2 = receiptVersion === 2
      && Number.isSafeInteger(verifiedThroughSeq) && (verifiedThroughSeq as number) >= -1
      && Number.isSafeInteger(verifiedThroughBatchIndex) && (verifiedThroughBatchIndex as number) >= 0
      && Number.isSafeInteger(remoteBatchCount) && (remoteBatchCount as number) >= 1
    const attachmentCount = v2 && Number.isSafeInteger(remoteAttachmentCount) && (remoteAttachmentCount as number) >= 0
      ? remoteAttachmentCount as number : undefined
    receipts[sessionId] = {
      sessionId,
      ...v2 ? {
        receiptVersion: 2 as const,
        verifiedThroughSeq: verifiedThroughSeq as number,
        verifiedThroughBatchIndex: verifiedThroughBatchIndex as number,
        remoteBatchCount: remoteBatchCount as number,
        ...attachmentCount === undefined ? {} : { remoteAttachmentCount: attachmentCount },
      } : {},
      ...localRevision === undefined ? {} : { localRevision },
      ...Number.isSafeInteger(localSizeBytes) && (localSizeBytes as number) >= 0
        ? { localSizeBytes: localSizeBytes as number } : {},
      localEventCount: localEventCount as number,
      localLastSeq: localLastSeq as number,
      remoteLastSeq: remoteLastSeq as number,
      remoteHeadChainHash,
      formatVersion: formatVersion as number,
      checkedAt: checkedAt as number,
    }
  }
  return Object.keys(receipts).length === 0 ? undefined : receipts
}

/**
 * 原子写入状态文件。
 * @param file - 状态文件路径。
 * @param journal - 要写入的状态。
 */
export function writePullJournal(file: string, journal: PullJournal): void {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(journal)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}

/** 一条会话在最近一次手动规划里的判定依据。 */
export interface PlanDiagnosticsEntry {
  readonly sessionId: string
  readonly action: string
  readonly reason: string
  readonly localLastSeq?: number
  readonly remoteLastSeq?: number
  readonly hasReceipt: boolean
  /** receipt 的 localRevision 与当前快照一致时为 true；无法判断时省略。 */
  readonly revisionSame?: boolean
  /** 远端摘要里是否有这条会话。 */
  readonly remoteKnown: boolean
}

/** 最近一次手动同步的规划快照，用于复核方向误判（例如“全部待上传”）。 */
export interface PlanDiagnostics {
  readonly at: number
  readonly remoteCount: number
  readonly localCount: number
  readonly counts: { readonly push: number; readonly pull: number; readonly none: number; readonly blocked: number }
  readonly entries: readonly PlanDiagnosticsEntry[]
}

/**
 * 原子写入最近一次手动规划的诊断文件；失败不影响同步。
 * @param file - 诊断文件路径。
 * @param diagnostics - 规划快照。
 */
export function writePlanDiagnostics(file: string, diagnostics: PlanDiagnostics): void {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(diagnostics)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}
