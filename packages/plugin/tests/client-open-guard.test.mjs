import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { installClientLoader } from './helpers/client-loader.mjs'

/** 造一个足够让客户端 apply 跑起来的 React 替身。 */
const React = {
  createElement: (...args) => ({ args }),
  useCallback: (fn) => fn,
  useEffect: (fn) => fn,
  useRef: (value) => ({ current: value }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
}

test('客户端 openSession guard：拦冷危险会话、放行 live/安全/未知目标，dispose 还原', async () => {
  for (const legacy of [false, true]) {
  const status = {
    schemaVersion: 3,
    statusVersion: 1,
    configured: true,
    reason: null,
    running: false,
    run: { id: 1, trigger: 'auto', state: 'finished', startedAt: 1, finishedAt: 2 },
    scheduler: { autoSync: false, intervalMs: 60_000, nextRunAt: null, backoffUntil: null },
    deviceLease: { state: 'held' },
    lastAttempt: 1,
    lastSuccess: 2,
    lastError: null,
    retryCount: 0,
    nextRetryAt: null,
    pending: null,
    revision: 0,
    sessions: [
      {
        sessionId: 'cold-danger', relation: 'plan.remote-ahead',
        execution: { phase: 'exec.queued', outcome: 'exec.blocked', direction: 'pull', totalEvents: 0, doneEvents: 0 },
        resolution: null, live: false, tailOpen: false,
        cwdPending: false, pending: { upload: 0, download: 3 },
        totalEvents: 0, doneEvents: 0, updatedAt: 2,
      },
      {
        sessionId: 'cold-safe', relation: 'plan.in-sync',
        execution: { phase: 'exec.finished', outcome: 'exec.succeeded', totalEvents: 0, doneEvents: 0 },
        resolution: null, live: false, tailOpen: false,
        cwdPending: false, pending: { upload: 0, download: 0 },
        totalEvents: 0, doneEvents: 0, updatedAt: 2,
      },
      {
        sessionId: 'live-danger', relation: 'plan.remote-ahead',
        execution: { phase: 'exec.running', direction: 'pull', totalEvents: 0, doneEvents: 0 },
        resolution: null, live: true, tailOpen: false,
        cwdPending: false, pending: { upload: 0, download: 3 },
        totalEvents: 0, doneEvents: 0, updatedAt: 2,
      },
    ],
  }
  const calls = []
  const workspace = {
    openSession(target) {
      calls.push(target)
    },
  }
  const originalOpenSession = workspace.openSession
  const disposers = []
  const ctx = {
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    get(name) {
      return name === 'uiWorkspace' ? workspace : undefined
    },
    effect(fn) {
      const disposer = fn()
      disposers.push(disposer)
      return disposer
    },
    inject(_deps, callback) {
      callback(ctx)
    },
    slots: {
      inject() {},
      register() { return () => {} },
    },
  }

  let loaded
  const document = {
    visibilityState: 'visible',
    head: { appendChild() {} },
    createElement() {
      return { dataset: {}, style: {}, textContent: '', remove() {} }
    },
    addEventListener() {},
    removeEventListener() {},
  }
  const sandbox = {
    console,
    document,
    fetch: async (url) => {
      const path = String(url)
      if (path.endsWith('/compatibility')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            value: {
              schemaVersion: 1, compatible: true, reason: 'ok', pluginVersion: '0.1.8',
              dshVersion: '0.2.2-rc.1', supportedRange: '>=0.2.1-rc.1 <0.4.0-0',
            },
          }),
        }
      }
      if (path.endsWith('/status')) {
        // 直接返回同一个对象，测试改 status.deviceLease 时客户端能看到。
        return { ok: true, status: 200, json: async () => ({ ok: true, value: status }) }
      }
      if (path.endsWith('/setup')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { configured: true } }) }
      }
      throw new Error(`unexpected fetch ${path}`)
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    TextDecoder,
    Response,
    Request,
    URL,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  const loader = installClientLoader(sandbox, { legacy, react: React })
  await loader.apply(ctx)

  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.notEqual(workspace.openSession, originalOpenSession)

  workspace.openSession('cold-danger')
  assert.equal(calls.length, 0)
  workspace.openSession('cold-safe')
  assert.equal(calls.length, 1)

  // 全局租约 foreign 只限制上传，不阻止打开安全会话或 live 会话。
  status.deviceLease = { state: 'foreign' }
  workspace.openSession('cold-safe')
  assert.equal(calls.length, 2)
  workspace.openSession('live-danger')
  assert.equal(calls.length, 3)
  workspace.openSession('cold-danger')
  assert.equal(calls.length, 3)
  status.deviceLease = { state: 'held' }
  workspace.openSession('cold-safe')
  assert.equal(calls.length, 4)
  workspace.openSession({ parentSessionId: 'p', childSessionId: 'cold-danger' })
  assert.equal(calls.length, 4)
  workspace.openSession('unknown-session')
  assert.equal(calls.length, 5)

  for (const dispose of disposers.reverse()) {
    if (typeof dispose === 'function') await dispose()
  }
  assert.equal(workspace.openSession, originalOpenSession)
  workspace.openSession('cold-danger')
  assert.equal(calls.length, 6)
  }
})
