import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SyncController } from '../src/controller.ts'

/** 造一个任务视图。 */
function task(overrides = {}) {
  return {
    ordinal: 0,
    sessionId: 's1',
    rootId: 's1',
    depth: 0,
    direction: 'push',
    state: 'queued',
    reason: 'local-ahead',
    relation: 'plan.local-ahead',
    totalEvents: 1,
    doneEvents: 0,
    progress: 0,
    ...overrides,
  }
}

/** 造一个可控时钟与记录器的任务模式控制器。 */
function createController(overrides = {}) {
  let now = 1_000
  const persists = []
  const tasks = overrides.tasks ?? {
    scan: async () => ({ tasks: [] }),
    execute: async () => ({ state: 'done' }),
  }
  const controller = new SyncController({
    tasks,
    persist: (state) => { persists.push(state) },
    configuration: overrides.configuration ?? (() => ({ configured: true })),
    intervalMs: overrides.intervalMs ?? 60_000,
    nonRetryable: overrides.nonRetryable,
    initial: overrides.initial,
    deviceLease: overrides.deviceLease,
    now: () => now,
  })
  return {
    controller,
    persists,
    advance: (ms) => { now += ms },
    setNow: (value) => { now = value },
  }
}

/** 固定任务表与执行器的 runner。 */
function runner(tasks, execute = async () => ({ state: 'done' }), extra = {}) {
  return {
    scan: async () => ({ tasks }),
    execute,
    ...extra,
  }
}

test('控制器：手动任务模式先完成全部校验再执行', async () => {
  const events = []
  let releaseScan
  const scanGate = new Promise((resolve) => { releaseScan = resolve })
  const tasks = [
    task({ ordinal: 0, sessionId: 's1', direction: 'push', relation: 'plan.local-ahead' }),
    task({ ordinal: 1, sessionId: 's2', direction: 'pull', relation: 'plan.remote-ahead' }),
  ]
  const controller = new SyncController({
    tasks: {
      scan: async (mode, hooks) => {
        events.push('scan:start')
        hooks.setTasks(tasks.map((item) => ({ ...item, state: 'checking' })))
        hooks.setScan(0, 2)
        await scanGate
        hooks.setTasks(tasks)
        hooks.setScan(2, 2)
        events.push('scan:done')
        return { tasks }
      },
      execute: async (current, update) => {
        events.push('execute:' + current.sessionId)
        update({ state: 'running', totalEvents: 1, doneEvents: 1, progress: 1 })
        return { state: 'done', totalEvents: 1, doneEvents: 1 }
      },
    },
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  const running = controller.run({ manual: true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events, ['scan:start'])
  assert.deepEqual(controller.snapshot().run.tasks.map((item) => item.state), ['checking', 'checking'])
  releaseScan()
  const result = await running
  assert.deepEqual(events, ['scan:start', 'scan:done', 'execute:s2', 'execute:s1'])
  assert.equal(result.ok, true)
  assert.equal(result.status.run.mode, 'manual')
  assert.deepEqual(result.status.run.tasks.map((item) => item.state), ['done', 'done'])
})

test('控制器：写入阶段不把下载进度和事件数清零', async () => {
  let controller
  controller = new SyncController({
    tasks: runner([task({ sessionId: 's1', direction: 'pull', state: 'queued', relation: 'plan.remote-ahead', reason: 'remote-ahead', totalEvents: 0, doneEvents: 0 })], async (_current, update) => {
      update({ progress: 0.4, totalEvents: 10, doneEvents: 4, stage: 'downloading' })
      const during = controller.snapshot().run.tasks[0]
      assert.equal(during.totalEvents, 10)
      assert.equal(during.doneEvents, 4)
      update({ progress: 0, stage: 'applying' })
      const writing = controller.snapshot().run.tasks[0]
      assert.equal(writing.totalEvents, 10)
      assert.equal(writing.doneEvents, 4)
      assert.equal(writing.progress, 0.4)
      assert.equal(writing.stage, 'applying')
      return { state: 'done', totalEvents: 10, doneEvents: 10 }
    }),
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  const running = await controller.run({ manual: true })
  assert.equal(running.ok, true)
  assert.equal(running.status.run.tasks[0].state, 'done')
})

test('控制器：任务模式保留失败任务并进入退避，手动重试跳过退避', async () => {
  let fail = true
  let executeCalls = 0
  const fixture = createController({
    tasks: runner([task()], async () => {
      executeCalls += 1
      return fail
        ? { state: 'failed', kind: 'server', error: '服务端 503' }
        : { state: 'done' }
    }),
  })
  const first = await fixture.controller.run({ manual: true })
  assert.equal(first.ok, false)
  assert.equal(first.status.lastSuccess, null)
  assert.equal(first.status.retryCount, 1)
  assert.equal(first.status.lastError.kind, 'server')
  assert.equal(first.status.lastError.message, '服务端 503')
  assert.equal(first.status.nextRetryAt, 1_000 + 120_000)
  assert.equal(first.status.run.tasks.length, 1)
  assert.equal(first.status.run.tasks[0].state, 'failed')
  assert.equal(first.status.run.tasks[0].error, '服务端 503')

  fixture.advance(30_000)
  const skipped = await fixture.controller.run()
  assert.equal(skipped.ok, false)
  assert.equal(skipped.code, 'backoff')
  assert.equal(executeCalls, 1)

  fail = false
  const manual = await fixture.controller.run({ manual: true })
  assert.equal(manual.ok, true)
  assert.equal(executeCalls, 2)
  assert.equal(manual.status.retryCount, 0)
  assert.equal(manual.status.nextRetryAt, null)
  assert.equal(manual.status.lastError, null)
  assert.equal(manual.status.lastSuccess, 31_000)
})

test('控制器：不可重试错误至少退避 5 分钟', async () => {
  const fixture = createController({
    tasks: runner([task()], async () => ({ state: 'failed', kind: 'auth', error: 'token 无效' })),
  })
  const result = await fixture.controller.run()
  assert.equal(result.ok, false)
  assert.equal(result.status.lastError.kind, 'auth')
  assert.equal(result.status.nextRetryAt, 1_000 + 5 * 60_000)
})

test('控制器：任务模式的 diverged 失败也会稳定进入 blocked', async () => {
  const fixture = createController({
    tasks: runner([task({ sessionId: 'bad', createdAt: 10, formatVersion: 4 })], async () => ({
      state: 'failed',
      error: '共享前缀事件 seq 5342 不一致（diverged）',
      kind: 'diverged',
      createdAt: 10,
      formatVersion: 4,
    })),
  })
  const result = await fixture.controller.run({ manual: true })
  assert.equal(result.ok, false)
  assert.equal(fixture.controller.isBlocked('bad', 10, 4), true)
  const session = result.status.sessions.find((item) => item.sessionId === 'bad')
  assert.equal(session.relation, 'plan.history-diverged')
  assert.equal(session.execution.outcome, 'exec.blocked')
  assert.equal(session.execution.error.kind, 'diverged')
  assert.equal(session.execution.error.message, '共享前缀事件 seq 5342 不一致（diverged）')
})

test('控制器：任务抛出的 diverged 错误保留 kind 并投影到 execution.error', async () => {
  const fixture = createController({
    tasks: runner([task({
      sessionId: 'bad-throw', direction: 'pull', reason: 'remote-ahead', relation: 'plan.remote-ahead',
      createdAt: 10, formatVersion: 4,
    })], async () => { throw new Error('共享前缀事件 seq 5342 不一致（diverged）') }),
  })
  const result = await fixture.controller.run({ manual: true })
  assert.equal(result.ok, false)
  const current = result.status.run.tasks[0]
  const session = result.status.sessions.find((item) => item.sessionId === 'bad-throw')
  assert.equal(current.state, 'failed')
  assert.equal(current.kind, 'diverged')
  assert.equal(current.outcome, 'exec.blocked')
  assert.equal(current.relation, 'plan.history-diverged')
  assert.equal(session.execution.error.kind, 'diverged')
  assert.equal(session.relation, 'plan.history-diverged')
  assert.equal(fixture.controller.isBlocked('bad-throw', 10, 4), true)
})

test('控制器：执行前占住拉取会话，结束后释放（异常也释放）', async () => {
  const events = []
  const tasks = [task({ direction: 'pull', reason: 'remote-ahead', relation: 'plan.remote-ahead' })]
  const make = (fail) => new SyncController({
    tasks: runner(tasks, async () => {
      events.push('execute')
      if (fail) throw new Error('boom')
      return { state: 'done', totalEvents: 1, doneEvents: 1 }
    }, {
      hold: async (list) => { events.push('hold:' + list.map((item) => item.sessionId).join(',')) },
      releaseHolds: async () => { events.push('release') },
    }),
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  const ok = await make(false).run({ manual: true })
  assert.equal(ok.ok, true)
  assert.deepEqual(events, ['hold:s1', 'execute', 'release'])

  events.length = 0
  const failed = await make(true).run({ manual: true })
  assert.equal(failed.ok, false)
  assert.deepEqual(events, ['hold:s1', 'execute', 'release'])
})

test('控制器：规划即发布 remote-ahead，hold 失败保留 relation 并显式记 write-owned', async () => {
  let releaseScan
  const gate = new Promise((resolve) => { releaseScan = resolve })
  const planned = task({
    sessionId: 's-pull', direction: 'pull', state: 'checking', reason: 'remote-ahead',
    relation: 'plan.remote-ahead', totalEvents: 3, localLastSeq: 3, remoteLastSeq: 6,
  })
  let controller
  controller = new SyncController({
    tasks: {
      scan: async (_mode, hooks) => {
        hooks.setTasks([planned])
        await gate
        return { tasks: [{ ...planned, state: 'queued' }] }
      },
      hold: async () => [{
        sessionId: 's-pull', message: 'already owned by an active write handle', outcome: 'exec.write-owned',
      }],
      releaseHolds: async () => {},
      execute: async () => { throw new Error('不应执行被 hold 的任务') },
    },
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  const running = controller.run({ manual: true })
  await new Promise((resolve) => setImmediate(resolve))
  const during = controller.snapshot().sessions.find((session) => session.sessionId === 's-pull')
  assert.equal(during.relation, 'plan.remote-ahead')
  assert.equal(during.execution.phase, 'exec.queued')
  assert.equal(during.resolution, null)
  releaseScan()
  const result = await running
  assert.equal(result.ok, true)
  const after = result.status.sessions.find((session) => session.sessionId === 's-pull')
  assert.equal(after.relation, 'plan.remote-ahead')
  assert.equal(after.execution.outcome, 'exec.write-owned')
  assert.equal(after.execution.error.kind, 'write-owned')
  assert.match(after.execution.error.message, /already owned/u)
  assert.equal(result.status.run.tasks.find((item) => item.sessionId === 's-pull').state, 'deferred')
})

test('控制器：pull 优先于 push，每个 pull 完成立即按会话释放并恢复 in-sync', async () => {
  const events = []
  const tasks = [
    task({ ordinal: 0, sessionId: 'push-1', direction: 'push', relation: 'plan.local-ahead' }),
    task({ ordinal: 1, sessionId: 'pull-1', direction: 'pull', relation: 'plan.remote-ahead', reason: 'remote-ahead' }),
    task({ ordinal: 2, sessionId: 'pull-2', depth: 1, direction: 'pull', relation: 'plan.local-missing', reason: 'local-missing' }),
  ]
  let controller
  controller = new SyncController({
    tasks: runner(tasks, async (current) => {
      events.push('execute:' + current.sessionId)
      if (current.sessionId === 'push-1') {
        const settled = controller.snapshot().sessions.find((session) => session.sessionId === 'pull-1')
        assert.equal(settled.relation, 'plan.in-sync')
        assert.equal(settled.execution.outcome, 'exec.succeeded')
      }
      return { state: 'done', totalEvents: current.totalEvents, doneEvents: current.totalEvents }
    }, {
      hold: async () => { events.push('hold'); return [] },
      releaseHold: async (id) => { events.push('release:' + id) },
      releaseHolds: async () => { events.push('releaseAll') },
    }),
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  const result = await controller.run({ manual: true })
  assert.equal(result.ok, true)
  assert.deepEqual(events, [
    'hold',
    'execute:pull-1', 'release:pull-1',
    'execute:pull-2', 'release:pull-2',
    'execute:push-1',
    'releaseAll',
  ])
  assert.equal(result.status.sessions.find((session) => session.sessionId === 'pull-1').relation, 'plan.in-sync')
  assert.equal(result.status.sessions.find((session) => session.sessionId === 'pull-2').relation, 'plan.in-sync')
  assert.equal(result.status.sessions.find((session) => session.sessionId === 'push-1').relation, 'plan.in-sync')
})

test('控制器：分叉是 history-diverged relation，用户决定映射为 local-only', async () => {
  let scanTasks = [task({
    sessionId: 'div', createdAt: 10, formatVersion: 4,
  })]
  const fixture = createController({
    tasks: {
      scan: async () => ({ tasks: scanTasks }),
      execute: async () => ({
        state: 'failed', kind: 'diverged', error: '共享前缀不一致（diverged）',
        createdAt: 10, formatVersion: 4,
      }),
    },
  })
  const result = await fixture.controller.run({ manual: true })
  const blocked = result.status.sessions.find((session) => session.sessionId === 'div')
  assert.equal(blocked.relation, 'plan.history-diverged')
  assert.equal(blocked.resolution, null)
  assert.equal(blocked.execution.outcome, 'exec.blocked')
  assert.deepEqual(blocked.lifecycle, { createdAt: 10, formatVersion: 4 })
  assert.equal(fixture.controller.isBlocked('div', 10, 4), true)
  assert.deepEqual(fixture.persists.at(-1).blocked.map((entry) => entry.sessionId), ['div'])

  fixture.controller.resolveBlocked('div', 'ignore', 10, 4)
  assert.equal(fixture.controller.isBlocked('div', 10, 4), false)
  let after = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 'div')
  assert.equal(after.resolution, 'resolution.local-only')
  assert.deepEqual(fixture.persists.at(-1).blockedDecisions, [{
    sessionId: 'div', action: 'ignore', message: '共享前缀不一致（diverged）', at: 1_000, createdAt: 10, formatVersion: 4,
  }])
  assert.equal(fixture.controller.localOnlyRoots().has('div'), true)

  // 用户已经选择仅本地继续后，同一分叉再次出现也不再锁回 blocked。
  await fixture.controller.run({ manual: true })
  assert.equal(fixture.controller.isBlocked('div', 10, 4), false)
  after = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 'div')
  assert.equal(after.resolution, 'resolution.local-only')

  fixture.controller.restoreBlocked('div', 10, 4)
  assert.equal(fixture.controller.isBlocked('div', 10, 4), true)
  after = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 'div')
  assert.equal(after.resolution, null)
})

test('控制器：成功任务清理该会话的阻塞决定、cwd 警告和未映射记录', async () => {
  let result = {
    state: 'deferred', outcome: 'exec.blocked', relation: 'plan.workspace-unmapped',
    workspaceKey: 'workspace-key-0001', error: '会话未映射', createdAt: 1, formatVersion: 4,
  }
  const fixture = createController({
    initial: {
      revision: 4,
      cwdPending: ['s1'],
      blockedDecisions: [{
        sessionId: 's1', action: 'ignore', message: '历史分叉', at: 10,
        createdAt: 1, formatVersion: 4,
      }],
    },
    tasks: runner([task({
      sessionId: 's1', direction: 'pull', reason: 'remote-ahead', relation: 'plan.remote-ahead',
      createdAt: 1, formatVersion: 4,
    })], async () => result),
  })
  await fixture.controller.run({ manual: true })
  assert.deepEqual(fixture.controller.unmappedSessions().map((entry) => entry.workspaceKey), ['workspace-key-0001'])
  assert.equal(fixture.controller.snapshot().sessions[0].cwdPending, true)
  assert.deepEqual(fixture.persists.at(-1).cwdPending, ['s1'])
  assert.deepEqual(fixture.persists.at(-1).unmapped.map((entry) => entry.workspaceKey), ['workspace-key-0001'])

  result = { state: 'done', outcome: 'exec.succeeded', relation: 'plan.in-sync', cwdNonPortable: true }
  await fixture.controller.run({ manual: true })
  const after = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's1')
  assert.equal(after.cwdPending, true)
  assert.equal(after.resolution, null)
  assert.equal(fixture.controller.unmappedSessions().length, 0)
  assert.deepEqual(fixture.persists.at(-1).cwdPending, ['s1'])

  result = { state: 'done', outcome: 'exec.succeeded', relation: 'plan.in-sync' }
  await fixture.controller.run({ manual: true })
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's1').cwdPending, false)
  assert.equal(fixture.persists.at(-1).cwdPending, undefined)
})

test('控制器：cwd 警告保留到用户处理，clear 后消失', async () => {
  let result = { state: 'done', cwdNonPortable: true }
  const fixture = createController({
    tasks: runner([task({ sessionId: 's-cwd' })], async () => result),
  })
  await fixture.controller.run({ manual: true })
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-cwd').cwdPending, true)
  assert.deepEqual(fixture.persists.at(-1).cwdPending, ['s-cwd'])

  fixture.controller.clearCwdPending('s-cwd')
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-cwd').cwdPending, false)
  assert.deepEqual(fixture.persists.at(-1), { revision: 0 })
})

test('控制器：从状态文件恢复 cwd、blocked、决定与未映射项', () => {
  const fixture = createController({
    initial: {
      revision: 4,
      cwdPending: ['s-cwd'],
      blocked: [{
        sessionId: 's-blocked', kind: 'diverged', message: 'old divergence', at: 10,
        createdAt: 10, formatVersion: 4,
      }],
      blockedDecisions: [{
        sessionId: 's-local', action: 'ignore', message: 'local only', at: 11,
        createdAt: 11, formatVersion: 4,
      }],
      unmapped: [{
        sessionId: 's-unmapped', workspaceKey: 'workspace-key-0001', revision: 5, at: 12,
      }],
    },
  })
  const snapshot = fixture.controller.snapshot()
  const byId = Object.fromEntries(snapshot.sessions.map((session) => [session.sessionId, session]))
  assert.equal(byId['s-cwd'].cwdPending, true)
  assert.equal(byId['s-blocked'].relation, 'plan.history-diverged')
  assert.equal(byId['s-blocked'].resolution, null)
  assert.deepEqual(byId['s-blocked'].lifecycle, { createdAt: 10, formatVersion: 4 })
  assert.equal(byId['s-blocked'].execution.error.message, 'old divergence')
  assert.equal(fixture.controller.isBlocked('s-blocked', 10, 4), true)
  assert.equal(fixture.controller.isBlocked('s-blocked', 11, 4), false)
  assert.equal(byId['s-local'].relation, 'plan.history-diverged')
  assert.equal(byId['s-local'].resolution, 'resolution.local-only')
  assert.equal(fixture.controller.localOnlyRoots().has('s-local'), true)
  assert.equal(byId['s-unmapped'].relation, 'plan.workspace-unmapped')
  assert.equal(byId['s-unmapped'].execution.phase, 'exec.idle')
  assert.deepEqual(fixture.controller.unmappedSessions().map((entry) => entry.workspaceKey), ['workspace-key-0001'])
})

test('控制器：beginApply/endApply 立即落盘并反映在快照里', () => {
  const fixture = createController({ initial: { revision: 3 } })
  fixture.controller.beginApply('s1', 12)
  assert.deepEqual(fixture.controller.snapshot().pending, { sessionId: 's1', targetSeq: 12, at: 1_000 })
  assert.deepEqual(fixture.persists.at(-1), {
    revision: 3, pending: { sessionId: 's1', targetSeq: 12, at: 1_000 },
  })

  fixture.controller.endApply('s1')
  assert.equal(fixture.controller.snapshot().pending, null)
  assert.deepEqual(fixture.persists.at(-1), { revision: 3 })
})

test('控制器：不会用另一个会话的 pending 覆盖未完成的恢复记录', () => {
  const fixture = createController()
  fixture.controller.beginApply('s1', 12)
  assert.throws(() => fixture.controller.beginApply('s2', 3), /尚未完成/u)
  assert.deepEqual(fixture.controller.snapshot().pending, { sessionId: 's1', targetSeq: 12, at: 1_000 })

  fixture.controller.endApply('s2')
  assert.equal(fixture.controller.snapshot().pending.sessionId, 's1')
  fixture.controller.endApply('s1')
  assert.equal(fixture.controller.snapshot().pending, null)
})

test('控制器：subscribe 在状态变化时通知，可取消', async () => {
  const fixture = createController({ tasks: runner([task()]) })
  let calls = 0
  const unsubscribe = fixture.controller.subscribe(() => { calls += 1 })
  await fixture.controller.run()
  assert.ok(calls > 0)
  const afterRun = calls
  unsubscribe()
  fixture.controller.notifyChanged()
  assert.equal(calls, afterRun)
})

test('控制器：并发触发返回 already-running，上一轮结束后才允许下一轮', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let started
  const entered = new Promise((resolve) => { started = resolve })
  const fixture = createController({
    tasks: {
      scan: async () => ({ tasks: [task()] }),
      execute: async () => {
        started()
        await gate
        return { state: 'done' }
      },
    },
  })
  const first = fixture.controller.run({ manual: true })
  await entered
  const second = await fixture.controller.run({ manual: true })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'already-running')
  assert.equal(second.status.running, true)
  release()
  assert.equal((await first).ok, true)
  assert.equal(fixture.controller.snapshot().running, false)
})

test('控制器：未配置时不调用任务扫描，快照带原因', async () => {
  let scanCalls = 0
  const fixture = createController({
    configuration: () => ({ configured: false, reason: 'passphrase 未配置' }),
    tasks: {
      scan: async () => { scanCalls += 1; return { tasks: [] } },
      execute: async () => ({ state: 'done' }),
    },
  })
  const result = await fixture.controller.run({ manual: true })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'unconfigured')
  assert.equal(result.message, 'passphrase 未配置')
  assert.equal(result.status.configured, false)
  assert.equal(result.status.reason, 'passphrase 未配置')
  assert.equal(result.status.lastAttempt, null)
  assert.equal(scanCalls, 0)
})

test('控制器：租约视图原样进入快照，任务执行结果照常投影', async () => {
  const fixture = createController({
    deviceLease: () => ({ state: 'foreign', error: 'held by other' }),
    tasks: runner([task({ direction: 'pull', relation: 'plan.remote-ahead', reason: 'remote-ahead', totalEvents: 2 })],
      async () => ({ state: 'done', totalEvents: 2, doneEvents: 2 })),
  })
  const result = await fixture.controller.run()
  assert.equal(result.ok, true)
  assert.equal(result.status.deviceLease.state, 'foreign')
  assert.equal(result.status.sessions[0].execution.doneEvents, 2)
})

test('控制器：runTasks 走单会话任务路径且保留下发顺序', async () => {
  const events = []
  const fixture = createController({
    tasks: runner([], async (current) => {
      events.push('execute:' + current.sessionId)
      return { state: 'done', totalEvents: current.totalEvents, doneEvents: current.totalEvents }
    }, {
      hold: async () => { events.push('hold'); return [] },
      releaseHolds: async () => { events.push('release') },
    }),
  })
  const result = await fixture.controller.runTasks([task({
    sessionId: 's-only', relation: 'plan.remote-ahead', reason: 'remote-ahead', direction: 'pull', totalEvents: 2,
  })], { manual: true })
  assert.equal(result.ok, true)
  assert.deepEqual(events, ['hold', 'execute:s-only', 'release'])
  assert.equal(result.status.run.scope, 'session')
  assert.equal(result.status.run.mode, 'manual')
  assert.equal(result.status.run.tasks[0].state, 'done')
  assert.equal(result.status.sessions[0].relation, 'plan.in-sync')
})
