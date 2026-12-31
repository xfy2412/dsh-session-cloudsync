
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { createDevice } from '../src/http.ts'
import { openDatabase } from '../src/db.ts'
import { createTempHome } from '../../../tests/helpers/tmp-home.mjs'

import { listenServer } from './listen.mjs'

const HEX64 = '0'.repeat(64)

/**
 * 调用一个服务端 JSON 接口。
 * @param base - 基地址。
 * @param path - 路径。
 * @param options - token、方法、请求头和 JSON 请求体。
 * @returns 状态码与 JSON 响应体。
 */
async function call(base, path, options = {}) {
  const headers = { ...options.headers }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`
  const body = options.body === undefined
    ? undefined
    : typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  if (options.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  const response = await fetch(`${base}${path}`, { method: options.method ?? 'GET', headers, body })
  const text = await response.text()
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) }
}

/**
 * 生成稳定的 64 位摘要。
 * @param value - 输入文本。
 * @returns 十六进制摘要。
 */
function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * 构造一组最小 sealed-frame 引用。
 * @param sessionId - 会话 id。
 * @param count - 帧数量。
 * @returns 帧引用。
 */
function framesOf(sessionId, count) {
  return Array.from({ length: count }, (_, index) => ({
    index,
    chainHash: digest(`${sessionId}:chain:${index}`),
    blobSha256: digest(`${sessionId}:blob:${index}`),
    bytes: 32 + index,
    sealedVersion: 1,
    keyId: 'a'.repeat(16),
    seqFrom: index,
    seqTo: index,
  }))
}

/**
 * 直接写入一条会话行，避免测试依赖完整封帧上传流程。
 * @param db - 已打开的数据库。
 * @param sessionId - 会话 id。
 * @param frameCount - 帧数量。
 * @returns 写入的 manifestDigest。
 */
function insertSession(db, sessionId, frameCount) {
  const frames = framesOf(sessionId, frameCount)
  const manifestDigest = digest(`${sessionId}:manifest`)
  const manifest = {
    sessionId,
    formatVersion: 4,
    createdAt: 1,
    lastSeq: frameCount - 1,
    frames,
    updatedAt: 1,
  }
  db.handle.prepare(`INSERT INTO sessions
    (dataset, session_id, created_at, format_version, last_seq, frame_count,
     head_chain_hash, manifest_json, manifest_digest, revision, updated_at, deleted_at)
    VALUES ('default', ?, 1, 4, ?, ?, ?, ?, ?, 1, 1, NULL)`)
    .run(
      sessionId,
      frameCount - 1,
      frames.length,
      frames.at(-1)?.chainHash ?? HEX64,
      JSON.stringify(manifest),
      manifestDigest,
    )
  return manifestDigest
}

test('v2 批量 manifest：摘要/批次页、缺失、冲突与请求校验', async () => {
  const temp = createTempHome('server-v2-batch-manifests')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'batch-manifests')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      insertSession(db, 'session-a', 3)
      const digestB = insertSession(db, 'session-b', 2)

      const health = await call(base, '/health')
      assert.equal(health.status, 200)
      assert.ok(health.body.server.capabilities.includes('batch-manifests'))
      assert.equal(health.body.server.limits.batchManifestItems, 64)
      assert.equal(health.body.server.limits.batchManifestBatches, 256)

      const denied = await call(base, '/v2/sessions/manifests', {
        method: 'POST',
        body: { items: [{ sessionId: 'session-a' }] },
      })
      assert.equal(denied.status, 401)

      const response = await call(base, '/v2/sessions/manifests', {
        method: 'POST',
        token: device.token,
        body: {
          items: [
            { sessionId: 'session-a', from: 1, limit: 1 },
            { sessionId: 'missing-session' },
            { sessionId: 'session-b', expectedManifestDigest: digestB },
            { sessionId: 'session-a', from: 0, limit: 2, expectedManifestDigest: 'f'.repeat(64) },
          ],
        },
      })
      assert.equal(response.status, 200)
      const value = response.body.value
      assert.equal(value.returnedBatches, 3)
      assert.equal(value.items.length, 4)

      const page = value.items[0]
      assert.equal(page.status, 'ok')
      assert.equal(page.sessionId, 'session-a')
      assert.equal(page.from, 1)
      assert.equal(page.limit, 1)
      assert.equal(page.summary.sessionId, 'session-a')
      assert.equal(page.summary.batchCount, 3)
      assert.equal(page.batches.length, 1)
      assert.equal(page.batches[0].index, 1)
      assert.equal(page.batchCount, 3)
      assert.equal(page.nextFrom, 2)
      assert.equal(page.hasMore, true)
      assert.equal(Object.hasOwn(page.batches[0], 'blob'), false)

      assert.equal(value.items[1].status, 'missing')
      assert.equal(value.items[1].sessionId, 'missing-session')
      assert.deepEqual(value.items[1].batches, [])
      assert.equal(value.items[1].nextFrom, null)

      const b = value.items[2]
      assert.equal(b.status, 'ok')
      assert.equal(b.batches.length, 2)
      assert.equal(b.hasMore, false)
      assert.equal(b.nextFrom, null)
      assert.equal(b.summary.manifestDigest, digestB)

      const conflict = value.items[3]
      assert.equal(conflict.status, 'conflict')
      assert.equal(conflict.error.code, 'conflict')
      assert.equal(conflict.summary.sessionId, 'session-a')
      assert.deepEqual(conflict.batches, [])
      assert.equal(conflict.hasMore, false)

      const empty = await call(base, '/v2/sessions/manifests', {
        method: 'POST', token: device.token, body: { items: [] },
      })
      assert.equal(empty.status, 400)
      const tooMany = await call(base, '/v2/sessions/manifests', {
        method: 'POST',
        token: device.token,
        body: { items: Array.from({ length: 65 }, () => ({ sessionId: 'session-a' })) },
      })
      assert.equal(tooMany.status, 400)
      const badLimit = await call(base, '/v2/sessions/manifests', {
        method: 'POST',
        token: device.token,
        body: { items: [{ sessionId: 'session-a', limit: 0 }] },
      })
      assert.equal(badLimit.status, 400)
      const badDigest = await call(base, '/v2/sessions/manifests', {
        method: 'POST',
        token: device.token,
        body: { items: [{ sessionId: 'session-a', expectedManifestDigest: 'nope' }] },
      })
      assert.equal(badDigest.status, 400)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('v2 批量 manifest：默认分页与总帧引用预算', async () => {
  const temp = createTempHome('server-v2-batch-manifests-budget')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'batch-manifests-budget')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      insertSession(db, 'session-long', 130)
      const defaultPage = await call(base, '/v2/sessions/manifests', {
        method: 'POST',
        token: device.token,
        body: { items: [{ sessionId: 'session-long' }] },
      })
      assert.equal(defaultPage.status, 200)
      const defaultItem = defaultPage.body.value.items[0]
      assert.equal(defaultItem.status, 'ok')
      assert.equal(defaultItem.batches.length, 64)
      assert.equal(defaultItem.nextFrom, 64)
      assert.equal(defaultItem.hasMore, true)

      for (let index = 0; index < 4; index += 1) insertSession(db, `session-budget-${index}`, 100)
      const response = await call(base, '/v2/sessions/manifests', {
        method: 'POST',
        token: device.token,
        body: {
          items: Array.from({ length: 5 }, (_, index) => ({
            sessionId: `session-budget-${index < 4 ? index : 0}`,
            limit: 100,
          })),
        },
      })
      assert.equal(response.status, 200)
      const value = response.body.value
      assert.equal(value.returnedBatches, 256)
      assert.deepEqual(value.items.map((item) => item.status), ['ok', 'ok', 'ok', 'deferred', 'deferred'])
      assert.equal(value.items[0].batches.length, 100)
      assert.equal(value.items[0].hasMore, false)
      assert.equal(value.items[0].nextFrom, null)
      assert.equal(value.items[1].batches.length, 100)
      assert.equal(value.items[1].hasMore, false)
      assert.equal(value.items[2].batches.length, 56)
      assert.equal(value.items[2].nextFrom, 56)
      assert.equal(value.items[2].hasMore, true)
      assert.equal(value.items[3].batches.length, 0)
      assert.equal(value.items[3].nextFrom, 0)
      assert.equal(value.items[3].hasMore, true)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})
