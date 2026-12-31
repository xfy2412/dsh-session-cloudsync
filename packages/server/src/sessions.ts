/**
 * 会话同步的服务端逻辑：租约、append、墓碑与 cursor。
 *
 * 所有写操作都在 `BEGIN IMMEDIATE` 事务里完成；append 只校验元数据与 blob
 * 存在性，不解析密文内容。链的完整性由客户端负责，服务端只保证"前缀延续"。
 *
 * @module @dsh-session-cloudsync/server/sessions
 */
import { existsSync } from 'node:fs'
import { assertChain, buildManifest, manifestDigest, stableStringify } from '../../shared/src/chain.ts'
import type { ChainFrame } from '../../shared/src/chain.ts'
import { sha256 } from '../../shared/src/crypto.ts'
import type { SessionManifest } from '../../shared/src/protocol.ts'
import type { SealedFrameRef } from '../../shared/src/sealed-frame.ts'
import { SyncError } from '../../shared/src/wire.ts'
import { blobPath } from './blobs.ts'
import { DEFAULT_DATASET, blobRecord, bumpRevision, readAppendRequest, withTransaction, writeAppendRequest, type ServerDb } from './db.ts'
import { requireLease as requireResourceLease, SYNC_RESOURCE } from './leases.ts'
import { recordSessionEvent } from './session-history.ts'

/** 单个 append 请求体上限（万帧会话首次同步约 1.5 MB）。 */
export const MAX_APPEND_BODY_BYTES = 8 * 1024 * 1024

/** 会话的压缩状态。 */
export type SessionCompression = 'none' | 'zstd' | 'mixed'

interface SessionRow {
  readonly created_at: number
  readonly format_version: number
  readonly last_seq: number
  readonly frame_count: number
  readonly head_chain_hash: string
  readonly manifest_json: string
  readonly manifest_digest: string
  readonly revision: number
  readonly updated_at: number
  readonly deleted_at: number | null
  readonly purged_at: number | null
  readonly compression: string
  readonly stored_bytes: number
}

/** append 的入参。 */
export interface AppendInput {
  readonly sessionId: string
  readonly deviceId: string
  readonly clientId: string
  readonly baseIndex: number
  readonly baseChainHash: string | null
  readonly createdAt: number
  readonly formatVersion: number
  readonly frames: readonly SealedFrameRef[]
  readonly tailOpen?: boolean
  readonly safeThroughSeq?: number
  /** 根/worktree 的逻辑工作区 key；子代理继承。 */
  readonly workspaceKey?: string
  /** 子代理的父会话 id；根会话缺省。 */
  readonly parentSession?: string
  /** 会话来源；当前只有 `subagent`。 */
  readonly origin?: string
  /** 委托深度；根会话为 0。 */
  readonly delegationDepth?: number
  /** v2 客户端的幂等键；v1 不设置。 */
  readonly idempotencyKey?: string
}

/** append / delete 之后返回的会话摘要。 */
export interface SessionSummary {
  readonly sessionId: string
  readonly revision: number
  readonly batchCount: number
  readonly headChainHash: string
  readonly manifestDigest: string
  readonly lastSeq: number
  readonly updatedAt: number
  readonly deletedAt: number | null
  readonly compression: SessionCompression
  readonly storedBytes: number
}

const HASH = /^[0-9a-f]{64}$/u
const KEY_ID = /^[0-9a-f]{16}$/u

/** 单个批次最多引用的附件密文数；客户端按消息分批，留足合并多个事件的余量。 */
export const MAX_FRAME_ATTACHMENT_BLOBS = 256

/**
 * 校验一个封帧条目。
 * @param frame - 待检查的条目。
 * @param expectedIndex - 期望的下标。
 * @throws 字段非法时抛出 `bad-request`。
 */
function assertRef(frame: SealedFrameRef, expectedIndex: number): void {
  if (frame.index !== expectedIndex) throw new SyncError('bad-request', `帧下标应为 ${expectedIndex}，实际是 ${frame.index}`)
  if (!HASH.test(frame.chainHash) || !HASH.test(frame.blobSha256)) throw new SyncError('bad-request', `帧 ${expectedIndex} 的哈希非法`)
  if (!KEY_ID.test(frame.keyId)) throw new SyncError('bad-request', `帧 ${expectedIndex} 的 keyId 非法`)
  if (!Number.isSafeInteger(frame.bytes) || frame.bytes <= 0) throw new SyncError('bad-request', `帧 ${expectedIndex} 的字节数非法`)
  if (!Number.isSafeInteger(frame.sealedVersion) || frame.sealedVersion < 1) throw new SyncError('bad-request', `帧 ${expectedIndex} 的封帧版本非法`)
  if (frame.compression === undefined) {
    if (frame.sealedVersion !== 1 || frame.compressedHash !== undefined) {
      throw new SyncError('bad-request', `帧 ${expectedIndex} 缺少压缩元数据`)
    }
  } else {
    if (frame.compression !== 'zstd' || frame.sealedVersion < 2) {
      throw new SyncError('bad-request', `帧 ${expectedIndex} 的压缩元数据非法`)
    }
    if (typeof frame.compressedHash !== 'string' || !HASH.test(frame.compressedHash)) {
      throw new SyncError('bad-request', `帧 ${expectedIndex} 的 compressedHash 非法`)
    }
  }
  if (!Number.isSafeInteger(frame.seqFrom) || !Number.isSafeInteger(frame.seqTo)) throw new SyncError('bad-request', `帧 ${expectedIndex} 的 seq 非法`)
  if (frame.attachmentIndexSha256 !== undefined && !HASH.test(frame.attachmentIndexSha256)) {
    throw new SyncError('bad-request', `帧 ${expectedIndex} 的附件索引哈希非法`)
  }
  const attachments = frame.attachmentBlobs
  if (attachments !== undefined) {
    if (!Array.isArray(attachments) || attachments.length < 1 || attachments.length > MAX_FRAME_ATTACHMENT_BLOBS) {
      throw new SyncError('bad-request', `帧 ${expectedIndex} 的附件列表必须是 1–${MAX_FRAME_ATTACHMENT_BLOBS} 个哈希`)
    }
    const seen = new Set<string>()
    for (const sha of attachments) {
      if (typeof sha !== 'string' || !HASH.test(sha)) throw new SyncError('bad-request', `帧 ${expectedIndex} 的附件哈希非法`)
      if (seen.has(sha)) throw new SyncError('bad-request', `帧 ${expectedIndex} 的附件列表重复：${sha}`)
      seen.add(sha)
    }
  }
}

/**
 * 校验一个被引用的 blob 已上传且类别匹配。
 * @param db - 已打开的数据库。
 * @param dataDir - 数据目录。
 * @param sha256 - 内容地址。
 * @param kind - 期望的 blob 类别。
 * @param label - 报错时指向的引用。
 * @throws blob 不存在、未登记或类别不符时抛出 `bad-request`。
 */
function requireStoredBlob(
  db: ServerDb,
  dataDir: string,
  sha256: string,
  kind: 'attachment' | 'attachment-index',
  label: string,
): void {
  if (!existsSync(blobPath(dataDir, sha256))) throw new SyncError('bad-request', `${label} ${sha256} 尚未上传`)
  const record = blobRecord(db, sha256)
  if (record === undefined) throw new SyncError('bad-request', `${label} ${sha256} 没有登记`)
  if (record.kind !== kind) throw new SyncError('bad-request', `${label} ${sha256} 的类别是 ${record.kind}，应为 ${kind}`)
}

/**
 * 把封帧条目映射成链比较用的最小身份。
 * @param frames - 封帧条目。
 * @returns 链帧数组。
 */
function toChain(frames: readonly SealedFrameRef[]): ChainFrame[] {
  return frames.map((frame) => ({ index: frame.index, chainHash: frame.chainHash, seqFrom: frame.seqFrom, seqTo: frame.seqTo }))
}

/**
 * 读取会话行。
 * @param db - 已打开的数据库。
 * @param sessionId - 会话 id。
 * @returns 行或 undefined。
 */
function sessionRow(db: ServerDb, sessionId: string): SessionRow | undefined {
  return db.handle
    .prepare('SELECT created_at, format_version, last_seq, frame_count, head_chain_hash, manifest_json, manifest_digest, revision, updated_at, deleted_at, purged_at, compression, stored_bytes FROM sessions WHERE dataset = ? AND session_id = ?')
    .get(DEFAULT_DATASET, sessionId) as SessionRow | undefined
}

/**
 * 读取有效的重置闸门；过期记录顺手清掉。
 * @param db - 已打开的数据库。
 * @param sessionId - 会话 id。
 * @param now - 当前时间。
 * @returns 重置记录，或 undefined。
 */
function activeReset(db: ServerDb, sessionId: string, now: number): { device_id: string | null } | undefined {
  const row = db.handle
    .prepare('SELECT device_id, expires_at FROM session_resets WHERE dataset = ? AND session_id = ?')
    .get(DEFAULT_DATASET, sessionId) as { device_id: string | null; expires_at: number } | undefined
  if (row === undefined) return undefined
  if (row.expires_at <= now) {
    db.handle.prepare('DELETE FROM session_resets WHERE dataset = ? AND session_id = ?').run(DEFAULT_DATASET, sessionId)
    return undefined
  }
  return { device_id: row.device_id }
}

/**
 * 校验链并组装 manifest。
 * @param sessionId - 会话 id。
 * @param formatVersion - 格式代际。
 * @param createdAt - 创建时间。
 * @param updatedAt - 更新时间。
 * @param frames - 合并后的完整帧列表。
 * @returns manifest 与摘要。
 */
function manifestOf(
  sessionId: string,
  formatVersion: number,
  createdAt: number,
  updatedAt: number,
  frames: readonly SealedFrameRef[],
  tailOpen?: boolean,
  safeThroughSeq?: number,
  workspaceKey?: string,
  parentSession?: string,
  origin?: string,
  delegationDepth?: number,
): {
  manifest: SessionManifest
  digest: string
  headChainHash: string
} {
  assertChain(toChain(frames))
  const manifest = buildManifest({
    sessionId,
    formatVersion,
    createdAt,
    updatedAt,
    frames,
    ...tailOpen === undefined ? {} : { tailOpen },
    ...safeThroughSeq === undefined ? {} : { safeThroughSeq },
    ...workspaceKey === undefined ? {} : { workspaceKey },
    ...parentSession === undefined ? {} : { parentSession },
    ...origin === undefined ? {} : { origin },
    ...delegationDepth === undefined ? {} : { delegationDepth },
  })
  return { manifest, digest: manifestDigest(manifest), headChainHash: frames[frames.length - 1]!.chainHash }
}

/**
 * 把数据库里的压缩状态归一到有限集合。
 * @param value - 数据库值。
 * @returns 合法状态。
 */
function compressionOf(value: unknown): SessionCompression {
  return value === 'zstd' || value === 'mixed' ? value : 'none'
}

/**
 * 计算会话的压缩状态与密文总字节。
 * @param frames - 完整批次链。
 * @returns 聚合字段。
 */
function statsOf(frames: readonly SealedFrameRef[]): { compression: SessionCompression; storedBytes: number } {
  let compressed = 0
  let storedBytes = 0
  for (const frame of frames) {
    if (frame.compression === 'zstd') compressed += 1
    storedBytes += frame.bytes
  }
  return {
    compression: compressed === 0 ? 'none' : compressed === frames.length ? 'zstd' : 'mixed',
    storedBytes,
  }
}

/**
 * 计算 append 请求内容的稳定哈希，用于发现 Idempotency-Key 被复用于不同内容。
 * @param input - append 入参。
 * @returns 小写十六进制 SHA-256。
 */
function appendRequestHash(input: AppendInput): string {
  return sha256(stableStringify({
    sessionId: input.sessionId,
    baseIndex: input.baseIndex,
    baseChainHash: input.baseChainHash,
    createdAt: input.createdAt,
    formatVersion: input.formatVersion,
    frames: input.frames,
    tailOpen: input.tailOpen ?? null,
    safeThroughSeq: input.safeThroughSeq ?? null,
    workspaceKey: input.workspaceKey ?? null,
    parentSession: input.parentSession ?? null,
    origin: input.origin ?? null,
    delegationDepth: input.delegationDepth ?? null,
  }))
}

/**
 * 提交新帧（首次创建或前缀延续）。
 * @param db - 已打开的数据库。
 * @param dataDir - 数据目录（检查 blob 是否已上传）。
 * @param input - append 入参。
 * @param now - 当前时间。
 * @returns 会话摘要。
 * @throws 租约、前缀、生命周期或 blob 缺失时抛出对应错误。
 */
export function appendFrames(db: ServerDb, dataDir: string, input: AppendInput, now = Date.now()): SessionSummary {
  return withTransaction(db, () => {
    const reset = activeReset(db, input.sessionId, now)
    if (reset !== undefined && reset.device_id !== null && reset.device_id !== input.deviceId) {
      throw new SyncError('reset-pending', '该会话正在等待指定设备重建')
    }
    const idempotencyKey = input.idempotencyKey
    const requestHash = idempotencyKey === undefined ? undefined : appendRequestHash(input)
    if (idempotencyKey !== undefined && requestHash !== undefined) {
      // 幂等重放必须发生在租约检查之前：原始请求成功后，租约可能已经过期
      // 或已释放，但客户端仍应拿到同一个成功结果。
      const existing = readAppendRequest(db, input.deviceId, input.sessionId, idempotencyKey)
      if (existing !== undefined) {
        if (existing.requestHash !== requestHash) {
          throw new SyncError('conflict', 'Idempotency-Key 已用于不同的 append 请求')
        }
        return JSON.parse(existing.resultJson) as SessionSummary
      }
    }
    requireResourceLease(db, SYNC_RESOURCE, input.deviceId, input.clientId, now)
    const row = sessionRow(db, input.sessionId)
    let combined: SealedFrameRef[]
    let formatVersion = input.formatVersion
    let createdAt = input.createdAt
    let workspaceKey = input.workspaceKey
    let parentSession = input.parentSession
    let origin = input.origin
    let delegationDepth = input.delegationDepth

    if (row !== undefined && row.purged_at !== null) {
      throw new SyncError('gone', `会话 ${input.sessionId} 已移除并释放空间，需要由管理台重置后才能重建`)
    }
    if (row !== undefined && row.deleted_at !== null && row.created_at === input.createdAt) {
      throw new SyncError('gone', `会话 ${input.sessionId} 的这个生命周期已被删除`)
    }
    const replacingLifecycle = row !== undefined && row.deleted_at !== null && row.created_at !== input.createdAt
    if (row !== undefined && row.deleted_at === null && row.created_at !== input.createdAt) {
      throw new SyncError('conflict', `会话 ${input.sessionId} 已存在另一个生命周期（createdAt=${row.created_at}）`)
    }

    if (row === undefined || replacingLifecycle) {
      if (input.baseIndex !== -1 || input.baseChainHash !== null) throw new SyncError('conflict', '新会话必须从 baseIndex=-1 开始')
      if (input.frames.length === 0) throw new SyncError('bad-request', 'append 至少需要一帧')
      combined = [...input.frames]
    } else {
      const existing = JSON.parse(row.manifest_json) as SessionManifest
      formatVersion = existing.formatVersion
      createdAt = existing.createdAt
      if (workspaceKey !== undefined && existing.workspaceKey !== undefined && workspaceKey !== existing.workspaceKey) {
        throw new SyncError('conflict', 'append 的 workspaceKey 与已存 manifest 不一致')
      }
      if (workspaceKey === undefined && existing.workspaceKey !== undefined) workspaceKey = existing.workspaceKey
      if (workspaceKey !== undefined && existing.workspaceKey === undefined) {
        throw new SyncError('conflict', '已有会话缺少 workspaceKey，不能在后续 append 补写')
      }
      // 父链元数据同样一经写入不可变；后续 append 不携带时沿用已有值。
      if (parentSession !== undefined && existing.parentSession !== undefined && parentSession !== existing.parentSession) {
        throw new SyncError('conflict', 'append 的 parentSession 与已存 manifest 不一致')
      }
      if (origin !== undefined && existing.origin !== undefined && origin !== existing.origin) {
        throw new SyncError('conflict', 'append 的 origin 与已存 manifest 不一致')
      }
      if (delegationDepth !== undefined && existing.delegationDepth !== undefined
        && delegationDepth !== existing.delegationDepth) {
        throw new SyncError('conflict', 'append 的 delegationDepth 与已存 manifest 不一致')
      }
      if (parentSession === undefined) parentSession = existing.parentSession
      if (origin === undefined) origin = existing.origin
      if (delegationDepth === undefined) delegationDepth = existing.delegationDepth
      const start = input.baseIndex + 1
      if (start < 0 || start > existing.frames.length) throw new SyncError('diverged', `baseIndex=${input.baseIndex} 超出链长 ${existing.frames.length}`)
      if (start < existing.frames.length - 1) throw new SyncError('diverged', '只能追加或替换尾帧')
      if (input.baseIndex >= 0) {
        const base = existing.frames[input.baseIndex]
        if (base === undefined || base.chainHash !== input.baseChainHash) throw new SyncError('diverged', 'baseChainHash 与当前链不匹配')
      } else if (existing.frames.length !== 0) {
        throw new SyncError('diverged', 'baseIndex=-1 但会话已存在')
      }
      if (input.frames.length === 0) throw new SyncError('bad-request', 'append 至少需要一帧')
      combined = [...existing.frames.slice(0, start), ...input.frames]
    }

    // 新帧的 blob 必须已经上传；旧的尾帧被替换时也要求新 blob 存在。
    for (const frame of input.frames) {
      if (!existsSync(blobPath(dataDir, frame.blobSha256))) throw new SyncError('bad-request', `帧 ${frame.index} 的 blob 尚未上传`)
    }
    input.frames.forEach((frame, offset) => assertRef(frame, (row === undefined || replacingLifecycle ? 0 : input.baseIndex + 1) + offset))

    // 附件与索引同样是“先上传、再引用”：缺 blob 或类别不符都不能落库。
    for (const frame of input.frames) {
      if (frame.attachmentIndexSha256 !== undefined) {
        requireStoredBlob(db, dataDir, frame.attachmentIndexSha256, 'attachment-index', `帧 ${frame.index} 的附件索引`)
      }
      for (const sha of frame.attachmentBlobs ?? []) {
        requireStoredBlob(db, dataDir, sha, 'attachment', `帧 ${frame.index} 的附件`)
      }
    }

    const { manifest, digest, headChainHash } = manifestOf(
      input.sessionId,
      formatVersion,
      createdAt,
      now,
      combined,
      input.tailOpen,
      input.safeThroughSeq,
      workspaceKey,
      parentSession,
      origin,
      delegationDepth,
    )
    const revision = bumpRevision(db)
    const stats = statsOf(combined)
    db.handle
      .prepare(`INSERT INTO sessions (dataset, session_id, created_at, format_version, last_seq, frame_count, head_chain_hash, manifest_json, manifest_digest, revision, updated_at, deleted_at, purged_at, compression, stored_bytes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
                ON CONFLICT(dataset, session_id) DO UPDATE SET
                  created_at = excluded.created_at, format_version = excluded.format_version, last_seq = excluded.last_seq,
                  frame_count = excluded.frame_count, head_chain_hash = excluded.head_chain_hash,
                  manifest_json = excluded.manifest_json, manifest_digest = excluded.manifest_digest,
                  revision = excluded.revision, updated_at = excluded.updated_at, deleted_at = NULL, purged_at = NULL,
                  compression = excluded.compression, stored_bytes = excluded.stored_bytes`)
      .run(DEFAULT_DATASET, input.sessionId, createdAt, formatVersion, manifest.lastSeq, combined.length, headChainHash, JSON.stringify(manifest), digest, revision, now, stats.compression, stats.storedBytes)
    const summary: SessionSummary = {
      sessionId: input.sessionId,
      revision,
      batchCount: combined.length,
      headChainHash,
      manifestDigest: digest,
      lastSeq: manifest.lastSeq,
      updatedAt: now,
      deletedAt: null,
      compression: stats.compression,
      storedBytes: stats.storedBytes,
    }
    if (idempotencyKey !== undefined && requestHash !== undefined) {
      writeAppendRequest(
        db,
        input.deviceId,
        input.sessionId,
        idempotencyKey,
        requestHash,
        JSON.stringify(summary),
        now,
      )
    }
    if (reset !== undefined) {
      db.handle.prepare('DELETE FROM session_resets WHERE dataset = ? AND session_id = ?').run(DEFAULT_DATASET, input.sessionId)
    }
    const created = row === undefined || replacingLifecycle
    const oldSeq = created ? 0 : row.last_seq
    const oldBytes = created ? 0 : row.stored_bytes
    const tailReplaced = !created && input.baseIndex < row.frame_count - 1
    recordSessionEvent(db, {
      sessionId: input.sessionId,
      at: now,
      kind: created ? 'create' : 'append',
      deviceId: input.deviceId,
      actorKind: 'device',
      actorId: input.deviceId,
      events: tailReplaced ? 0 : Math.max(0, summary.lastSeq - oldSeq),
      bytes: Math.max(0, summary.storedBytes - oldBytes),
      seqFrom: input.frames[0]?.seqFrom ?? null,
      seqTo: input.frames[input.frames.length - 1]?.seqTo ?? null,
      batchCount: input.frames.length,
      lastSeq: summary.lastSeq,
      storedBytes: summary.storedBytes,
      detail: {
        createdAt,
        ...tailReplaced ? { tailReplaced: true } : {},
        ...workspaceKey === undefined ? {} : { workspaceKey },
      },
    })
    return summary
  })
}

/**
 * 给会话写墓碑。
 * @param db - 已打开的数据库。
 * @param sessionId - 会话 id。
 * @param deviceId - 调用设备（必须持有租约）。
 * @param createdAt - 生命周期标识，必须与存储的一致。
 * @param now - 当前时间。
 * @returns 会话摘要。
 * @throws 不存在、生命周期不符或已删除时抛出。
 */
export function deleteSession(db: ServerDb, sessionId: string, deviceId: string, clientId: string, createdAt: number, now = Date.now()): SessionSummary {
  return withTransaction(db, () => {
    requireResourceLease(db, SYNC_RESOURCE, deviceId, clientId, now)
    const row = sessionRow(db, sessionId)
    if (row === undefined) throw new SyncError('not-found', `没有会话 ${sessionId}`)
    if (row.created_at !== createdAt) throw new SyncError('conflict', 'createdAt 与当前生命周期不符')
    if (row.deleted_at !== null) throw new SyncError('gone', `会话 ${sessionId} 已删除`)
    const revision = bumpRevision(db)
    db.handle.prepare('UPDATE sessions SET deleted_at = ?, revision = ?, updated_at = ? WHERE dataset = ? AND session_id = ?').run(now, revision, now, DEFAULT_DATASET, sessionId)
    db.handle
      .prepare('INSERT OR REPLACE INTO tombstones (dataset, session_id, created_at, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?)')
      .run(DEFAULT_DATASET, sessionId, createdAt, now, deviceId)
    recordSessionEvent(db, {
      sessionId,
      at: now,
      kind: 'device-delete',
      deviceId,
      actorKind: 'device',
      actorId: deviceId,
      lastSeq: row.last_seq,
      storedBytes: row.stored_bytes,
      detail: { createdAt },
    })
    return {
      sessionId,
      revision,
      batchCount: row.frame_count,
      headChainHash: row.head_chain_hash,
      manifestDigest: row.manifest_digest,
      lastSeq: row.last_seq,
      updatedAt: now,
      deletedAt: now,
      compression: compressionOf(row.compression),
      storedBytes: row.stored_bytes,
    }
  })
}

/**
 * 读完整 manifest。
 * @param db - 已打开的数据库。
 * @param sessionId - 会话 id。
 * @returns manifest 与 revision，或 undefined。
 */
export function getManifest(db: ServerDb, sessionId: string): { manifest: SessionManifest; revision: number } | undefined {
  const row = sessionRow(db, sessionId)
  if (row === undefined) return undefined
  return { manifest: JSON.parse(row.manifest_json) as SessionManifest, revision: row.revision }
}

/**
 * 分页读帧引用。
 * @param db - 已打开的数据库。
 * @param sessionId - 会话 id。
 * @param from - 起始下标。
 * @param limit - 每页条数。
 * @returns 批次引用、总数与 revision，或 undefined。
 */
export function listBatches(db: ServerDb, sessionId: string, from: number, limit: number): { batches: SealedFrameRef[]; batchCount: number; revision: number } | undefined {
  const row = sessionRow(db, sessionId)
  if (row === undefined) return undefined
  const manifest = JSON.parse(row.manifest_json) as SessionManifest
  return { batches: manifest.frames.slice(from, from + limit), batchCount: manifest.frames.length, revision: row.revision }
}

/** v2 会话摘要；不包含 manifest 里的完整批次列表。 */
export interface V2SessionSummary {
  readonly sessionId: string
  readonly revision: number
  readonly formatVersion: number
  readonly createdAt: number
  readonly batchCount: number
  readonly lastSeq: number
  readonly headChainHash: string
  readonly manifestDigest: string
  /** manifest 里的 opaque workspaceKey；子代理或旧 manifest 为 null。 */
  readonly workspaceKey: string | null
  /** 已闭合到的事件序号；没有显式值时等于 lastSeq。 */
  readonly safeThroughSeq: number
  readonly tailOpen: boolean
  /** 子代理的父会话 id；根会话为 null。 */
  readonly parentSession: string | null
  /** 会话来源；根会话为 null。 */
  readonly origin: string | null
  /** 委托深度；未知为 null。 */
  readonly delegationDepth: number | null
  readonly updatedAt: number
  readonly deletedAt: number | null
  /** 删除来源：设备 id、admin:archive、admin:remove；未删除为 null。 */
  readonly deletedBy: string | null
  /** 帧/blob 被清理的时间；未清理为 null。 */
  readonly purgedAt: number | null
  /** 整个会话的压缩状态。 */
  readonly compression: SessionCompression
  /** 会话所有封帧的密文字节总和。 */
  readonly storedBytes: number
}

interface V2SummaryRow {
  readonly session_id: string
  readonly created_at: number
  readonly format_version: number
  readonly last_seq: number
  readonly frame_count: number
  readonly head_chain_hash: string
  readonly manifest_digest: string
  readonly revision: number
  readonly updated_at: number
  readonly deleted_at: number | null
  readonly purged_at: number | null
  readonly deleted_by: string | null
  readonly compression: string
  readonly stored_bytes: number
  readonly workspace_key: string | null
  readonly tail_open: number | null
  readonly safe_through_seq: number | null
  readonly parent_session: string | null
  readonly origin: string | null
  readonly delegation_depth: number | null
}

const V2_SUMMARY_SELECT = `s.session_id, s.created_at, s.format_version, s.last_seq, s.frame_count,
  s.head_chain_hash, s.manifest_digest, s.revision, s.updated_at, s.deleted_at,
  s.purged_at, s.compression, s.stored_bytes,
  (SELECT t.deleted_by FROM tombstones t
     WHERE t.dataset = s.dataset AND t.session_id = s.session_id AND t.created_at = s.created_at
     LIMIT 1) AS deleted_by,
  json_extract(s.manifest_json, '$.workspaceKey') AS workspace_key,
  json_extract(s.manifest_json, '$.tailOpen') AS tail_open,
  json_extract(s.manifest_json, '$.safeThroughSeq') AS safe_through_seq,
  json_extract(s.manifest_json, '$.parentSession') AS parent_session,
  json_extract(s.manifest_json, '$.origin') AS origin,
  json_extract(s.manifest_json, '$.delegationDepth') AS delegation_depth`

/**
 * 把数据库行映射成 v2 摘要。
 * @param row - 查询结果。
 * @returns v2 摘要。
 */
function mapV2Summary(row: V2SummaryRow): V2SessionSummary {
  const safe = typeof row.safe_through_seq === 'number' && Number.isSafeInteger(row.safe_through_seq)
    ? row.safe_through_seq
    : row.last_seq
  return {
    sessionId: row.session_id,
    revision: row.revision,
    formatVersion: row.format_version,
    createdAt: row.created_at,
    batchCount: row.frame_count,
    lastSeq: row.last_seq,
    headChainHash: row.head_chain_hash,
    manifestDigest: row.manifest_digest,
    workspaceKey: typeof row.workspace_key === 'string' && row.workspace_key !== '' ? row.workspace_key : null,
    safeThroughSeq: safe,
    tailOpen: Number(row.tail_open) === 1,
    parentSession: typeof row.parent_session === 'string' && row.parent_session !== '' ? row.parent_session : null,
    origin: typeof row.origin === 'string' && row.origin !== '' ? row.origin : null,
    delegationDepth: typeof row.delegation_depth === 'number' && Number.isSafeInteger(row.delegation_depth)
      ? row.delegation_depth
      : null,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by,
    purgedAt: row.purged_at,
    compression: compressionOf(row.compression),
    storedBytes: Number.isSafeInteger(row.stored_bytes) ? row.stored_bytes : 0,
  }
}

/**
 * 列出 v2 全量会话快照（只含未删除会话）。
 *
 * 用 `session_id` 做 keyset 分页，避免用全局 revision 当页游标；这与 v1 的
 * change feed 无关，v1 行为保持不变。
 * @param db - 已打开的数据库。
 * @param after - 上一页最后一个 sessionId；第一页为 undefined。
 * @param limit - 本页最多返回条数。
 * @returns 摘要与下一页游标。
 */
export function listV2Sessions(
  db: ServerDb,
  after: string | undefined,
  limit: number,
  includeDeleted = false,
): { sessions: V2SessionSummary[]; nextSessionId: string | null } {
  const rows = db.handle
    .prepare(`SELECT ${V2_SUMMARY_SELECT}
              FROM sessions s
              WHERE s.dataset = ? AND (? = 1 OR s.deleted_at IS NULL) AND s.session_id > ?
              ORDER BY s.session_id ASC LIMIT ?`)
    .all(DEFAULT_DATASET, includeDeleted ? 1 : 0, after ?? '', limit + 1) as unknown as V2SummaryRow[]
  const visible = rows.slice(0, limit)
  const last = visible[visible.length - 1]
  return {
    sessions: visible.map(mapV2Summary),
    nextSessionId: rows.length > limit && last !== undefined ? last.session_id : null,
  }
}

/**
 * 读单个 v2 会话摘要。
 * @param db - 已打开的数据库。
 * @param sessionId - 会话 id。
 * @returns 摘要，或 undefined。
 */
export function getV2SessionSummary(db: ServerDb, sessionId: string): V2SessionSummary | undefined {
  const row = db.handle
    .prepare(`SELECT ${V2_SUMMARY_SELECT}
              FROM sessions s
              WHERE s.dataset = ? AND s.session_id = ?`)
    .get(DEFAULT_DATASET, sessionId) as unknown as V2SummaryRow | undefined
  return row === undefined ? undefined : mapV2Summary(row)
}

/**
 * 分页读 v2 批次引用，并带上 manifest 摘要供条件请求校验。
 * @param db - 已打开的数据库。
 * @param sessionId - 会话 id。
 * @param from - 起始下标。
 * @param limit - 每页条数。
 * @returns 批次引用、总数、revision 与 manifestDigest，或 undefined。
 */
export function listV2Batches(
  db: ServerDb,
  sessionId: string,
  from: number,
  limit: number,
): { batches: SealedFrameRef[]; batchCount: number; revision: number; manifestDigest: string } | undefined {
  const row = sessionRow(db, sessionId)
  if (row === undefined) return undefined
  const manifest = JSON.parse(row.manifest_json) as SessionManifest
  return {
    batches: manifest.frames.slice(from, from + limit),
    batchCount: manifest.frames.length,
    revision: row.revision,
    manifestDigest: row.manifest_digest,
  }
}

/** 批量 manifest 单次请求最多查询的会话数。 */
export const MAX_BATCH_MANIFEST_ITEMS = 64

/** 批量 manifest 每项的默认/最大帧引用条数。 */
export const DEFAULT_BATCH_MANIFEST_LIMIT = 64
export const MAX_BATCH_MANIFEST_LIMIT = 256

/** 单次批量 manifest 响应最多返回的帧引用总数。 */
export const MAX_BATCH_MANIFEST_BATCHES = 256

/** 批量 manifest 的单项请求。 */
export interface BatchManifestRequestItem {
  readonly sessionId: string
  readonly from: number
  readonly limit: number
  readonly expectedManifestDigest?: string
}

/** 批量 manifest 的单项结果状态。 */
export type BatchManifestItemStatus = 'ok' | 'missing' | 'conflict' | 'deferred'

/** 批量 manifest 的单项结果。 */
export interface BatchManifestItemResult {
  readonly sessionId: string
  readonly status: BatchManifestItemStatus
  readonly from: number
  readonly limit: number
  readonly batches: readonly SealedFrameRef[]
  readonly hasMore: boolean
  readonly nextFrom: number | null
  readonly summary?: V2SessionSummary
  readonly batchCount?: number
  readonly revision?: number
  readonly manifestDigest?: string
  readonly error?: { readonly code: 'conflict'; readonly message: string }
}

/** 一次批量 manifest 响应的 value。 */
export interface BatchManifestPage {
  readonly items: readonly BatchManifestItemResult[]
  readonly returnedBatches: number
}

/**
 * 批量读取多个会话的摘要与批次引用页。
 *
 * 每项只返回引用，不返回 blob。单次响应受总帧引用预算限制；
 * 预算用完后的项返回 `deferred`，客户端应从该项的 `from` 重试。
 * @param db - 已打开的数据库。
 * @param items - 已校验的批量请求项。
 * @returns 按请求顺序排列的逐项结果。
 */
export function getBatchManifests(db: ServerDb, items: readonly BatchManifestRequestItem[]): BatchManifestPage {
  if (items.length === 0) return { items: [], returnedBatches: 0 }
  const sessionIds = [...new Set(items.map((item) => item.sessionId))]
  const placeholders = sessionIds.map(() => '?').join(', ')
  const rows = db.handle
    .prepare(`SELECT ${V2_SUMMARY_SELECT}, s.manifest_json AS manifest_json
              FROM sessions s
              WHERE s.dataset = ? AND s.session_id IN (${placeholders})`)
    .all(DEFAULT_DATASET, ...sessionIds) as unknown as Array<V2SummaryRow & { readonly manifest_json: string }>
  const bySessionId = new Map(rows.map((row) => [row.session_id, row]))
  let remainingBatches = MAX_BATCH_MANIFEST_BATCHES
  let returnedBatches = 0
  const results: BatchManifestItemResult[] = []

  for (const item of items) {
    const row = bySessionId.get(item.sessionId)
    const base = { sessionId: item.sessionId, from: item.from, limit: item.limit }
    if (row === undefined) {
      results.push({ ...base, status: 'missing', batches: [], hasMore: false, nextFrom: null })
      continue
    }
    const summary = mapV2Summary(row)
    const manifest = JSON.parse(row.manifest_json) as SessionManifest
    const withSummary = {
      ...base,
      summary,
      batchCount: manifest.frames.length,
      revision: summary.revision,
      manifestDigest: summary.manifestDigest,
    }
    if (item.expectedManifestDigest !== undefined && item.expectedManifestDigest !== summary.manifestDigest) {
      results.push({
        ...withSummary,
        status: 'conflict',
        batches: [],
        hasMore: false,
        nextFrom: null,
        error: { code: 'conflict', message: 'manifest 已变化，请重新读取摘要' },
      })
      continue
    }
    if (remainingBatches <= 0) {
      results.push({ ...withSummary, status: 'deferred', batches: [], hasMore: true, nextFrom: item.from })
      continue
    }
    const take = Math.min(item.limit, remainingBatches)
    const batches = manifest.frames.slice(item.from, item.from + take)
    remainingBatches -= batches.length
    returnedBatches += batches.length
    const next = item.from + batches.length
    const hasMore = next < manifest.frames.length
    results.push({
      ...withSummary,
      status: 'ok',
      batches,
      hasMore,
      nextFrom: hasMore ? next : null,
    })
  }
  return { items: results, returnedBatches }
}

/**
 * 管理台用的会话行。
 */
export interface AdminSession {
  readonly sessionId: string
  readonly createdAt: number
  readonly formatVersion: number
  readonly batchCount: number
  readonly lastSeq: number
  readonly headChainHash: string
  readonly revision: number
  readonly updatedAt: number
  readonly deletedAt: number | null
  /** 删除来源：设备 id、admin:archive、admin:remove；未删除为 null。 */
  readonly deletedBy: string | null
  /** 帧/blob 被清理的时间；未清理为 null。 */
  readonly purgedAt: number | null
  /** 重置发生时间；没有重置为 null。 */
  readonly resetAt: number | null
  /** 重置后等待重建的指定设备；没有重置为 null。 */
  readonly resetDeviceId: string | null
  /** 重置闸门的过期时间；没有重置为 null。 */
  readonly resetExpiresAt: number | null
  /** 该会话所有封帧的密文字节总和。 */
  readonly storedBytes: number
  /** manifest 里的 opaque workspaceKey；子代理或旧 manifest 为 null。 */
  readonly workspaceKey: string | null
}

/**
 * 列出管理台用的会话元数据。
 * @param db - 已打开的数据库。
 * @param limit - 最大条数。
 * @returns 按更新时间倒序的会话。
 */
export function adminSessions(db: ServerDb, limit = 500): AdminSession[] {
  const rows = db.handle
    .prepare(`SELECT * FROM (
                SELECT s.session_id, s.created_at, s.format_version, s.frame_count, s.last_seq, s.head_chain_hash,
                       s.revision, s.updated_at, s.deleted_at, s.purged_at, s.stored_bytes,
                       t.deleted_by, r.device_id AS reset_device_id, r.expires_at AS reset_expires_at, r.reset_at,
                       COALESCE(json_extract(s.manifest_json, '$.workspaceKey'), r.workspace_key) AS workspace_key
                FROM sessions s
                LEFT JOIN tombstones t
                  ON t.dataset = s.dataset AND t.session_id = s.session_id AND t.created_at = s.created_at
                LEFT JOIN session_resets r
                  ON r.dataset = s.dataset AND r.session_id = s.session_id
                WHERE s.dataset = ?
                UNION ALL
                SELECT r.session_id, r.created_at, 0, 0, 0, '', 0, r.reset_at, NULL, NULL, 0,
                       NULL, r.device_id, r.expires_at, r.reset_at, r.workspace_key
                FROM session_resets r
                WHERE r.dataset = ? AND NOT EXISTS (
                  SELECT 1 FROM sessions s WHERE s.dataset = r.dataset AND s.session_id = r.session_id
                )
              )
              ORDER BY updated_at DESC LIMIT ?`)
    .all(DEFAULT_DATASET, DEFAULT_DATASET, limit) as unknown as Array<{
      session_id: string
      created_at: number
      format_version: number
      frame_count: number
      last_seq: number
      head_chain_hash: string
      revision: number
      updated_at: number
      deleted_at: number | null
      purged_at: number | null
      stored_bytes: number
      deleted_by: string | null
      reset_device_id: string | null
      reset_expires_at: number | null
      reset_at: number | null
      workspace_key: string | null
    }>
  return rows.map((row) => ({
    sessionId: row.session_id,
    createdAt: row.created_at,
    formatVersion: row.format_version,
    batchCount: row.frame_count,
    lastSeq: row.last_seq,
    headChainHash: row.head_chain_hash,
    revision: row.revision,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by,
    purgedAt: row.purged_at,
    resetAt: row.reset_at,
    resetDeviceId: row.reset_device_id,
    resetExpiresAt: row.reset_expires_at,
    storedBytes: row.stored_bytes,
    workspaceKey: row.workspace_key === null ? null : String(row.workspace_key),
  }))
}

/**
 * 统计会话总数与已删除数。
 * @param db - 已打开的数据库。
 * @returns 计数。
 */
export function sessionCounts(db: ServerDb): { total: number; deleted: number } {
  const row = db.handle
    .prepare('SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END), 0) AS deleted FROM sessions WHERE dataset = ?')
    .get(DEFAULT_DATASET) as { total?: number; deleted?: number } | undefined
  return { total: Number(row?.total ?? 0), deleted: Number(row?.deleted ?? 0) }
}

/** cursor 返回的会话摘要已移除：服务端不再提供变更流。 */
