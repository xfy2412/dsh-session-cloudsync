import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planSync } from '../src/sync-plan.ts'
import { buildPullReceipt, buildPushReceipt } from '../src/receipts.ts'

const localHeader = { id: 'root', createdAt: 1, version: 4, cwd: 'D:/work' }

test('回执：push 补 marker 后使用实际本地大小，下一轮不产生幽灵上传', () => {
  const hash = 'b'.repeat(64)
  const remote = { sessionId: 'root', createdAt: 1, formatVersion: 4, lastSeq: 5, headChainHash: hash }
  const local = { header: localHeader, revision: 'rev-after-marker', sizeBytes: 160 }
  const receipt = buildPushReceipt({
    sessionId: 'root',
    local,
    formatVersion: 4,
    lastSeq: 5,
    headChainHash: hash,
    receiptCheckpoint: { verifiedThroughSeq: 5, verifiedThroughBatchIndex: 1, remoteBatchCount: 2 },
    checkedAt: 1,
  })
  assert.equal(receipt.localRevision, 'rev-after-marker')
  assert.equal(receipt.localSizeBytes, 160)
  assert.equal(receipt.localLastSeq, 5)
  assert.equal(receipt.remoteLastSeq, 5)

  const fresh = planSync({
    local: [local], remote: [remote], selectedRoots: ['root'], includeSubagents: false,
    receipts: { root: receipt },
  })
  assert.equal(fresh.entries[0].action, 'none')
  assert.equal(fresh.entries[0].reason, 'up-to-date')

  // 回归形态：回执沿用规划期（补 marker 前）的旧本地快照。
  const stale = buildPushReceipt({
    sessionId: 'root',
    local: { revision: 'rev-before-marker', sizeBytes: 100 },
    formatVersion: 4,
    lastSeq: 5,
    headChainHash: hash,
    checkedAt: 1,
  })
  const ghost = planSync({
    local: [local], remote: [remote], selectedRoots: ['root'], includeSubagents: false,
    receipts: { root: stale },
  })
  assert.equal(ghost.entries[0].action, 'push')
  assert.equal(ghost.entries[0].reason, 'local-ahead')
  assert.equal(ghost.entries[0].localLastSeq, ghost.entries[0].remoteLastSeq)
})

test('回执：pull 使用执行时实际远端位置，下一轮不产生幻影下载', () => {
  const oldHead = 'a'.repeat(64)
  const newHead = 'c'.repeat(64)
  const local = { header: localHeader, revision: 'rev-after-pull', sizeBytes: 220 }
  const newRemote = { sessionId: 'root', createdAt: 1, formatVersion: 4, lastSeq: 7, headChainHash: newHead }
  const fresh = buildPullReceipt({
    sessionId: 'root',
    local,
    lastSeq: 7,
    remoteLastSeq: 7,
    headChainHash: newHead,
    formatVersion: 4,
    checkedAt: 1,
  })
  assert.equal(fresh.localLastSeq, 7)
  assert.equal(fresh.remoteLastSeq, 7)
  assert.equal(fresh.remoteHeadChainHash, newHead)
  const upToDate = planSync({
    local: [local], remote: [newRemote], selectedRoots: ['root'], includeSubagents: false,
    receipts: { root: fresh },
  })
  assert.equal(upToDate.entries[0].action, 'none')
  assert.equal(upToDate.entries[0].reason, 'up-to-date')

  // 回归形态：拉取实际读到远端 7，但回执仍用规划时的远端 5。
  const stale = buildPullReceipt({
    sessionId: 'root',
    local,
    lastSeq: 5,
    remoteLastSeq: 5,
    headChainHash: oldHead,
    formatVersion: 4,
    checkedAt: 1,
  })
  const phantom = planSync({
    local: [local], remote: [newRemote], selectedRoots: ['root'], includeSubagents: false,
    receipts: { root: stale },
  })
  assert.equal(phantom.entries[0].action, 'pull')
  assert.equal(phantom.entries[0].reason, 'remote-ahead')
})
