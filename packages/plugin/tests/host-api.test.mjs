import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SyncHttpError } from '../src/engine.ts'
import { createHostApi } from '../src/host-api.ts'

/** 造一个固定状态的控制面。 */
function control(overrides = {}) {
  return {
    status: () => overrides.status ?? {
      schemaVersion: 2,
      statusVersion: 1,
      configured: true,
      reason: null,
      running: false,
      run: { id: 1, trigger: 'auto', state: 'finished', startedAt: 10, finishedAt: 10 },
      scheduler: { autoSync: true, intervalMs: 60_000, nextRunAt: null, backoffUntil: null },
      deviceLease: { state: 'held' },
      lastAttempt: 10,
      lastSuccess: 10,
      lastError: null,
      retryCount: 0,
      nextRetryAt: null,
      pending: null,
      revision: 3,
      sessions: [],
    },
    perf: () => overrides.perf ?? {
      schemaVersion: 1,
      active: false,
      latest: null,
      recent: [],
      environment: { plugin: 'dsh-session-cloudsync', node: process.version, platform: process.platform, arch: process.arch, cpuCount: 1 },
    },
    config: overrides.config ?? (async () => ({ schemaVersion: 2, generatedAt: 1, selection: { uploadRootIds: [], pull: { mode: 'bound-workspaces' } } })),
    events: overrides.events ?? (async () => new Response('event: status\ndata: {}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })),
    setup: async () => overrides.setup ?? {
      configured: true,
      reason: null,
      serverUrl: 'http://127.0.0.1:8787',
      deviceName: 'dev',
      syncSessionIds: [],
      autoSync: true,
      intervalMs: 60_000,
      includeSubagents: true,
      hasToken: true,
      hasPassphrase: true,
      tokenSource: 'file',
      passphraseSource: 'file',
      credentialRefs: {
        token: 'DSH_SESSION_CLOUDSYNC_TOKEN',
        passphrase: 'DSH_SESSION_CLOUDSYNC_PASSPHRASE',
      },
    },
    workspaces: overrides.workspaces ?? (async () => ({
      workspaces: [{
        path: 'D:/work',
        title: 'work',
        rootSessions: 2,
        subagentSessions: 3,
      }],
      sessions: [{
        sessionId: 'session-a',
        workspacePath: 'D:/work',
        createdAt: 1,
        formatVersion: 4,
        eventCount: 3,
        subagentSessions: 1,
      }],
      syncSessionIds: [],
      bindings: [],
      unmapped: [],
      remoteWorkspaces: [],
    })),
    test: overrides.test ?? (async () => ({ ok: true })),
    pluginVersions: overrides.pluginVersions ?? (async () => ({
      supported: true,
      generatedAt: 1,
      local: { deviceId: 'dev-1', name: 'dev', plugins: [] },
      peers: [],
      emptyPeers: 0,
    })),
    applyPluginVersions: overrides.applyPluginVersions ?? (async (items) => items.map((item) => ({
      name: item.name, version: item.version, action: item.action, ok: true,
    }))),
    notes: overrides.notes ?? (async (sessionId) => ({
      sessionId, deviceId: 'dev-1', threads: [], pending: 0,
    })),
    writeNote: overrides.writeNote ?? (async (input) => ({
      id: 'note-1', at: 1, scope: input.scope, scopeKey: 'ws', storage: input.storage,
      deviceId: 'dev-1', authorKind: 'user', title: '', summary: '', text: input.text,
      tags: [], pinned: false, threadId: 'note-1',
    })),
    deleteNote: overrides.deleteNote ?? (async () => undefined),
    attachmentStatus: overrides.attachmentStatus ?? (async (sessionId) => ({
      sessionId, attachmentIndexSupported: true,
      localReferenced: 0, localPresent: 0, localMissing: 0,
      serverIndexed: 0, serverTooLarge: 0, pendingBackfill: 0,
    })),
    localAttachmentStatus: overrides.localAttachmentStatus ?? (async (sessionId) => ({
      sessionId, localReferenced: 0, localPresent: 0, localMissing: 0,
    })),
    environmentFacts: overrides.environmentFacts ?? (async () => ({
      os: { platform: 'win32', arch: 'x64', release: '10.0' },
      dsh: { version: '0.2.2', profile: 'web', sessionFormatVersion: 4 },
      node: 'v24.20.0', workspaces: [], toolchain: [],
    })),
    syncNow: overrides.syncNow ?? (async () => ({ ok: true, status: { running: false } })),
    cwdDecision: overrides.cwdDecision ?? (async () => ({ ok: true, status: 'corrected' })),
    repairAttachments: overrides.repairAttachments ?? (async (sessionId) => ({
      sessionId, scanned: 0, missing: 0, downloaded: 0, failed: [],
    })),
    resolveBlocked: overrides.resolveBlocked ?? (async () => ({ ok: true })),
    prepareReplace: overrides.prepareReplace ?? (async (sessionId) => ({
      sessionId,
      scriptPath: '/tmp/replace.mjs',
      command: 'node "/tmp/replace.mjs"',
      backupRoot: '/tmp/backups',
      steps: ['step'],
    })),
    probe: overrides.probe ?? (async () => ({
      ok: true,
      probe: {
        health: { version: '0.1.3', protocols: [3], capabilities: ['me-device-info'] },
        me: { role: 'device', device: { deviceId: 'dev-1', label: 'laptop', createdAt: 1 } },
      },
    })),
    verifyPassphrase: overrides.verifyPassphrase ?? (async () => ({ ok: true, verified: true })),
    resolveWorkspacePath: overrides.resolveWorkspacePath ?? (async (path) => ({
      path, mode: 'bind', exists: true, isDirectory: true, writable: true,
      parentExists: true, parentWritable: true, rootExists: true, sameOs: true,
    })),
    createWorkspace: overrides.createWorkspace ?? (async (path, title) => ({
      path, title: title ?? 'x', created: true,
    })),
    pickDirectory: overrides.pickDirectory ?? (async () => ({ kind: 'unavailable' })),
    bindWorkspace: overrides.bindWorkspace ?? (async () => ({
      workspaces: [],
      sessions: [],
      syncSessionIds: [],
      bindings: [],
      unmapped: [],
      remoteWorkspaces: [],
    })),
  }
}

/** 取某条路由。 */
function route(routes, path) {
  const found = routes.find((entry) => entry.path === path)
  assert.ok(found, `缺少路由 ${path}`)
  return found
}

/** 解析 JSON 响应。 */
async function bodyOf(response) {
  return JSON.parse(await response.text())
}

test('宿主 API：注册全部精确路由', () => {
  const routes = createHostApi(control())
  assert.deepEqual(routes.map((entry) => [entry.path, [...entry.methods], entry.requestBody]), [
    ['/api/session-cloudsync/status', ['GET'], 'buffered'],
    ['/api/session-cloudsync/session-status', ['GET'], 'buffered'],
    ['/api/session-cloudsync/perf', ['GET'], 'buffered'],
    ['/api/session-cloudsync/config', ['GET'], 'buffered'],
    ['/api/session-cloudsync/agreement', ['GET'], 'buffered'],
    ['/api/session-cloudsync/events', ['GET'], 'buffered'],
    ['/api/session-cloudsync/setup', ['GET'], 'buffered'],
    ['/api/session-cloudsync/workspaces', ['GET'], 'buffered'],
    ['/api/session-cloudsync/test', ['POST'], 'buffered'],
    ['/api/session-cloudsync/probe', ['POST'], 'buffered'],
    ['/api/session-cloudsync/verify-passphrase', ['POST'], 'buffered'],
    ['/api/session-cloudsync/workspaces/resolve', ['POST'], 'buffered'],
    ['/api/session-cloudsync/workspaces/create', ['POST'], 'buffered'],
    ['/api/session-cloudsync/directory/pick', ['POST'], 'buffered'],
    ['/api/session-cloudsync/plugin-versions', ['GET'], 'buffered'],
    ['/api/session-cloudsync/plugin-versions/apply', ['POST'], 'buffered'],
    ['/api/session-cloudsync/notes', ['GET', 'POST'], 'buffered'],
    ['/api/session-cloudsync/sync', ['POST'], 'buffered'],
    ['/api/session-cloudsync/session-scope', ['POST'], 'buffered'],
    ['/api/session-cloudsync/toolchain', ['GET'], 'buffered'],
    ['/api/session-cloudsync/attachments/status', ['GET'], 'buffered'],
    ['/api/session-cloudsync/attachments/local-status', ['GET'], 'buffered'],
    ['/api/session-cloudsync/attachments/repair', ['POST'], 'buffered'],
    ['/api/session-cloudsync/cwd', ['POST'], 'buffered'],
    ['/api/session-cloudsync/blocked', ['POST'], 'buffered'],
    ['/api/session-cloudsync/replace', ['POST'], 'buffered'],
    ['/api/session-cloudsync/workspaces/bind', ['POST'], 'buffered'],
  ])
})

test('宿主 API：plugin-versions 返回快照，apply 只接受合法 items', async () => {
  const routes = createHostApi(control({
    pluginVersions: async () => ({
      supported: true,
      generatedAt: 2,
      local: { deviceId: 'dev-1', name: 'dev', plugins: [{ name: 'a', version: '1.0.0', enabled: true }] },
      peers: [{ deviceId: 'dev-2', name: 'peer', plugins: [{ name: 'a', version: '2.0.0', source: 'a@2.0.0', enabled: true }] }],
      emptyPeers: 2,
    }),
    applyPluginVersions: async (items) => items.map((item) => ({
      name: item.name, version: item.version, action: item.action, ok: true,
    })),
  }))
  const snapshot = await bodyOf(await route(routes, '/api/session-cloudsync/plugin-versions').fetch(
    new Request('http://host/api/session-cloudsync/plugin-versions'),
  ))
  assert.equal(snapshot.value.peers[0].name, 'peer')

  const applied = await bodyOf(await route(routes, '/api/session-cloudsync/plugin-versions/apply').fetch(
    new Request('http://host/api/session-cloudsync/plugin-versions/apply', {
      method: 'POST',
      body: JSON.stringify({ items: [{ name: 'a', version: '2.0.0', action: 'update' }] }),
    }),
  ))
  assert.deepEqual(applied.value, [{ name: 'a', version: '2.0.0', action: 'update', ok: true }])

  const bad = await route(routes, '/api/session-cloudsync/plugin-versions/apply').fetch(
    new Request('http://host/api/session-cloudsync/plugin-versions/apply', {
      method: 'POST', body: JSON.stringify({ items: [{ name: 'a' }] }),
    }),
  )
  assert.equal(bad.status, 400)
})

test('宿主 API：notes GET/POST 走同一个精确路由', async () => {
  const routes = createHostApi(control({
    notes: async (sessionId) => ({
      sessionId, deviceId: 'dev-1', workspaceKey: 'ws-1',
      threads: [{
        threadId: 'note-1', scope: 'workspace', scopeKey: 'ws-1', storage: 'vault',
        latest: {
          id: 'note-1', at: 1, scope: 'workspace', scopeKey: 'ws-1', storage: 'vault',
          deviceId: 'dev-1', authorKind: 'user', title: 't', summary: 's', text: 'x',
          tags: [], pinned: false, threadId: 'note-1',
        },
        notes: [],
      }],
      pending: 0,
    }),
  }))
  const entry = route(routes, '/api/session-cloudsync/notes')
  assert.deepEqual([...entry.methods], ['GET', 'POST'])
  const get = await bodyOf(await entry.fetch(new Request('http://host/api/session-cloudsync/notes?sessionId=s-1')))
  assert.equal(get.value.threads[0].threadId, 'note-1')
  const post = await bodyOf(await entry.fetch(new Request('http://host/api/session-cloudsync/notes', {
    method: 'POST',
    body: JSON.stringify({ sessionId: 's-1', action: 'write', storage: 'vault', scope: 'workspace', text: 'hello' }),
  })))
  assert.equal(post.value.text, 'hello')
  const bad = await entry.fetch(new Request('http://host/api/session-cloudsync/notes', {
    method: 'POST', body: JSON.stringify({ sessionId: 's-1', action: 'write' }),
  }))
  assert.equal(bad.status, 400)
})

test('宿主 API：config 返回单一快照', async () => {
  const routes = createHostApi(control())
  const response = await route(routes, '/api/session-cloudsync/config').fetch(
    new Request('http://host/api/session-cloudsync/config'),
  )
  assert.equal(response.status, 200)
  const body = await bodyOf(response)
  assert.equal(body.value.schemaVersion, 2)
  assert.deepEqual(body.value.selection, { uploadRootIds: [], pull: { mode: 'bound-workspaces' } })
})

test('宿主 API：agreement 返回文档 hash、生效日期和正文', async () => {
  const routes = createHostApi(control())
  const response = await route(routes, '/api/session-cloudsync/agreement').fetch(
    new Request('http://host/api/session-cloudsync/agreement'),
  )
  assert.equal(response.status, 200)
  const body = await bodyOf(response)
  assert.match(body.value.hash, /^[a-f0-9]{64}$/)
  assert.equal(body.value.version, '2026-10-28')
  assert.match(body.value.markdown, /dsh-session-cloudsync 使用协议/)
})

test('宿主 API：status 返回快照且禁止缓存', async () => {
  const routes = createHostApi(control())
  const response = await route(routes, '/api/session-cloudsync/status').fetch(
    new Request('http://host/api/session-cloudsync/status'),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await bodyOf(response)).value.revision, 3)
})

test('宿主 API：perf 返回本机聚合快照', async () => {
  const routes = createHostApi(control({
    perf: {
      schemaVersion: 1,
      active: false,
      latest: { wallMs: 12 },
      recent: [],
      environment: { plugin: 'dsh-session-cloudsync' },
    },
  }))
  const response = await route(routes, '/api/session-cloudsync/perf').fetch(
    new Request('http://host/api/session-cloudsync/perf'),
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await bodyOf(response)).value.latest.wallMs, 12)
})

test('宿主 API：events 返回 text/event-stream', async () => {
  const routes = createHostApi(control())
  const response = await route(routes, '/api/session-cloudsync/events').fetch(
    new Request('http://host/api/session-cloudsync/events?until=idle'),
  )
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
})

test('宿主 API：setup 只返回非敏感字段', async () => {
  const routes = createHostApi(control())
  const response = await route(routes, '/api/session-cloudsync/setup').fetch(
    new Request('http://host/api/session-cloudsync/setup'),
  )
  assert.equal(response.status, 200)
  const body = await bodyOf(response)
  assert.equal(JSON.stringify(body).includes('token-value'), false)
})

test('宿主 API：workspaces 返回会话选择列表', async () => {
  const routes = createHostApi(control())
  const response = await route(routes, '/api/session-cloudsync/workspaces').fetch(
    new Request('http://host/api/session-cloudsync/workspaces'),
  )
  assert.equal(response.status, 200)
  const body = await bodyOf(response)
  assert.equal(body.value.workspaces[0].rootSessions, 2)
  assert.equal(body.value.sessions[0].sessionId, 'session-a')
  assert.deepEqual(body.value.syncSessionIds, [])
})

test('宿主 API：workspaces 读取失败时返回 500', async () => {
  const routes = createHostApi(control({
    workspaces: async () => { throw new Error('无法读取工作区') },
  }))
  const response = await route(routes, '/api/session-cloudsync/workspaces').fetch(
    new Request('http://host/api/session-cloudsync/workspaces'),
  )
  assert.equal(response.status, 500)
  const body = await bodyOf(response)
  assert.equal(body.ok, false)
  assert.equal(body.error.message, '无法读取工作区')
})

test('宿主 API：test 用请求体里的 serverUrl 探测，不读控制面配置', async () => {
  let seen = ''
  const routes = createHostApi(control({
    test: async (serverUrl) => {
      seen = serverUrl
      return { ok: true, version: '0.0.0', protocol: 1 }
    },
  }))
  const response = await route(routes, '/api/session-cloudsync/test').fetch(
    new Request('http://host/api/session-cloudsync/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverUrl: '  http://127.0.0.1:8787  ' }),
    }),
  )
  assert.equal(response.status, 200)
  assert.equal(seen, 'http://127.0.0.1:8787')
  assert.deepEqual((await bodyOf(response)).value, { ok: true, version: '0.0.0', protocol: 1 })
})

test('宿主 API：test 缺少 serverUrl 时返回 400', async () => {
  const routes = createHostApi(control())
  const response = await route(routes, '/api/session-cloudsync/test').fetch(
    new Request('http://host/api/session-cloudsync/test', { method: 'POST' }),
  )
  assert.equal(response.status, 400)
  const body = await bodyOf(response)
  assert.equal(body.ok, false)
  assert.equal(body.error.message, '需要 serverUrl')
})

test('宿主 API：sync 返回控制器结果', async () => {
  const result = { ok: false, code: 'already-running', message: '同步正在进行', status: { running: true } }
  const routes = createHostApi(control({ syncNow: async () => result }))
  const response = await route(routes, '/api/session-cloudsync/sync').fetch(
    new Request('http://host/api/session-cloudsync/sync', { method: 'POST' }),
  )
  assert.equal(response.status, 200)
  assert.deepEqual((await bodyOf(response)).value, result)
})

test('宿主 API：cwd 决策按 sessionId/action 调用控制面', async () => {
  let seen = ''
  let seenAction = ''
  const routes = createHostApi(control({
    cwdDecision: async (sessionId, action) => {
      seen = sessionId
      seenAction = action
      return { ok: true, status: 'corrected' }
    },
  }))
  const response = await route(routes, '/api/session-cloudsync/cwd').fetch(
    new Request('http://host/api/session-cloudsync/cwd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-cwd', action: 'fix' }),
    }),
  )
  assert.equal(response.status, 200)
  assert.equal(seen, 'session-cwd')
  assert.equal(seenAction, 'fix')
  assert.deepEqual((await bodyOf(response)).value, { ok: true, status: 'corrected' })
})

test('宿主 API：blocked 决策按 sessionId/action 调用控制面', async () => {
  let seen = ''
  let seenAction = ''
  let seenCreatedAt
  const routes = createHostApi(control({
    resolveBlocked: async (sessionId, action, createdAt) => {
      seen = sessionId
      seenAction = action
      seenCreatedAt = createdAt
      return { ok: true }
    },
  }))
  const response = await route(routes, '/api/session-cloudsync/blocked').fetch(
    new Request('http://host/api/session-cloudsync/blocked', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-blocked', action: 'ignore', createdAt: 42, formatVersion: 4 }),
    }),
  )
  assert.equal(response.status, 200)
  assert.equal(seen, 'session-blocked')
  assert.equal(seenAction, 'ignore')
  assert.equal(seenCreatedAt, 42)
  assert.deepEqual((await bodyOf(response)).value, { ok: true })

  const restored = await route(routes, '/api/session-cloudsync/blocked').fetch(
    new Request('http://host/api/session-cloudsync/blocked', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-blocked', action: 'restore', createdAt: 42, formatVersion: 4 }),
    }),
  )
  assert.equal(restored.status, 200)
  assert.equal(seenAction, 'restore')

  const removedForce = await route(routes, '/api/session-cloudsync/blocked').fetch(
    new Request('http://host/api/session-cloudsync/blocked', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-blocked', action: 'force', createdAt: 42, formatVersion: 4 }),
    }),
  )
  assert.equal(removedForce.status, 400)
})

test('宿主 API：replace 按 sessionId 生成覆盖计划', async () => {
  let seen = ''
  const routes = createHostApi(control({
    prepareReplace: async (sessionId) => {
      seen = sessionId
      return {
        sessionId,
        scriptPath: '/tmp/replace.mjs',
        command: 'node "/tmp/replace.mjs"',
        backupRoot: '/tmp/backups',
        steps: ['一', '二'],
      }
    },
  }))
  const response = await route(routes, '/api/session-cloudsync/replace').fetch(
    new Request('http://host/api/session-cloudsync/replace', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-replace' }),
    }),
  )
  assert.equal(response.status, 200)
  assert.equal(seen, 'session-replace')
  assert.equal((await bodyOf(response)).value.scriptPath, '/tmp/replace.mjs')
})

test('宿主 API：toolchain 返回环境事实并透传 refresh', async () => {
  let seen = null
  const routes = createHostApi(control({
    environmentFacts: async (refresh) => {
      seen = refresh
      return {
        os: { platform: 'win32', arch: 'x64', release: '10.0' },
        dsh: { version: '0.2.2', profile: 'web', sessionFormatVersion: 4 },
        node: 'v24.20.0',
        workspaces: [],
        toolchain: [{ name: 'node', version: 'v24.20.0', path: 'C:/node.exe', source: 'auto' }],
      }
    },
  }))
  const response = await route(routes, '/api/session-cloudsync/toolchain').fetch(
    new Request('http://host/api/session-cloudsync/toolchain?refresh=1'),
  )
  assert.equal(response.status, 200)
  assert.equal(seen, true)
  assert.equal((await bodyOf(response)).value.toolchain[0].name, 'node')
})

test('宿主 API：attachments/status 按 sessionId 返回只读对账', async () => {
  let seen = ''
  const routes = createHostApi(control({
    attachmentStatus: async (sessionId) => {
      seen = sessionId
      return {
        sessionId, attachmentIndexSupported: true,
        localReferenced: 5, localPresent: 4, localMissing: 1,
        serverIndexed: 3, serverTooLarge: 0, pendingBackfill: 1,
      }
    },
  }))
  const ok = await route(routes, '/api/session-cloudsync/attachments/status').fetch(
    new Request('http://host/api/session-cloudsync/attachments/status?sessionId=session-attach'),
  )
  assert.equal(ok.status, 200)
  assert.equal(seen, 'session-attach')
  assert.equal((await bodyOf(ok)).value.pendingBackfill, 1)
  const bad = await route(routes, '/api/session-cloudsync/attachments/status').fetch(
    new Request('http://host/api/session-cloudsync/attachments/status'),
  )
  assert.equal(bad.status, 400)
})

test('宿主 API：attachments/local-status 只返回本机预检', async () => {
  let seen = ''
  const routes = createHostApi(control({
    localAttachmentStatus: async (sessionId) => {
      seen = sessionId
      return { sessionId, localReferenced: 3, localPresent: 1, localMissing: 2 }
    },
  }))
  const response = await route(routes, '/api/session-cloudsync/attachments/local-status').fetch(
    new Request('http://host/api/session-cloudsync/attachments/local-status?sessionId=session-local'),
  )
  assert.equal(response.status, 200)
  assert.equal(seen, 'session-local')
  assert.deepEqual((await bodyOf(response)).value, {
    sessionId: 'session-local', localReferenced: 3, localPresent: 1, localMissing: 2,
  })
})

test('宿主 API：attachments/repair 调用控制面并校验 sessionId', async () => {
  let seen = ''
  const routes = createHostApi(control({
    repairAttachments: async (sessionId) => {
      seen = sessionId
      return { sessionId, scanned: 2, missing: 1, downloaded: 1, failed: [] }
    },
  }))
  const ok = await route(routes, '/api/session-cloudsync/attachments/repair').fetch(
    new Request('http://host/api/session-cloudsync/attachments/repair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-repair' }),
    }),
  )
  assert.equal(ok.status, 200)
  assert.equal(seen, 'session-repair')
  const body = await bodyOf(ok)
  assert.equal(body.value.scanned, 2)
  assert.equal(body.value.downloaded, 1)

  const bad = await route(routes, '/api/session-cloudsync/attachments/repair').fetch(
    new Request('http://host/api/session-cloudsync/attachments/repair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
  )
  assert.equal(bad.status, 400)
})

test('宿主 API：cwd 决策缺少 action 时返回 400', async () => {
  const routes = createHostApi(control())
  const response = await route(routes, '/api/session-cloudsync/cwd').fetch(
    new Request('http://host/api/session-cloudsync/cwd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-cwd' }),
    }),
  )
  assert.equal(response.status, 400)
})

test('宿主 API：sync 抛错时返回 500 与分类', async () => {
  const routes = createHostApi(control({
    syncNow: async () => { throw new SyncHttpError('服务端 503', 503) },
  }))
  const response = await route(routes, '/api/session-cloudsync/sync').fetch(
    new Request('http://host/api/session-cloudsync/sync', { method: 'POST' }),
  )
  assert.equal(response.status, 500)
  const body = await bodyOf(response)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'server')
  assert.equal(body.error.message, '服务端 503')
})

test('宿主 API：probe 用请求体里的地址与 token 调用控制面', async () => {
  let seen
  const routes = createHostApi(control({
    probe: async (serverUrl, token) => {
      seen = [serverUrl, token]
      return { ok: true, probe: { health: { version: '0.1.3', protocols: [3], capabilities: [] }, me: { role: 'device', device: { deviceId: 'd1', label: 'laptop', createdAt: 1 } } } }
    },
  }))
  const response = await route(routes, '/api/session-cloudsync/probe').fetch(
    new Request('http://host/api/session-cloudsync/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverUrl: 'http://127.0.0.1:8787', token: 'tok' }),
    }),
  )
  assert.equal(response.status, 200)
  assert.deepEqual(seen, ['http://127.0.0.1:8787', 'tok'])
  assert.equal((await bodyOf(response)).value.probe.me.device.label, 'laptop')
})

test('宿主 API：probe 缺 serverUrl 时返回 400，空 token 放行', async () => {
  let seen
  const routes = createHostApi(control({
    probe: async (serverUrl, token) => {
      seen = [serverUrl, token]
      return { ok: true, probe: { health: { version: '0.1.3', protocols: [3], capabilities: [] }, me: { role: 'device', device: { deviceId: 'd1', label: 'laptop', createdAt: 1 } } } }
    },
  }))
  const missing = await route(routes, '/api/session-cloudsync/probe').fetch(
    new Request('http://host/api/session-cloudsync/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
  )
  assert.equal(missing.status, 400)
  assert.equal((await bodyOf(missing)).error.message, '需要 serverUrl')
  const emptyToken = await route(routes, '/api/session-cloudsync/probe').fetch(
    new Request('http://host/api/session-cloudsync/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverUrl: 'http://127.0.0.1:8787', token: '' }),
    }),
  )
  assert.equal(emptyToken.status, 200)
  assert.deepEqual(seen, ['http://127.0.0.1:8787', ''])
})

test('宿主 API：verify-passphrase 与 workspaces 工具路由', async () => {
  let passSeen
  const routes = createHostApi(control({
    verifyPassphrase: async (serverUrl, token, passphrase) => {
      passSeen = [serverUrl, token, passphrase]
      return { ok: true, verified: true }
    },
    resolveWorkspacePath: async (path) => ({
      path, mode: 'create', exists: false, isDirectory: false, writable: false,
      parentExists: true, parentWritable: true, rootExists: true, sameOs: true,
    }),
    createWorkspace: async (path, title) => ({ path, title: title ?? "x", created: true }),
    pickDirectory: async () => ({ kind: 'native', path: 'D:/work' }),
  }))
  const verified = await route(routes, '/api/session-cloudsync/verify-passphrase').fetch(
    new Request('http://host/api/session-cloudsync/verify-passphrase', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverUrl: 'http://127.0.0.1:8787', token: 'tok', passphrase: 'p' }),
    }),
  )
  assert.equal(verified.status, 200)
  assert.deepEqual(passSeen, ['http://127.0.0.1:8787', 'tok', 'p'])

  const resolved = await route(routes, '/api/session-cloudsync/workspaces/resolve').fetch(
    new Request('http://host/api/session-cloudsync/workspaces/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'D:/work/x' }),
    }),
  )
  assert.equal((await bodyOf(resolved)).value.mode, 'create')

  const created = await route(routes, '/api/session-cloudsync/workspaces/create').fetch(
    new Request('http://host/api/session-cloudsync/workspaces/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'D:/work/x', title: 'x' }),
    }),
  )
  assert.equal((await bodyOf(created)).value.title, 'x')

  const picked = await route(routes, '/api/session-cloudsync/directory/pick').fetch(
    new Request('http://host/api/session-cloudsync/directory/pick', { method: 'POST' }),
  )
  assert.equal((await bodyOf(picked)).value.kind, 'native')
})
