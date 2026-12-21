import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDevice, SERVER_VERSION } from '../../server/src/http.ts'
import { PROTOCOL_VERSION } from '../../shared/src/protocol.ts'
import { openDatabase } from '../../server/src/db.ts'
import { listenServer } from '../../server/tests/listen.mjs'
import { createTempHome } from '../../../tests/helpers/tmp-home.mjs'
import {
  classifySyncError,
  correctCwd,
  healthCapabilities,
  probeServer,
  pullSessionTask,
  readRemoteSessionMeta,
  readRemoteSessionMetas,
  syncOnce as syncOnceRaw,
  verifyPassphrase,
  SyncHttpError,
  testConnection,
} from '../src/engine.ts'

const TEST_WORKSPACE_KEY = 'test-workspace-key-0001'
/** 测试默认给每个推送根会话一个稳定 key；V2 严格模式不再接受无 key。 */
const syncOnce = (deps) => syncOnceRaw({ workspaceKeyOf: () => TEST_WORKSPACE_KEY, ...deps })

/** 路径边界测试必须使用当前平台的绝对路径；POSIX 上 D:/local 是相对路径。 */
const localCwd = process.platform === 'win32' ? 'D:/local' : '/local'
const otherCwd = process.platform === 'win32' ? 'D:/other' : '/other'

/** 发一个 JSON 请求。 */
async function call(base, path, options = {}) {
  const headers = { ...options.headers }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`
  const response = await fetch(`${base}${path}`, { method: options.method ?? 'GET', headers })
  const text = await response.text()
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) }
}

/**
 * 取得全局同步租约；推送测试都通过真实服务端，append 现在要求它。
 * @param base - 基地址。
 * @param device - 设备。
 */
async function holdLease(base, device) {
  const response = await call(base, '/v2/sync/lease', {
    method: 'POST',
    token: device.token,
    headers: { 'x-client-id': '0000000000000000' },
  })
  assert.equal(response.status, 200)
}

/** 造连续事件。 */
function events(from, to) {
  return Array.from({ length: to - from + 1 }, (_, offset) => ({
    type: 'test/event',
    seq: from + offset,
    time: 1000 + from + offset,
    data: { text: `event-${from + offset}` },
  }))
}

/** 造一条 working-directory/change。 */
function cwdEvent(seq, cwd) {
  return { type: 'working-directory/change', seq, time: 2000 + seq, data: { cwd } }
}

/** 造一个假的持久化服务。 */
function fakePersistence(header, state) {
  return {
    list: async () => [{ header, eventCount: state.events.length, sizeBytes: 0 }],
    open: async () => ({
      header,
      inheritedEventCount: 0,
      read: async () => ({ events: state.events }),
      close: async () => {},
    }),
  }
}

/** 造一个可读写的假本地存储。 */
function fakeStore(header, initialEvents = [], options = {}) {
  const sessions = new Map()
  const created = []
  if (header !== undefined) sessions.set(header.id, { header, events: [...initialEvents] })
  const handleFor = (record) => ({
    header: record.header,
    inheritedEventCount: 0,
    read: async () => ({ events: record.events }),
    append: async (events) => {
      if (options.failAppendOnce === true) {
        options.failAppendOnce = false
        throw new Error('simulated append failure')
      }
      record.events.push(...events)
    },
    flush: async () => {},
    close: async () => {},
  })
  return {
    sessions,
    created,
    list: async () => [...sessions.values()].map((record) => ({
      header: record.header,
      eventCount: record.events.length,
      sizeBytes: 0,
    })),
    stat: async (id) => {
      const record = sessions.get(id)
      return record === undefined ? undefined : { header: record.header, eventCount: record.events.length, sizeBytes: 0 }
    },
    open: async (id) => {
      const record = sessions.get(id)
      if (record === undefined) throw new Error(`没有会话 ${id}`)
      return handleFor(record)
    },
    create: async (createdHeader) => {
      const record = { header: createdHeader, events: [] }
      created.push(createdHeader.id)
      sessions.set(createdHeader.id, record)
      return handleFor(record)
    },
  }
}

/** 造一个没有 live 会话的 sessions 服务。 */
const sessions = {
  get: () => undefined,
  flush: async () => true,
}

test('服务端能力检查：并发调用共享同一个 /health 请求', async () => {
  let calls = 0
  const fetchImpl = async (input) => {
    if (!String(input).endsWith('/health')) return new Response('', { status: 404 })
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return new Response(JSON.stringify({ server: { capabilities: ['batches'] } }), { status: 200 })
  }
  const base = 'http://capability-coalesce.test'
  const results = await Promise.all(Array.from({ length: 8 }, () =>
    healthCapabilities(fetchImpl, base, 'test-token')))
  assert.equal(calls, 1)
  for (const capabilities of results) assert.deepEqual(capabilities, ['batches'])
})

test('读接口：多个会话的 header blob 走批量下载，不读 manifest', async () => {
  const temp = createTempHome('plugin-meta-batch')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'meta-batch-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)
      const workspaceKey = 'meta-batch-workspace-0001'
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'batch header pass',
        batchEvents: 2,
      }
      for (const [sessionId, createdAt] of [['session-meta-a', 101], ['session-meta-b', 102]]) {
        const header = {
          id: sessionId,
          version: 4,
          createdAt,
          isSeeded: false,
          delegationDepth: 0,
          cwd: localCwd,
        }
        const pushed = await syncOnce({
          persistence: fakeStore(header, events(0, 1)),
          sessions,
          config,
          isTailOpen: () => false,
          workspaceKeyOf: () => workspaceKey,
        })
        assert.equal(pushed.sessions[0].status, 'pushed')
      }

      const listed = await call(base, '/v2/sessions?limit=200', { token: device.token })
      const summaries = listed.body.value.sessions
        .filter((item) => item.sessionId.startsWith('session-meta-'))
      assert.equal(summaries.length, 2)
      const requests = []
      const batch = await readRemoteSessionMetas({
        config,
        fetch: (input, init) => {
          requests.push(String(input))
          return fetch(input, init)
        },
      }, summaries.map((summary) => ({ sessionId: summary.sessionId, summary })))
      assert.equal(batch.errors.size, 0)
      assert.equal(batch.metas.size, 2)
      assert.ok(requests.includes(`${base}/v2/blobs/batch/read`), 'header blob 走批量下载')
      assert.ok(requests.every((url) => !url.includes('/manifest')), '批量补读不读取 manifest')
      assert.equal(requests.filter((url) => url.includes('/v2/sessions/') && url.includes('/batches?')).length, 2)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('receipt v2：远端未变、仅本地新增事件时跳过 manifest 校验', async () => {
  const temp = createTempHome('plugin-receipt-v2')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'receipt-v2-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)
      const workspaceKey = 'receipt-v2-workspace-0001'
      const sessionId = 'session-receipt-v2'
      const header = {
        id: sessionId,
        version: 4,
        createdAt: 1201,
        isSeeded: false,
        delegationDepth: 0,
        cwd: localCwd,
      }
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'receipt v2 pass',
        batchEvents: 2,
      }
      const first = await syncOnce({
        persistence: fakeStore(header, events(0, 1)),
        sessions,
        config,
        isTailOpen: () => false,
        workspaceKeyOf: () => workspaceKey,
      })
      assert.equal(first.sessions[0].status, 'pushed')
      const checkpoint = first.sessions[0].receiptCheckpoint
      assert.ok(checkpoint)
      const receipt = {
        sessionId,
        receiptVersion: 2,
        ...checkpoint,
        localEventCount: 2,
        localLastSeq: 1,
        remoteLastSeq: 1,
        remoteHeadChainHash: first.sessions[0].headChainHash,
        formatVersion: 4,
        checkedAt: Date.now(),
      }
      const requests = []
      const second = await syncOnce({
        persistence: fakeStore(header, events(0, 2)),
        sessions,
        config,
        isTailOpen: () => false,
        workspaceKeyOf: () => workspaceKey,
        receipt,
        fetch: (input, init) => {
          requests.push(String(input))
          return fetch(input, init)
        },
      })
      assert.equal(second.sessions[0].status, 'pushed')
      assert.ok(requests.some((url) => url.endsWith(`/v2/sessions/${sessionId}/summary`)))
      assert.ok(requests.every((url) => !url.includes('/manifest')), '稳定远端不读取完整 manifest')
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('V2 推送写入 workspaceKey，拉取按映射落点，未映射不 apply', async () => {
  const temp = createTempHome('plugin-v2')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'v2-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const sessionId = 'session-v2-mapping'
      const workspaceKey = 'abcdefghijklmnopqrstuvwx'
      const header = {
        id: sessionId,
        version: 4,
        createdAt: 901,
        isSeeded: false,
        delegationDepth: 0,
        cwd: localCwd,
      }
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'v2 pass',
        batchEvents: 2,
      }
      const pushedProgress = []
      const pushRequests = []
      const pushed = await syncOnce({
        persistence: fakeStore(header, events(0, 5)),
        sessions,
        config,
        isTailOpen: () => false,
        workspaceKeyOf: () => workspaceKey,
        fetch: (input, init) => {
          pushRequests.push(String(input))
          return fetch(input, init)
        },
        onProgress: (progress) => { pushedProgress.push(progress) },
      })
      assert.ok(pushRequests.some((url) => url.endsWith('/v2/blobs/batch')))
      assert.equal(pushed.sessions[0].status, 'pushed')
      assert.equal(pushed.sessions[0].compression, 'zstd')
      assert.equal(pushed.sessions[0].totalEvents, 6)
      assert.equal(pushed.sessions[0].doneEvents, 6)
      assert.ok(pushedProgress.some((progress) => progress.direction === 'push'
        && progress.totalEvents === 6 && progress.doneEvents === 6))
      assert.ok(pushedProgress.some((progress) => progress.direction === 'push'
        && progress.phase === 'progress' && progress.stage === 'uploading'
        && progress.doneEvents === 6 && progress.doneBatches === 3))
      assert.ok(pushedProgress.some((progress) => progress.direction === 'push'
        && progress.phase === 'done' && progress.doneEvents === 6))
      const stages = [...new Set(pushedProgress
        .filter((progress) => progress.direction === 'push')
        .map((progress) => progress.stage)
        .filter((stage) => stage !== undefined))]
      assert.deepEqual(stages, ['reading', 'planning', 'sealing', 'uploading', 'committing', 'done'])
      const planning = pushedProgress.find((progress) => progress.stage === 'planning')
      assert.equal(planning.totalEvents, 6)
      assert.equal(planning.doneEvents, 0)
      const manifest = await call(base, `/v2/sessions/${sessionId}/manifest`, { token: device.token })
      assert.equal(manifest.body.value.manifest.workspaceKey, workspaceKey)
      assert.equal(manifest.body.value.manifest.batches[0].compression, 'zstd')
      assert.equal(manifest.body.value.manifest.batches[1].compression, 'zstd')

      const listed = await call(base, '/v2/sessions?limit=200', { token: device.token })
      const summary = listed.body.value.sessions.find((item) => item.sessionId === sessionId)
      assert.ok(summary, '会话快照里能找到刚推送的摘要')
      const metaRequests = []
      const meta = await readRemoteSessionMeta({
        config,
        fetch: (input, init) => {
          metaRequests.push(String(input))
          return fetch(input, init)
        },
      }, sessionId, summary)
      assert.equal(meta.sessionId, sessionId)
      assert.equal(meta.createdAt, 901)
      assert.equal(meta.formatVersion, 4)
      assert.equal(meta.lastSeq, 5)
      assert.equal(meta.headChainHash, summary.headChainHash)
      assert.equal(meta.workspaceKey, workspaceKey)
      assert.equal(meta.delegationDepth, 0)
      assert.ok(metaRequests.some((url) => url.includes(`/v2/sessions/${sessionId}/batches?from=0&limit=1`)))
      assert.ok(metaRequests.some((url) => url.endsWith(`/v2/blobs/${manifest.body.value.manifest.batches[0].blobSha256}`)))
      assert.ok(metaRequests.every((url) => !url.includes(`/v2/sessions/${sessionId}/manifest`)),
        '有摘要时不再为 header 拉整份 manifest')

      // 已有远端 manifest 的会话沿用远端 key：映射到本地路径后不会因为本地
      // 解析出的 key 变化而被判成分叉。
      const reused = await syncOnce({
        persistence: fakeStore(header, events(0, 5)),
        sessions,
        config,
        isTailOpen: () => false,
        workspaceKeyOf: () => 'differentworkspacekey',
      })
      assert.equal(reused.sessions[0].status, 'up-to-date')
      const reusedManifest = await call(base, `/v2/sessions/${sessionId}/manifest`, { token: device.token })
      assert.equal(reusedManifest.body.value.manifest.workspaceKey, workspaceKey)

      // 活跃会话本轮不 apply，任务返回 local-active 并留下 pending。
      const active = await pullSessionTask({
        persistence: fakeStore(undefined),
        sessions: { ...sessions, get: () => ({}) },
        config,
        workspacePathOf: (key) => key === workspaceKey ? 'D:/mapped' : undefined,
      }, sessionId, false)
      assert.equal(active.status, 'local-active')
      assert.equal(active.totalEvents, 6)
      assert.equal(active.pendingEvents, 6)

      const unmappedTask = await pullSessionTask({
        persistence: fakeStore(undefined),
        sessions,
        config,
        workspacePathOf: () => undefined,
      }, sessionId, false)
      assert.equal(unmappedTask.status, 'unmapped')
      assert.equal(unmappedTask.workspaceKey, workspaceKey)

      const mappedStore = fakeStore(undefined)
      const mappedProgress = []
      const pullRequests = []
      const mapped = await pullSessionTask({
        persistence: mappedStore,
        sessions,
        config,
        workspacePathOf: (key) => key === workspaceKey ? 'D:/mapped' : undefined,
        fetch: (input, init) => {
          pullRequests.push(String(input))
          return fetch(input, init)
        },
        onProgress: (progress) => { mappedProgress.push(progress) },
      }, sessionId, false)
      assert.ok(pullRequests.some((url) => url.endsWith('/v2/blobs/batch/read')))
      assert.equal(mapped.status, 'pulled')
      assert.equal(mapped.lastSeq, 5)
      assert.equal(mapped.remoteLastSeq, 5)
      assert.match(mapped.headChainHash, /^[0-9a-f]{64}$/)
      assert.equal(mapped.formatVersion, 4)
      assert.equal(mapped.applied, 6)
      assert.equal(mapped.totalEvents, 6)
      assert.equal(mapped.pendingEvents, 0)
      assert.ok(mappedProgress.some((progress) => progress.direction === 'pull'
        && progress.totalEvents === 6 && progress.doneEvents === 6))
      assert.equal(mappedStore.sessions.get(sessionId).header.cwd, 'D:/mapped')

      // 单向任务：本地不存在才 attach/warm；本地已存在只读判断，不重复挂载。
      const newTaskStore = fakeStore(undefined)
      const newTaskAttached = []
      const newTaskApplied = []
      const newTask = await pullSessionTask({
        persistence: newTaskStore,
        sessions,
        config,
        workspacePathOf: () => 'D:/mapped',
        attach: async (id) => { newTaskAttached.push(id) },
        beforeApply: async (id) => { newTaskApplied.push('begin:' + id) },
        afterApply: async (id) => { newTaskApplied.push('end:' + id) },
      }, sessionId, false)
      assert.equal(newTask.status, 'pulled')
      assert.deepEqual(newTaskAttached, [sessionId])
      assert.deepEqual(newTaskApplied, ['begin:' + sessionId, 'end:' + sessionId])

      const existingAttached = []
      const existingApplied = []
      const existingTask = await pullSessionTask({
        persistence: mappedStore,
        sessions,
        config,
        workspacePathOf: () => 'D:/mapped',
        attach: async (id) => { existingAttached.push(id) },
        beforeApply: async (id) => { existingApplied.push('begin:' + id) },
        afterApply: async (id) => { existingApplied.push('end:' + id) },
      }, sessionId, true)
      assert.equal(existingTask.status, 'up-to-date')
      assert.deepEqual(existingAttached, [])
      assert.deepEqual(existingApplied, ['end:' + sessionId])

      // 已加载但已经是最新：只读判断后返回 up-to-date，不能因为 live 就兜底 local-active。
      const liveCurrent = await pullSessionTask({
        persistence: mappedStore,
        sessions: { ...sessions, get: () => ({}) },
        config,
        workspacePathOf: (key) => key === workspaceKey ? 'D:/mapped' : undefined,
      }, sessionId, true)
      assert.equal(liveCurrent.status, 'up-to-date')

      // 本地落后但官方/其他插件已持有 write：先读判断，再探测 write；
      // 冲突必须归为 write-owned，而不是 error/unknown。
      const ownedStore = fakeStore(header, events(0, 1))
      const originalOpen = ownedStore.open
      ownedStore.open = async (id, access) => {
        if (access === 'write') {
          const error = new Error(`session "${id}" is already owned by an active write handle`)
          error.name = 'SessionAlreadyOwnedError'
          throw error
        }
        return originalOpen(id)
      }
      const owned = await pullSessionTask({
        persistence: ownedStore,
        sessions,
        config,
        workspacePathOf: (key) => key === workspaceKey ? 'D:/mapped' : undefined,
      }, sessionId, true)
      assert.equal(owned.status, 'write-owned')
      assert.equal(owned.pendingEvents, 4)
      assert.equal(ownedStore.sessions.get(sessionId).events.length, 2)

      const unmappedStore = fakeStore(undefined)
      const unmapped = await pullSessionTask({
        persistence: unmappedStore,
        sessions,
        config,
        workspacePathOf: () => undefined,
      }, sessionId, false)
      assert.equal(unmapped.status, 'unmapped')
      assert.equal(unmappedStore.sessions.has(sessionId), false)

      const pulledStore = fakeStore(undefined)
      const pulled = await pullSessionTask({
        persistence: pulledStore,
        sessions,
        config: { ...config, syncSessionIds: [] },
        workspacePathOf: () => 'D:/mapped',
      }, sessionId, false)
      assert.equal(pulled.status, 'pulled')
      assert.equal(pulledStore.sessions.has(sessionId), true)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('推送引擎：首次推送 header+批次，重复执行增量追加', async () => {
  const temp = createTempHome('plugin-engine')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'engine-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const sessionId = 'session-engine-test'
      const header = {
        id: sessionId,
        version: 4,
        createdAt: 777,
        isSeeded: false,
        delegationDepth: 0,
        agentPreset: 'standard',
        cwd: localCwd,
      }
      const state = { events: events(0, 119) }
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'correct horse battery staple',
        batchEvents: 50,
      }
      const persistence = fakePersistence(header, state)
      const isTailOpen = () => false

      const first = await syncOnce({ persistence, sessions, config, isTailOpen })
      assert.equal(first.configured, true)
      assert.equal(first.sessions.length, 1)
      assert.equal(first.sessions[0].status, 'pushed')
      assert.equal(first.sessions[0].batches, 3)
      assert.ok(first.sessions[0].bytes > 0)

      const manifest1 = await call(base, `/v2/sessions/${sessionId}/manifest`, { token: device.token })
      assert.equal(manifest1.status, 200)
      assert.equal(manifest1.body.value.manifest.batches.length, 4)
      assert.equal(manifest1.body.value.manifest.lastSeq, 119)
      assert.equal(manifest1.body.value.manifest.tailOpen, false)
      assert.equal(manifest1.body.value.manifest.safeThroughSeq, 119)
      assert.equal(manifest1.body.value.manifest.batches[0].seqFrom, -1)
      assert.equal(manifest1.body.value.manifest.batches[1].seqFrom, 0)
      // 推送结果要带上「实际推到的位置」，宿主据此写回执（不能用规划阶段的估算值）。
      assert.equal(first.sessions[0].lastSeq, 119)
      assert.equal(first.sessions[0].headChainHash, manifest1.body.value.manifest.batches.at(-1).chainHash)

      const second = await syncOnce({ persistence, sessions, config, isTailOpen })
      assert.equal(second.sessions[0].status, 'up-to-date')
      // 已经是最新时也要报出同一位置，避免下一轮把已上传事件重新算成待下载。
      assert.equal(second.sessions[0].lastSeq, 119)
      assert.equal(second.sessions[0].headChainHash, manifest1.body.value.manifest.batches.at(-1).chainHash)

      state.events = events(0, 149)
      const third = await syncOnce({ persistence, sessions, config, isTailOpen })
      assert.equal(third.sessions[0].status, 'pushed')
      assert.equal(third.sessions[0].batches, 1)

      const manifest2 = await call(base, `/v2/sessions/${sessionId}/manifest`, { token: device.token })
      assert.equal(manifest2.body.value.manifest.batches.length, 5)
      assert.equal(manifest2.body.value.manifest.lastSeq, 149)
      assert.equal(manifest2.body.value.manifest.safeThroughSeq, 149)
      assert.equal(manifest2.body.value.manifest.batches[4].seqFrom, 120)
      assert.equal(manifest2.body.value.manifest.batches[4].seqTo, 149)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('共享前缀校验：raw 前缀不同则拒绝推送/拉取，一致则允许跨界批次', async () => {
  const temp = createTempHome('plugin-prefix')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'prefix-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const sessionId = 'session-prefix-test'
      const header = {
        id: sessionId,
        version: 4,
        createdAt: 900,
        isSeeded: false,
        delegationDepth: 0,
        cwd: localCwd,
      }
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'prefix pass',
        batchEvents: 50,
      }
      const source = fakeStore(header, events(0, 119))
      const first = await syncOnce({ persistence: source, sessions, config, isTailOpen: () => false })
      assert.equal(first.sessions[0].status, 'pushed')

      // 推送方向：本地 120 条，但第 50 条内容不同；不能把远端当成同一历史。
      const divergent = events(0, 119)
      divergent[50].data.text = 'tampered'
      const pushDiverged = await syncOnce({
        persistence: fakeStore(header, divergent),
        sessions,
        config,
        isTailOpen: () => false,
      })
      assert.equal(pushDiverged.sessions[0].status, 'error')
      assert.equal(pushDiverged.sessions[0].kind, 'diverged')

      // 拉取方向：本地只到 59，但第 50 条不同；跨界的远端批次也必须比较重叠段。
      const localDiverged = events(0, 59)
      localDiverged[50].data.text = 'tampered'
      await assert.rejects(pullSessionTask({
        persistence: fakeStore(header, localDiverged),
        sessions,
        config,
        workspacePathOf: () => localCwd,
      }, sessionId, true), /共享前缀事件 seq 50 不一致/u)

      // 本地只到 59 且完全相同：跨界批次通过，拉取 60..119。
      const localAhead = fakeStore(header, events(0, 59))
      const pulled = await pullSessionTask({
        persistence: localAhead,
        sessions,
        config,
        workspacePathOf: () => localCwd,
      }, sessionId, true)
      assert.equal(pulled.status, 'pulled')
      assert.equal(localAhead.sessions.get(sessionId).events.length, 120)

      // 本地和远端完全一致：up-to-date，但仍会校验共享前缀。
      const sameProgress = []
      const same = await syncOnce({
        persistence: fakeStore(header, events(0, 119)),
        sessions,
        config,
        isTailOpen: () => false,
        onProgress: (progress) => { sameProgress.push(progress) },
      })
      assert.equal(same.sessions[0].status, 'up-to-date')
      assert.ok(sameProgress.some((progress) => progress.direction === 'push' && progress.stage === 'verifying'))
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('空标记对撞：end-seed 只有 time 不同时按等价处理并继续推送/拉取', async () => {
  const temp = createTempHome('plugin-end-seed')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'end-seed-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'end seed pass',
        batchEvents: 50,
      }
      const isTailOpen = () => false
      const makeHeader = (id, createdAt) => ({
        id,
        version: 4,
        createdAt,
        isSeeded: false,
        delegationDepth: 0,
        cwd: localCwd,
      })
      const prefix = events(0, 9)
      const marker = (seq, time, data = {}) => ({ type: 'session/end-seed', seq, time, data })

      // 主用例：远端（设备 B）先在 seq 10 推了自己的 end-seed；
      // 本机（设备 A）的 seq 10 是另一条 end-seed，其后还有真实事件。
      const sessionId = 'session-end-seed-test'
      const header = makeHeader(sessionId, 1300)
      assert.equal(
        (await syncOnce({ persistence: fakeStore(header, prefix), sessions, config, isTailOpen })).sessions[0].status,
        'pushed',
      )
      assert.equal(
        (await syncOnce({ persistence: fakeStore(header, [...prefix, marker(10, 9000)]), sessions, config, isTailOpen })).sessions[0].status,
        'pushed',
      )

      const logged = []
      const aPushed = await syncOnce({
        persistence: fakeStore(header, [...prefix, marker(10, 5000), ...events(11, 14)]),
        sessions,
        config,
        isTailOpen,
        logger: { info: (line) => logged.push(line), warn: () => {}, error: () => {} },
      })
      assert.equal(aPushed.sessions[0].status, 'pushed')
      assert.ok(logged.some((line) => line.includes('end-seed') && line.includes('seq 10')), '应记录一次标记对齐')
      const manifest = await call(base, `/v2/sessions/${sessionId}/manifest`, { token: device.token })
      assert.equal(manifest.body.value.manifest.lastSeq, 14)
      // header + [0..9] + 远端的 [10..10] + 本机新推的 [11..14]
      assert.equal(manifest.body.value.manifest.batches.length, 4)

      // 拉取方向：设备 C 的 seq 10 也是自己的 end-seed，应被等价处理并拉到 11..14。
      const cStore = fakeStore(header, [...prefix, marker(10, 7000)])
      const pulled = await pullSessionTask(
        { persistence: cStore, sessions, config, workspacePathOf: () => localCwd },
        sessionId,
        true,
      )
      assert.equal(pulled.status, 'pulled')
      assert.equal(cStore.sessions.get(sessionId).events.length, 15)
      assert.equal(cStore.sessions.get(sessionId).events[14].seq, 14)

      // 反例一：data 不同（fork 继承标记 vs 普通标记）不算等价。
      const inheritedHeader = makeHeader('session-end-seed-inherited', 1400)
      await syncOnce({ persistence: fakeStore(inheritedHeader, prefix), sessions, config, isTailOpen })
      await syncOnce({ persistence: fakeStore(inheritedHeader, [...prefix, marker(10, 9000)]), sessions, config, isTailOpen })
      const inherited = await syncOnce({
        persistence: fakeStore(inheritedHeader, [...prefix, marker(10, 5000, { inherited: true })]),
        sessions,
        config,
        isTailOpen,
      })
      assert.equal(inherited.sessions[0].status, 'error')
      assert.equal(inherited.sessions[0].kind, 'diverged')

      // 反例二：同一 seq 一侧是标记、一侧是真实事件，仍判分叉。
      const realHeader = makeHeader('session-end-seed-real', 1500)
      await syncOnce({ persistence: fakeStore(realHeader, prefix), sessions, config, isTailOpen })
      await syncOnce({ persistence: fakeStore(realHeader, [...prefix, marker(10, 9000)]), sessions, config, isTailOpen })
      const real = await syncOnce({
        persistence: fakeStore(realHeader, [...prefix, { type: 'test/event', seq: 10, time: 5000, data: { text: 'real' } }]),
        sessions,
        config,
        isTailOpen,
      })
      assert.equal(real.sessions[0].status, 'error')
      assert.equal(real.sessions[0].kind, 'diverged')
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('nonPortable：只看最后 cwd，且不阻塞推拉', async () => {
  const temp = createTempHome('plugin-nonportable')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'nonportable-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const sessionId = 'session-nonportable-test'
      const header = {
        id: sessionId,
        version: 4,
        createdAt: 1000,
        isSeeded: false,
        delegationDepth: 0,
        cwd: localCwd,
      }
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'nonportable pass',
        batchEvents: 50,
      }
      const outside = [...events(0, 2), cwdEvent(3, otherCwd)]
      const pushed = await syncOnce({
        persistence: fakeStore(header, outside),
        sessions,
        config,
        isTailOpen: () => false,
      })
      assert.equal(pushed.sessions[0].status, 'pushed')
      assert.equal(pushed.sessions[0].cwdNonPortable, true)

      // 拉取到另一个工作区根时，最后 cwd 仍在工作区外，只告警且暂不挂载。
      const attached = []
      const pulled = await pullSessionTask({
        persistence: fakeStore(undefined),
        sessions,
        config,
        workspacePathOf: () => localCwd,
        attach: async (id) => { attached.push(id) },
      }, sessionId, false)
      assert.equal(pulled.status, 'pulled')
      assert.equal(pulled.cwdNonPortable, true)
      assert.deepEqual(attached, [])

      // 后来的 change 回到工作区内，源端 nonPortable 应清除。
      const backInside = [...outside, cwdEvent(4, `${localCwd}/sub`)]
      const repushed = await syncOnce({
        persistence: fakeStore(header, backInside),
        sessions,
        config,
        isTailOpen: () => false,
      })
      assert.equal(repushed.sessions[0].status, 'pushed')
      assert.equal(repushed.sessions[0].cwdNonPortable, undefined)

      const pulledInside = await pullSessionTask({
        persistence: fakeStore(undefined),
        sessions,
        config,
        workspacePathOf: () => localCwd,
      }, sessionId, false)
      assert.equal(pulledInside.status, 'pulled')
      assert.equal(pulledInside.cwdNonPortable, undefined)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('接收端 cwd 修正：租约内 append 并立即推送', async () => {
  const temp = createTempHome('plugin-correct-cwd')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'correct-cwd-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const sessionId = 'session-correct-cwd-test'
      const header = {
        id: sessionId,
        version: 4,
        createdAt: 1100,
        isSeeded: false,
        delegationDepth: 0,
        cwd: localCwd,
      }
      const outside = [...events(0, 2), cwdEvent(3, otherCwd)]
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'correct pass',
        batchEvents: 50,
      }
      await syncOnce({
        persistence: fakeStore(header, outside),
        sessions,
        config,
        isTailOpen: () => false,
      })

      const target = fakeStore(header, outside)
      const result = await correctCwd({
        persistence: target,
        sessions,
        config,
        targetPath: localCwd,
      }, sessionId)
      assert.equal(result.ok, true)
      assert.equal(result.status, 'corrected')
      const corrected = target.sessions.get(sessionId)
      assert.equal(corrected.events.length, 5)
      assert.equal(corrected.events[4].type, 'working-directory/change')
      assert.equal(corrected.events[4].data.cwd, localCwd)

      const manifest = await call(base, `/v2/sessions/${sessionId}/manifest`, { token: device.token })
      assert.equal(manifest.body.value.manifest.lastSeq, 4)
      assert.equal(manifest.body.value.manifest.safeThroughSeq, 4)

      const again = await correctCwd({ persistence: target, sessions, config, targetPath: localCwd }, sessionId)
      assert.equal(again.status, 'already-portable')

      // 远端已推进、本地还停在旧边界时不能 append，避免制造分叉。
      const stale = fakeStore(header, outside)
      const refused = await correctCwd({ persistence: stale, sessions, config, targetPath: localCwd }, sessionId)
      assert.equal(refused.ok, false)
      assert.equal(refused.status, 'needs-sync')
      assert.equal(stale.sessions.get(sessionId).events.length, 4)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('拉取引擎：一个只读阶段失败后继续其他安全会话', async () => {
  const temp = createTempHome('plugin-pull-continue')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'pull-continue-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const headerA = {
        id: 'session-continue-a',
        version: 4,
        createdAt: 1200,
        isSeeded: false,
        delegationDepth: 0,
        cwd: 'D:/work',
      }
      const headerB = { ...headerA, id: 'session-continue-b', createdAt: 1201 }
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'pull continue pass',
        batchEvents: 50,
      }
      const source = fakeStore(headerA, events(0, 2))
      source.sessions.set(headerB.id, { header: headerB, events: events(0, 1) })
      await syncOnce({
        persistence: source,
        sessions,
        config,
        isTailOpen: () => false,
      })

      const divergent = events(0, 2)
      divergent[1].data.text = 'tampered'
      const local = fakeStore(headerA, divergent)
      const attached = []
      await assert.rejects(pullSessionTask({
        persistence: local,
        sessions,
        config,
        workspacePathOf: () => 'D:/work',
        attach: async (id) => { attached.push(id) },
      }, headerA.id, true), /共享前缀事件 seq 1 不一致/u)
      const safe = await pullSessionTask({
        persistence: local,
        sessions,
        config,
        workspacePathOf: () => 'D:/work',
        attach: async (id) => { attached.push(id) },
      }, headerB.id, false)

      assert.equal(safe.status, 'pulled')
      assert.deepEqual(attached, [headerB.id])
      assert.equal(local.sessions.has(headerB.id), true)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('推送引擎：白名单为空时不推送', async () => {
  const header = { id: 'session-no-allowlist', version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0, cwd: 'D:/work' }
  const report = await syncOnce({
    persistence: fakePersistence(header, { events: events(0, 2) }),
    sessions,
    config: {
      serverUrl: 'http://127.0.0.1:1',
      token: 'token',
      passphrase: 'pass',
      syncSessionIds: [],
    },
  })
  assert.equal(report.configured, true)
  assert.deepEqual(report.sessions.map((entry) => [entry.sessionId, entry.status, entry.error]), [
    [header.id, 'skipped', '根会话未选中'],
  ])
})

test('推送引擎：白名单只选根时同步其子代理闭包', async () => {
  const temp = createTempHome('plugin-closure')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'closure-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const root = {
        id: 'session-closure-root',
        version: 4,
        createdAt: 100,
        isSeeded: false,
        delegationDepth: 0,
        cwd: 'D:/work',
      }
      const child = {
        ...root,
        id: 'session-closure-child',
        createdAt: 200,
        delegationDepth: 1,
        parentSession: root.id,
        origin: 'subagent',
      }
      const other = { ...root, id: 'session-closure-other', createdAt: 300, cwd: otherCwd }
      const store = fakeStore(root, events(0, 1))
      store.sessions.set(child.id, { header: child, events: events(0, 2) })
      store.sessions.set(other.id, { header: other, events: events(0, 1) })

      const report = await syncOnce({
        persistence: store,
        sessions,
        config: {
          serverUrl: base,
          token: device.token,
          passphrase: 'closure pass',
          syncSessionIds: [root.id],
        },
        isTailOpen: () => false,
      })

      const relevant = report.sessions.filter((entry) => entry.sessionId !== other.id)
      assert.deepEqual(relevant.map((entry) => [entry.sessionId, entry.status]), [
        [child.id, 'pushed'],
        [root.id, 'pushed'],
      ])
      assert.deepEqual(report.sessions.find((entry) => entry.sessionId === other.id), {
        sessionId: other.id,
        status: 'skipped',
        error: '根会话未选中',
      })
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('拉取引擎：子代理先创建，根会话后创建', async () => {
  const temp = createTempHome('plugin-pull-closure')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'pull-closure-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const root = {
        id: 'session-pull-root',
        version: 4,
        createdAt: 100,
        isSeeded: false,
        delegationDepth: 0,
        cwd: 'D:/work',
      }
      const child = {
        ...root,
        id: 'session-pull-child',
        createdAt: 200,
        delegationDepth: 1,
        parentSession: root.id,
        origin: 'subagent',
      }
      const storeA = fakeStore(root, events(0, 1))
      storeA.sessions.set(child.id, { header: child, events: events(0, 2) })

      const pushed = await syncOnce({
        persistence: storeA,
        sessions,
        config: {
          serverUrl: base,
          token: device.token,
          passphrase: 'pull closure pass',
        },
        isTailOpen: () => false,
      })
      assert.deepEqual(pushed.sessions.map((entry) => entry.sessionId), [child.id, root.id])

      const storeB = fakeStore(undefined)
      const attached = []
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'pull closure pass',
      }
      const childTask = await pullSessionTask({
        persistence: storeB,
        sessions,
        config,
        workspacePathOf: () => 'D:/b',
        attach: async (id) => {
          attached.push({
            id,
            created: storeB.created.length,
            events: storeB.sessions.get(id)?.events.length ?? -1,
          })
        },
      }, child.id, false)
      const rootTask = await pullSessionTask({
        persistence: storeB,
        sessions,
        config,
        workspacePathOf: () => 'D:/b',
        attach: async (id) => {
          attached.push({
            id,
            created: storeB.created.length,
            events: storeB.sessions.get(id)?.events.length ?? -1,
          })
        },
      }, root.id, false)

      assert.equal(childTask.status, 'pulled')
      assert.equal(rootTask.status, 'pulled')
      assert.deepEqual(storeB.created, [child.id, root.id])
      // 任务模式按会话逐个 apply/挂载：子代理可以先于根被拉取。
      assert.deepEqual(attached, [
        { id: child.id, created: 1, events: 3 },
        { id: root.id, created: 2, events: 2 },
      ])
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('连接测试：只有服务端声明 plugin-version-sync 才请求 /v2/peers', async () => {
  const makeFetch = (capabilities, peersStatus = 200) => {
    const calls = []
    const fetchImpl = async (input) => {
      const path = new URL(String(input)).pathname
      calls.push(path)
      if (path === '/health') {
        return Response.json({ ok: true, server: { version: '0.2.2-rc.1', protocols: [2], capabilities } })
      }
      if (path === '/v2/me') {
        return Response.json({ ok: true, value: { role: 'device', device: { deviceId: 'device-a', label: 'A', createdAt: 1, color: '#5b88ff' } } })
      }
      if (path === '/v2/peers') {
        if (peersStatus !== 200) return Response.json({ ok: false, error: { code: 'server', message: 'boom' } }, { status: peersStatus })
        return Response.json({ ok: true, value: [
          { deviceId: 'device-a', label: 'A', color: '#5b88ff', lastSeenAt: 10 },
          { deviceId: 'device-b', label: 'B' },
          { deviceId: 'bad' },
        ] })
      }
      return Response.json({ ok: false, error: { code: 'not-found', message: path } }, { status: 404 })
    }
    return { calls, fetchImpl }
  }

  const absent = makeFetch(['attachment-index'])
  const withoutCapability = await probeServer({ serverUrl: 'http://probe.test', token: 'token' }, absent.fetchImpl)
  assert.equal(withoutCapability.ok, true)
  assert.equal(withoutCapability.probe.me.device.color, '#5b88ff')
  assert.equal(withoutCapability.probe.peers, undefined)
  assert.deepEqual(absent.calls, ['/health', '/v2/me'])

  const present = makeFetch(['plugin-version-sync'])
  const withCapability = await probeServer({ serverUrl: 'http://probe.test', token: 'token' }, present.fetchImpl)
  assert.equal(withCapability.ok, true)
  assert.deepEqual(withCapability.probe.peers, [
    { deviceId: 'device-a', label: 'A', color: '#5b88ff', lastSeenAt: 10 },
    { deviceId: 'device-b', label: 'B' },
  ])
  assert.ok(present.calls.includes('/v2/peers'))

  const failed = makeFetch(['plugin-version-sync'], 500)
  const degraded = await probeServer({ serverUrl: 'http://probe.test', token: 'token' }, failed.fetchImpl)
  assert.equal(degraded.ok, true, 'peers 失败不影响连接探测')
  assert.deepEqual(degraded.probe.peers, [])
})

test('连接测试：只探测公开的 /health，不读配置也不带 token', async () => {
  const temp = createTempHome('plugin-test-connection')
  try {
    const db = openDatabase(temp.dataDir)
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      const result = await testConnection(`${base}/`)
      assert.equal(result.ok, true)
      assert.equal(result.version, SERVER_VERSION)
      assert.equal(result.protocol, PROTOCOL_VERSION)

      const offline = await testConnection('http://127.0.0.1:1')
      assert.equal(offline.ok, false)
      assert.equal(offline.kind, 'network')

      const wrongPath = await testConnection(`${base}/missing`)
      assert.equal(wrongPath.ok, false)
      assert.equal(wrongPath.kind, 'not-found')

      assert.deepEqual(await testConnection(''), {
        ok: false,
        kind: 'config',
        message: 'serverUrl 未配置',
      })
      assert.deepEqual(await testConnection('not a url'), {
        ok: false,
        kind: 'config',
        message: 'serverUrl 非法',
      })
      assert.deepEqual(await testConnection('https;//hgss.example.com:7879'), {
        ok: false,
        kind: 'config',
        message: 'serverUrl 非法',
      })
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('连接测试：旧服务端 / 缺少 /health 时给出升级提示', async () => {
  const old = await testConnection('http://old.example', async () => Response.json({
    ok: true,
    server: { version: '0.0.3', apiVersions: [1], protocols: [2] },
  }))
  assert.equal(old.ok, false)
  assert.equal(old.kind, 'config')
  assert.match(old.message, /0\.1\.0/u)

  const missingHealth = await testConnection('http://old.example', async () => new Response('', { status: 404 }))
  assert.equal(missingHealth.ok, false)
  assert.equal(missingHealth.kind, 'not-found')
  assert.match(missingHealth.message, /0\.0\.x/u)
})

test('连接测试：读取超时归类为 network', async () => {
  const result = await testConnection('http://127.0.0.1:1', (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('request timeout')))
  }), 10)
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'network')
  assert.equal(result.message, 'request timeout')
})

test('错误分类：auth / lease / network / crypto', () => {
  assert.equal(classifySyncError(new SyncHttpError('unauthorized', 401)).kind, 'auth')
  const lease = new SyncHttpError('lease held', 409, 'lease-held')
  assert.equal(classifySyncError(lease).kind, 'lease-held')
  assert.equal(classifySyncError(new Error('fetch failed')).kind, 'network')
  assert.equal(classifySyncError(new Error('封帧认证失败（密文、AAD 或密钥不匹配）')).kind, 'crypto')
  assert.equal(classifySyncError(new SyncHttpError('quota', 507)).retryable, true)
  const oldServer = classifySyncError(new SyncHttpError('Not Found', 404))
  assert.equal(oldServer.kind, 'not-found')
  assert.match(oldServer.message, /0\.1\.0/u)
})

test('错误分类：M4 故障矩阵', () => {
  const cases = [
    [new SyncHttpError('forbidden', 403), 'forbidden', false],
    [new SyncHttpError('missing', 404), 'not-found', false],
    [new SyncHttpError('gone', 410), 'gone', false],
    [new SyncHttpError('rate', 429), 'rate-limited', true],
    [new SyncHttpError('quota', 507), 'quota', true],
    [new SyncHttpError('server', 503), 'server', true],
    [new SyncHttpError('lease', 409, 'lease-held'), 'lease-held', true],
    [new SyncHttpError('diverged', 409, 'diverged'), 'diverged', false],
    [new SyncHttpError('format', 409, 'format-mismatch'), 'format', false],
    [new Error('request timeout'), 'network', true],
    [new Error('未配置 serverUrl'), 'config', false],
  ]
  for (const [error, kind, retryable] of cases) {
    const classified = classifySyncError(error)
    assert.equal(classified.kind, kind, error.message)
    assert.equal(classified.retryable, retryable, error.message)
  }
})

test('拉取引擎：append 失败后同一会话可重试成功', async () => {
  const temp = createTempHome('plugin-pending')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'pending-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const sessionId = 'session-pending-test'
      const headerA = {
        id: sessionId,
        version: 4,
        createdAt: 999,
        isSeeded: false,
        delegationDepth: 0,
        agentPreset: 'standard',
        cwd: 'D:/a',
      }
      const eventsA = events(0, 59)
      const storeA = fakeStore(headerA, eventsA)
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'pending pass',
        batchEvents: 20,
      }
      assert.equal((await syncOnce({ persistence: storeA, sessions, config, isTailOpen: () => false })).sessions[0].status, 'pushed')

      const storeB = fakeStore(undefined, [], { failAppendOnce: true })
      const deps = {
        persistence: storeB,
        sessions,
        config,
        workspacePathOf: () => 'D:/b',
        attach: async () => {},
      }

      await assert.rejects(pullSessionTask(deps, sessionId, false), /simulated append failure/u)
      assert.equal(storeB.sessions.get(sessionId).events.length, 0)

      const second = await pullSessionTask(deps, sessionId, storeB.sessions.has(sessionId))
      assert.ok(second.status === 'pulled' || second.status === 'up-to-date')
      assert.equal(storeB.sessions.get(sessionId).events.length, 60)
      assert.equal(storeB.sessions.get(sessionId).events.at(-1).seq, 59)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('推送引擎：未配置时不动作，离线时只报告错误不抛出', async () => {
  const header = {
    id: 'session-engine-offline',
    version: 4,
    createdAt: 1,
    isSeeded: false,
    delegationDepth: 0,
    cwd: 'D:/offline',
  }
  const state = { events: events(0, 2) }
  const persistence = fakePersistence(header, state)

  const disabled = await syncOnce({
    persistence,
    sessions,
    config: { serverUrl: '', token: '', passphrase: '' },
  })
  assert.equal(disabled.configured, false)

  const offline = await syncOnce({
    persistence,
    sessions,
    config: {
      serverUrl: 'http://127.0.0.1:1',
      token: 'token',
      passphrase: 'pass',
    },
  })
  assert.equal(offline.configured, true)
  assert.equal(offline.sessions[0].status, 'error')
  assert.ok((offline.sessions[0].error ?? '').length > 0)
})

test('拉取引擎：只 apply 到安全边界，开放尾闭合后再补', async () => {
  const temp = createTempHome('plugin-pull')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'pull-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)

      const sessionId = 'session-pull-test'
      const headerA = {
        id: sessionId,
        version: 4,
        createdAt: 888,
        isSeeded: false,
        delegationDepth: 0,
        agentPreset: 'standard',
        cwd: 'D:/device-a',
      }
      const eventsA = events(0, 119)
      eventsA[eventsA.length - 1] = { ...eventsA[eventsA.length - 1], type: 'turn/end' }
      const storeA = fakeStore(headerA, eventsA)
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'pull pass',
        batchEvents: 50,
      }

      const firstPush = await syncOnce({
        persistence: storeA,
        sessions,
        config,
        isTailOpen: () => false,
      })
      assert.equal(firstPush.sessions[0].status, 'pushed')

      // A 追加一个开放尾事件（turn/start，没有 turn/end）再推。
      storeA.sessions.get(sessionId).events.push({ type: 'turn/start', seq: 120, time: 2000, data: { turn: 2 } })
      const openPush = await syncOnce({
        persistence: storeA,
        sessions,
        config,
        isTailOpen: (events) => events[events.length - 1]?.type !== 'turn/end',
      })
      assert.equal(openPush.sessions[0].status, 'pushed')

      const storeB = fakeStore(undefined)
      const attached = []
      const pulled = await pullSessionTask({
        persistence: storeB,
        sessions,
        config,
        workspacePathOf: () => 'D:/device-b',
        attach: async (id) => { attached.push(id) },
      }, sessionId, false)
      assert.equal(pulled.status, 'partial')
      const localB = storeB.sessions.get(sessionId)
      assert.equal(localB.events.length, 120)
      assert.equal(localB.events[localB.events.length - 1].seq, 119)
      assert.deepEqual(attached, [sessionId])

      // 闭合 turn：追加 turn/end 再推，B 只补 120..121。
      storeA.sessions.get(sessionId).events.push({ type: 'turn/end', seq: 121, time: 2001, data: { turn: 2, reason: { kind: 'completed' } } })
      const closedPush = await syncOnce({
        persistence: storeA,
        sessions,
        config,
        isTailOpen: () => false,
      })
      assert.equal(closedPush.sessions[0].status, 'pushed')

      const pulledAgain = await pullSessionTask({
        persistence: storeB,
        sessions,
        config,
        workspacePathOf: () => 'D:/device-b',
        attach: async () => {},
      }, sessionId, true)
      assert.equal(pulledAgain.status, 'pulled')
      assert.equal(localB.events.length, 122)
      assert.equal(localB.events[localB.events.length - 1].seq, 121)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('推送前补 end-seed：尾不是 marker 时补一条，之后不重复', async () => {
  const temp = createTempHome('plugin-marker')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'marker-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)
      const sessionId = 'session-marker-test'
      const header = {
        id: sessionId,
        version: 4,
        createdAt: 778,
        isSeeded: false,
        delegationDepth: 0,
        agentPreset: 'standard',
        cwd: localCwd,
      }
      const store = fakeStore(header, events(0, 4))
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'correct horse battery staple',
        batchEvents: 50,
      }
      const openWrite = (id) => store.open(id)
      const isTailOpen = () => false

      const first = await syncOnce({ persistence: store, sessions, config, isTailOpen, openWrite })
      assert.equal(first.sessions[0].status, 'pushed', JSON.stringify(first.sessions[0]))
      assert.equal(first.sessions[0].lastSeq, 5)
      assert.match(first.sessions[0].headChainHash, /^[0-9a-f]{64}$/)
      const local = store.sessions.get(sessionId).events
      assert.equal(local.at(-1).type, 'session/end-seed')
      assert.equal(local.at(-1).seq, 5)
      const firstManifest = await call(base, `/v2/sessions/${sessionId}/manifest`, { token: device.token })
      assert.equal(firstManifest.body.value.manifest.lastSeq, 5)

      const second = await syncOnce({ persistence: store, sessions, config, isTailOpen, openWrite })
      assert.equal(second.sessions[0].status, 'up-to-date')
      assert.equal(store.sessions.get(sessionId).events.length, 6)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})

test('探测与口令验证：真实服务端上判 token、设备与口令', async () => {
  const temp = createTempHome('plugin-probe')
  try {
    const db = openDatabase(temp.dataDir)
    const device = createDevice(db, 'probe-test')
    const { base, close } = await listenServer(db, temp.dataDir)
    try {
      await holdLease(base, device)
      const sessionId = 'session-probe-test'
      const header = {
        id: sessionId,
        version: 4,
        createdAt: 900,
        isSeeded: false,
        delegationDepth: 0,
        agentPreset: 'standard',
        cwd: localCwd,
      }
      const store = fakeStore(header, events(0, 2))
      const config = {
        serverUrl: base,
        token: device.token,
        passphrase: 'correct horse battery staple',
        batchEvents: 50,
      }
      const pushed = await syncOnce({
        persistence: store,
        sessions,
        config,
        isTailOpen: () => false,
        openWrite: (id) => store.open(id),
      })
      assert.equal(pushed.sessions[0].status, 'pushed')

      const probe = await probeServer({ serverUrl: base, token: device.token })
      assert.equal(probe.ok, true)
      assert.equal(probe.probe.me.role, 'device')
      assert.equal(probe.probe.me.device.label, 'probe-test')
      assert.equal(probe.probe.counts.sessions, 1)
      assert.equal(probe.probe.server.version, SERVER_VERSION)

      const unauthorized = await probeServer({ serverUrl: base, token: 'nope' })
      assert.equal(unauthorized.ok, false)
      assert.equal(unauthorized.kind, 'auth')

      const good = await verifyPassphrase({
        serverUrl: base,
        token: device.token,
        passphrase: 'correct horse battery staple',
      })
      assert.equal(good.ok, true)
      assert.equal(good.verified, true)

      const bad = await verifyPassphrase({
        serverUrl: base,
        token: device.token,
        passphrase: 'wrong pass',
      })
      assert.equal(bad.ok, false)
      assert.match(bad.message, /不匹配/u)
    } finally {
      await close()
      db.close()
    }
  } finally {
    temp.dispose()
  }
})
