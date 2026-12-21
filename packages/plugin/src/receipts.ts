/**
 * 同步完成后的回执构造器。
 *
 * 回执必须在任务执行完毕后用“实际落到的位置”生成，不能复用规划阶段的
 * 本地/远端快照：push 可能在本地补 end-seed marker，pull 可能在队列等待
 * 期间读到更新的远端。
 *
 * @module dsh-session-cloudsync/receipts
 */
import type { SyncReceipt } from './sync-plan.ts'

/** 任务结束时的本地快照字段。 */
export interface ReceiptLocalSnapshot {
  readonly revision?: string
  readonly sizeBytes?: number
  readonly eventCount?: number
}

/** receipt v2 的已验证批次位置。 */
export interface ReceiptCheckpointFields {
  readonly verifiedThroughSeq: number
  readonly verifiedThroughBatchIndex: number
  readonly remoteBatchCount: number
}

/** push 完成后生成回执的输入。 */
export interface PushReceiptInput {
  readonly sessionId: string
  readonly local: ReceiptLocalSnapshot
  readonly formatVersion: number
  readonly lastSeq: number
  readonly headChainHash?: string
  readonly receiptCheckpoint?: ReceiptCheckpointFields
  readonly remoteAttachmentCount?: number
  readonly checkedAt: number
}

/**
 * 按 push 实际完成的位置生成回执。
 *
 * `local` 必须取 push 结束后的 stat，而不是规划快照；`lastSeq` 必须取
 * SessionSyncReport.lastSeq（含补 marker 后的事件序号）。
 * @param input - 实际本地状态与推送报告。
 * @returns 新的同步回执。
 */
export function buildPushReceipt(input: PushReceiptInput): SyncReceipt {
  const { local, ...rest } = input
  return {
    sessionId: rest.sessionId,
    ...local.revision === undefined ? {} : { localRevision: local.revision },
    ...local.sizeBytes === undefined ? {} : { localSizeBytes: local.sizeBytes },
    localEventCount: local.eventCount ?? Math.max(0, rest.lastSeq + 1),
    localLastSeq: rest.lastSeq,
    remoteLastSeq: rest.lastSeq,
    remoteHeadChainHash: rest.headChainHash ?? '',
    formatVersion: rest.formatVersion,
    checkedAt: rest.checkedAt,
    ...rest.receiptCheckpoint === undefined ? {} : {
      receiptVersion: 2 as const,
      verifiedThroughSeq: rest.receiptCheckpoint.verifiedThroughSeq,
      verifiedThroughBatchIndex: rest.receiptCheckpoint.verifiedThroughBatchIndex,
      remoteBatchCount: rest.receiptCheckpoint.remoteBatchCount,
    },
    ...rest.remoteAttachmentCount === undefined ? {} : { remoteAttachmentCount: rest.remoteAttachmentCount },
  }
}

/** pull 完成后生成回执的输入。 */
export interface PullReceiptInput {
  readonly sessionId: string
  readonly local: ReceiptLocalSnapshot
  readonly lastSeq: number
  readonly remoteLastSeq: number
  readonly headChainHash: string
  readonly formatVersion: number
  readonly receiptCheckpoint?: ReceiptCheckpointFields
  readonly checkedAt: number
}

/**
 * 按 pull 执行时实际使用的远端位置和本地落盘结果生成回执。
 * @param input - 实际拉取结果。
 * @returns 新的同步回执。
 */
export function buildPullReceipt(input: PullReceiptInput): SyncReceipt {
  const { local, ...rest } = input
  return {
    sessionId: rest.sessionId,
    ...local.revision === undefined ? {} : { localRevision: local.revision },
    ...local.sizeBytes === undefined ? {} : { localSizeBytes: local.sizeBytes },
    localEventCount: local.eventCount ?? Math.max(0, rest.lastSeq + 1),
    localLastSeq: rest.lastSeq,
    remoteLastSeq: rest.remoteLastSeq,
    remoteHeadChainHash: rest.headChainHash,
    formatVersion: rest.formatVersion,
    checkedAt: rest.checkedAt,
    ...rest.receiptCheckpoint === undefined ? {} : {
      receiptVersion: 2 as const,
      verifiedThroughSeq: rest.receiptCheckpoint.verifiedThroughSeq,
      verifiedThroughBatchIndex: rest.receiptCheckpoint.verifiedThroughBatchIndex,
      remoteBatchCount: rest.receiptCheckpoint.remoteBatchCount,
    },
  }
}
