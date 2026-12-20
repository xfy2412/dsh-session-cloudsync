import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readPullJournal, writePullJournal, STATE_VERSION } from '../src/state.ts'

test('状态文件：缺失/损坏返回空状态，写入可读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sync-state-'))
  const file = join(dir, 'state.json')
  assert.deepEqual(readPullJournal(file), { version: STATE_VERSION, revision: 0 })

  writePullJournal(file, { version: STATE_VERSION, revision: 42 })
  assert.deepEqual(readPullJournal(file), { version: STATE_VERSION, revision: 42 })

  writeFileSync(file, '{broken')
  assert.deepEqual(readPullJournal(file), { version: STATE_VERSION, revision: 0 })

  writePullJournal(file, {
    version: STATE_VERSION,
    revision: 7,
    pending: { sessionId: 'session-x', targetSeq: 10, at: 123 },
    cwdPending: ['session-y'],
    blocked: [{ sessionId: 'session-z', kind: 'diverged', message: 'old divergence', at: 456, createdAt: 10, formatVersion: 4 }],
    blockedDecisions: [{ sessionId: 'session-z', action: 'ignore', message: 'old divergence', at: 789, createdAt: 10, formatVersion: 4 }],
  })
  assert.deepEqual(readPullJournal(file), {
    version: STATE_VERSION,
    revision: 7,
    pending: { sessionId: 'session-x', targetSeq: 10, at: 123 },
    cwdPending: ['session-y'],
    blocked: [{ sessionId: 'session-z', kind: 'diverged', message: 'old divergence', at: 456, createdAt: 10, formatVersion: 4 }],
    blockedDecisions: [{ sessionId: 'session-z', action: 'ignore', message: 'old divergence', at: 789, createdAt: 10, formatVersion: 4 }],
  })
  assert.ok(readFileSync(file, 'utf8').endsWith('\n'))
})

test('状态文件：receipt v2 的验证锚点可往返，旧 receipt 仍按 v1 读取', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sync-state-v2-'))
  const file = join(dir, 'state.json')
  writePullJournal(file, {
    version: STATE_VERSION,
    revision: 3,
    receipts: {
      'session-v2': {
        sessionId: 'session-v2',
        receiptVersion: 2,
        verifiedThroughSeq: 7,
        verifiedThroughBatchIndex: 2,
        remoteBatchCount: 3,
        remoteAttachmentCount: 58,
        localEventCount: 8,
        localLastSeq: 7,
        remoteLastSeq: 7,
        remoteHeadChainHash: 'a'.repeat(64),
        formatVersion: 4,
        checkedAt: 99,
      },
      'session-v1': {
        sessionId: 'session-v1',
        localEventCount: 1,
        localLastSeq: 0,
        remoteLastSeq: 0,
        remoteHeadChainHash: 'b'.repeat(64),
        formatVersion: 4,
        checkedAt: 98,
      },
    },
  })
  const journal = readPullJournal(file)
  assert.equal(journal.receipts?.['session-v2']?.receiptVersion, 2)
  assert.equal(journal.receipts?.['session-v2']?.verifiedThroughBatchIndex, 2)
  assert.equal(journal.receipts?.['session-v2']?.remoteBatchCount, 3)
  assert.equal(journal.receipts?.['session-v2']?.remoteAttachmentCount, 58)
  assert.equal(journal.receipts?.['session-v1']?.receiptVersion, undefined)
})
