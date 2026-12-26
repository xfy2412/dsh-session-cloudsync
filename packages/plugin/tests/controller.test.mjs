import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SyncController } from '../src/controller.ts'

/** 造一个推送结果。 */
function pushReport(sessions) {
  return { configured: true, sessions }
}

/** 造一个拉取结果。 */
function pullReport(sessions, revision) {
  return { configured: true, sessions, revision }
}

/** 造一个可控时钟与记录器的控制器。 */
function createController(overrides = {}) {
  let now = 1_000
  const persists = []
  const calls = { push: 0, pull: 0 }
  const push = overrides.push ?? (async () => pushReport([]))
  const pull = overrides.pull ?? (async () => pullReport([], 0))
  const controller = new SyncController({
    push: async () => {
      calls.push += 1
      return push()
    },
    pull: async (state) => {
      calls.pull += 1
      return pull(state)
    },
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
    calls,
    advance: (ms) => { now += ms },
    setNow: (value) => { now = value },
  }
}

test('控制器：手动任务模式先完成全部校验再执行', async () => {
  const events = []
  let releaseScan
  const scanGate = new Promise((resolve) => { releaseScan = resolve })
  const tasks = [
    { ordinal: 0, sessionId: 's1', rootId: 's1', depth: 0, direction: 'push', state: 'checking', reason: 'checking', totalEvents: 1, doneEvents: 0, progress: 0 },
    { ordinal: 1, sessionId: 's2', rootId: 's2', depth: 0, direction: 'pull', state: 'checking', reason: 'checking', totalEvents: 1, doneEvents: 0, progress: 0 },
  ]
  const controller = new SyncController({
    tasks: {
      scan: async (mode, hooks) => {
        events.push('scan:start')
        hooks.setTasks(tasks)
        hooks.setScan(0, 2)
        await scanGate
        hooks.setTasks(tasks.map((task) => ({ ...task, state: 'queued' })))
        hooks.setScan(2, 2)
        events.push('scan:done')
        return { tasks: tasks.map((task) => ({ ...task, state: 'queued' })) }
      },
      execute: async (task, update) => {
        events.push('execute:' + task.sessionId)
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
  assert.deepEqual(controller.snapshot().run.tasks.map((task) => task.state), ['checking', 'checking'])
  releaseScan()
  const result = await running
  assert.deepEqual(events, ['scan:start', 'scan:done', 'execute:s2', 'execute:s1'])
  assert.equal(result.ok, true)
  assert.equal(result.status.run.mode, 'manual')
  assert.deepEqual(result.status.run.tasks.map((task) => task.state), ['done', 'done'])
})

test('控制器：写入阶段不把下载进度和事件数清零', async () => {
  let running
  const controller = new SyncController({
    tasks: {
      scan: async () => ({
        tasks: [{
          ordinal: 0, sessionId: 's1', rootId: 's1', depth: 0,
          direction: 'pull', state: 'queued', reason: 'remote-ahead',
          totalEvents: 0, doneEvents: 0, progress: 0,
        }],
      }),
      execute: async (task, update) => {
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
      },
    },
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  running = await controller.run({ manual: true })
  assert.equal(running.ok, true)
  assert.equal(running.status.run.tasks[0].state, 'done')
})

test('控制器：任务模式保留失败任务并进入退避', async () => {
  const controller = new SyncController({
    tasks: {
      scan: async () => ({
        tasks: [{
          ordinal: 0, sessionId: 'bad', rootId: 'bad', depth: 0,
          direction: 'push', state: 'queued', reason: 'local-ahead',
          totalEvents: 1, doneEvents: 0, progress: 0,
        }],
      }),
      execute: async () => ({ state: 'failed', error: '上传失败' }),
    },
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  const result = await controller.run({ manual: true })
  assert.equal(result.ok, false)
  assert.equal(result.status.run.tasks.length, 1)
  assert.equal(result.status.run.tasks[0].state, 'failed')
  assert.equal(result.status.run.tasks[0].error, '上传失败')
})

test('控制器：任务模式的 diverged 失败也会稳定进入 blocked', async () => {
  const controller = new SyncController({
    tasks: {
      scan: async () => ({
        tasks: [{
          ordinal: 0, sessionId: 'bad', rootId: 'bad', depth: 0,
          direction: 'push', state: 'queued', reason: 'local-ahead',
          totalEvents: 1, doneEvents: 0, progress: 0, createdAt: 10, formatVersion: 4,
        }],
      }),
      execute: async () => ({
        state: 'failed',
        error: '共享前缀事件 seq 5342 不一致（diverged）',
        kind: 'diverged',
        createdAt: 10,
        formatVersion: 4,
      }),
    },
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  const result = await controller.run({ manual: true })
  assert.equal(result.ok, false)
  assert.equal(controller.isBlocked('bad', 10, 4), true)
  assert.equal(result.status.sessions.find((session) => session.sessionId === 'bad').relation, 'plan.history-diverged')
  assert.equal(result.status.sessions.find((session) => session.sessionId === 'bad').execution.outcome, 'exec.blocked')
})

test('控制器：实时阶段进入 live，轮次结束后收敛', async () => {
  let fixture
  fixture = createController({
    push: async () => {
      fixture.controller.updateProgress({ sessionId: 's1', direction: 'push', phase: 'start', stage: 'sealing', progress: 0 })
      return pushReport([])
    },
  })

  const running = fixture.controller.run()
  const during = fixture.controller.snapshot().sessions
  assert.equal(during.length, 1)
  assert.equal(during[0].sessionId, 's1')
  assert.equal(during[0].relation, 'plan.local-ahead')
  assert.equal(during[0].execution.phase, 'exec.running')
  assert.equal(during[0].execution.direction, 'push')
  assert.equal(during[0].execution.stage, 'sealing')
  await running
  assert.deepEqual(fixture.controller.snapshot().sessions, [])
})

test('控制器：成功一轮更新状态、revision 与逐会话视图', async () => {
  const fixture = createController({
    push: async () => pushReport([
      { sessionId: 's1', status: 'pushed', batches: 2, bytes: 128, tailOpen: true },
      { sessionId: 's2', status: 'skipped', error: '子代理会话默认不同步' },
    ]),
    pull: async () => pullReport([
      { sessionId: 's3', status: 'pulled', applied: 4 },
      { sessionId: 's4', status: 'up-to-date' },
    ], 7),
  })

  const result = await fixture.controller.run()
  assert.equal(result.ok, true)
  assert.equal(result.status.running, false)
  assert.equal(result.status.configured, true)
  assert.equal(result.status.reason, null)
  assert.equal(result.status.lastAttempt, 1_000)
  assert.equal(result.status.lastSuccess, 1_000)
  assert.equal(result.status.lastError, null)
  assert.equal(result.status.retryCount, 0)
  assert.equal(result.status.nextRetryAt, null)
  assert.equal(result.status.revision, 7)
  assert.equal(result.status.pending, null)

  assert.equal(result.status.schemaVersion, 3)
  assert.equal(result.status.run.state, 'finished')
  assert.equal(result.status.run.trigger, 'auto')
  assert.equal(result.status.scheduler.intervalMs, 60_000)

  const sessions = result.status.sessions
  assert.deepEqual(sessions.map((session) => session.sessionId), ['s1', 's2', 's3', 's4'])
  const byId = Object.fromEntries(sessions.map((session) => [session.sessionId, session]))
  assert.equal(byId.s1.relation, 'plan.in-sync')
  assert.equal(byId.s1.execution.outcome, 'exec.succeeded')
  assert.equal(byId.s1.execution.direction, 'push')
  assert.equal(byId.s1.tailOpen, true)
  assert.equal(byId.s2.execution.outcome, 'exec.blocked')
  assert.equal(byId.s2.execution.error.message, '子代理会话默认不同步')
  assert.equal(byId.s3.relation, 'plan.in-sync')
  assert.equal(byId.s3.execution.applied, 4)
  assert.equal(byId.s3.execution.totalEvents, 4)
  assert.equal(byId.s4.relation, 'plan.in-sync')
  assert.equal(byId.s4.execution.outcome, 'exec.succeeded')
  assert.deepEqual(fixture.persists.at(-1), { revision: 7 })
})

test('控制器：计划列表跨轮保留，未选中的本地会话不进入视图', async () => {
  const fixture = createController({
    push: async () => pushReport([
      { sessionId: 'local-unselected', status: 'skipped', error: '根会话未选中' },
      { sessionId: 'local-selected', status: 'pushed' },
    ]),
    pull: async () => pullReport([], 1),
  })
  fixture.controller.seedList([
    { sessionId: 'remote-planned', direction: 'pull' },
    { sessionId: 'local-selected', direction: 'push' },
  ])
  assert.deepEqual(
    fixture.controller.snapshot().sessions.map((session) => session.sessionId),
    ['remote-planned', 'local-selected'],
  )

  await fixture.controller.run()
  const after = fixture.controller.snapshot().sessions
  assert.deepEqual(after.map((session) => session.sessionId), ['remote-planned', 'local-selected'])
  assert.equal(after.find((session) => session.sessionId === 'remote-planned').relation, 'plan.remote-ahead')
  assert.equal(after.some((session) => session.sessionId === 'local-unselected'), false)
})

test('控制器：新会话只追加到稳定列表尾部', () => {
  const fixture = createController()
  fixture.controller.seedList([{ sessionId: 's1', direction: 'push' }])
  fixture.controller.seedList([{ sessionId: 's2', direction: 'pull' }])
  const sessions = fixture.controller.snapshot().sessions
  assert.deepEqual(sessions.map((session) => session.sessionId), ['s1', 's2'])
})

test('控制器：提交阶段不回退已完成的事件数', async () => {
  let fixture
  fixture = createController({
    push: async () => {
      fixture.controller.updateProgress({
        sessionId: 's-commit',
        direction: 'push',
        phase: 'progress',
        stage: 'uploading',
        progress: 0.85,
        totalEvents: 100,
        doneEvents: 85,
      })
      const uploading = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-commit')
      assert.equal(uploading.execution.totalEvents, 100)
      assert.equal(uploading.execution.doneEvents, 85)

      fixture.controller.updateProgress({
        sessionId: 's-commit',
        direction: 'push',
        phase: 'progress',
        stage: 'committing',
        progress: 1,
      })
      const committing = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-commit')
      assert.equal(committing.execution.totalEvents, 100)
      assert.equal(committing.execution.doneEvents, 85)
      return pushReport([])
    },
  })
  await fixture.controller.run()
})

test('控制器：seed 使用本机/远端记录区分本地领先、远端领先和已同步', () => {
  const fixture = createController()
  fixture.controller.seedList([
    { sessionId: 'local-ahead', direction: 'push', state: 'local-ahead' },
    { sessionId: 'remote-ahead', direction: 'pull', state: 'remote-ahead' },
    { sessionId: 'same', direction: 'push', state: 'up-to-date' },
    { sessionId: 'planned', direction: 'pull' },
  ])
  const byId = new Map(fixture.controller.snapshot().sessions.map((session) => [session.sessionId, session]))
  assert.equal(byId.get('local-ahead').relation, 'plan.local-ahead')
  assert.equal(byId.get('remote-ahead').relation, 'plan.remote-ahead')
  assert.equal(byId.get('same').relation, 'plan.in-sync')
  assert.equal(byId.get('same').execution.outcome, 'exec.succeeded')
  assert.equal(byId.get('planned').relation, 'plan.remote-ahead')
})

test('控制器：本地已有记录时 seed 修复遗留的 pull planned/unmapped', async () => {
  const fixture = createController({
    pull: async () => pullReport([{
      sessionId: 's-local',
      status: 'unmapped',
      workspaceKey: 'workspace-local',
    }], 1),
  })
  await fixture.controller.run()
  assert.equal(
    fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-local').relation,
    'plan.workspace-unmapped',
  )

  fixture.controller.seedList([{ sessionId: 's-local', direction: 'push', state: 'local-ahead' }])
  fixture.controller.reconcileLocal(new Set(['s-local']), new Set(['s-local']))
  const row = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-local')
  assert.equal(row.relation, 'plan.local-ahead')
})

test('控制器：reconcileLocal 移除未选中的纯本地旧行，保留选中的行', () => {
  const fixture = createController()
  fixture.controller.seedList([
    { sessionId: 'selected', direction: 'push' },
    { sessionId: 'unselected', direction: 'pull' },
  ])
  fixture.controller.reconcileLocal(new Set(['selected', 'unselected']), new Set(['selected']))
  assert.deepEqual(
    fixture.controller.snapshot().sessions.map((session) => session.sessionId),
    ['selected'],
  )
})

test('控制器：下一轮 seed 不把已完成的 pull 重置为待拉取', async () => {
  const fixture = createController({
    pull: async () => pullReport([{ sessionId: 'remote-done', status: 'up-to-date' }], 1),
  })
  fixture.controller.seedList([{ sessionId: 'remote-done', direction: 'pull' }])
  await fixture.controller.run()
  assert.equal(
    fixture.controller.snapshot().sessions.find((session) => session.sessionId === 'remote-done').relation,
    'plan.in-sync',
  )
  fixture.controller.seedList([{ sessionId: 'remote-done', direction: 'pull' }])
  assert.equal(
    fixture.controller.snapshot().sessions.find((session) => session.sessionId === 'remote-done').relation,
    'plan.in-sync',
  )
})

test('控制器：逐批进度不丢下载/上传阶段', () => {
  const fixture = createController()
  fixture.controller.seedList([{ sessionId: 'bench', direction: 'pull', state: 'remote-ahead' }])
  assert.equal(fixture.controller.beginBackfill(), true)
  fixture.controller.updateProgress({
    sessionId: 'bench', direction: 'pull', phase: 'progress', stage: 'downloading', progress: 0, totalEvents: 10,
  })
  fixture.controller.updateProgress({
    sessionId: 'bench', direction: 'pull', phase: 'progress', progress: 0.4, totalEvents: 10, doneEvents: 4,
  })
  const row = fixture.controller.snapshot().sessions[0]
  assert.equal(row.execution.stage, 'downloading')
  assert.equal(row.execution.doneEvents, 4)
})

test('控制器：映射回填 pull 期间显示运行阶段，结束后合并结果', () => {
  const fixture = createController()
  fixture.controller.seedList([{ sessionId: 'bench', direction: 'pull', state: 'remote-ahead' }])
  assert.equal(fixture.controller.beginBackfill(), true)
  fixture.controller.updateProgress({
    sessionId: 'bench',
    direction: 'pull',
    phase: 'progress',
    stage: 'downloading',
    progress: 0.4,
    totalEvents: 10,
    doneEvents: 4,
  })
  const during = fixture.controller.snapshot()
  assert.equal(during.running, true)
  assert.equal(during.sessions[0].execution.stage, 'downloading')
  assert.equal(during.sessions[0].execution.phase, 'exec.running')
  assert.equal(during.sessions[0].execution.doneEvents, 4)

  fixture.controller.endBackfill(pullReport([{
    sessionId: 'bench',
    status: 'up-to-date',
    totalEvents: 0,
  }], 3))
  const after = fixture.controller.snapshot()
  assert.equal(after.running, false)
  assert.equal(after.sessions[0].relation, 'plan.in-sync')
  assert.equal(after.sessions[0].execution.outcome, 'exec.succeeded')
})

test('控制器：cwd 警告保留到用户处理，clear 后消失', async () => {
  let report = pullReport([{ sessionId: 's-cwd', status: 'pulled', cwdNonPortable: true }], 1)
  const fixture = createController({ pull: async () => report })
  await fixture.controller.run()
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-cwd').cwdPending, true)
  assert.deepEqual(fixture.persists.at(-1), { revision: 1, cwdPending: ['s-cwd'] })

  // 下一轮没有这条会话时仍保留，避免提示在 revision 推进后丢失。
  report = pullReport([], 2)
  await fixture.controller.run()
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-cwd').cwdPending, true)

  fixture.controller.clearCwdPending('s-cwd')
  assert.equal(fixture.controller.snapshot().sessions.some((session) => session.sessionId === 's-cwd'), false)
  assert.deepEqual(fixture.persists.at(-1), { revision: 2 })
})

test('控制器：从状态文件恢复 cwd 待处理项', () => {
  const fixture = createController({ initial: { revision: 4, cwdPending: ['s-restored'] } })
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-restored').cwdPending, true)
})

test('控制器：分叉会话进入 blocked、持久化，并在后续成功同步后清除', async () => {
  let report = pullReport([
    { sessionId: 's-diverged', status: 'error', kind: 'diverged', error: '共享前缀批次 3 不一致（diverged）', createdAt: 10, formatVersion: 4 },
  ], 1)
  const fixture = createController({ pull: async () => report })
  const first = await fixture.controller.run()
  assert.equal(first.ok, false)
  const diverged = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-diverged')
  assert.equal(diverged.relation, 'plan.history-diverged')
  assert.equal(diverged.resolution, null)
  assert.equal(diverged.execution.outcome, 'exec.blocked')
  assert.equal(fixture.controller.isBlocked('s-diverged', 10, 4), true)
  assert.deepEqual(fixture.persists.at(-1).blocked.map((entry) => entry.sessionId), ['s-diverged'])

  fixture.controller.resolveBlocked('s-diverged', 'ignore', 10, 4)
  assert.equal(fixture.controller.isBlocked('s-diverged', 10, 4), false)
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-diverged').resolution, 'resolution.local-only')
  assert.deepEqual(fixture.persists.at(-1).blockedDecisions, [
    { sessionId: 's-diverged', action: 'ignore', message: '共享前缀批次 3 不一致（diverged）', at: 1_000, createdAt: 10, formatVersion: 4 },
  ])
  assert.equal(fixture.controller.localOnlyRoots().has('s-diverged'), true)

  // 同一分叉再次出现时，不把用户已经选择仅本地的会话重新锁上。
  const again = await fixture.controller.run({ manual: true })
  assert.equal(again.ok, false)
  assert.equal(fixture.controller.isBlocked('s-diverged', 10, 4), false)

  report = pullReport([{ sessionId: 's-diverged', status: 'up-to-date' }], 2)
  const second = await fixture.controller.run({ manual: true })
  assert.equal(second.ok, true)
  const resolved = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-diverged')
  assert.equal(resolved.relation, 'plan.in-sync')
  assert.equal(resolved.resolution, null)
  assert.equal(fixture.controller.isBlocked('s-diverged', 10, 4), false)
  assert.equal(fixture.persists.at(-1).blockedDecisions, undefined)
})

test('控制器：blocked 决定按生命周期匹配，不误伤同 id 的新会话', async () => {
  let report = pullReport([{
    sessionId: 's-life',
    status: 'error',
    kind: 'diverged',
    error: 'diverged',
    createdAt: 10,
    formatVersion: 4,
  }], 1)
  const fixture = createController({ pull: async () => report })
  await fixture.controller.run()
  assert.equal(fixture.controller.isBlocked('s-life', 10, 4), true)
  assert.equal(fixture.controller.isBlocked('s-life', 11, 4), false)
  const life = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-life')
  assert.equal(life.relation, 'plan.history-diverged')
  assert.equal(life.resolution, null)
  assert.deepEqual(life.lifecycle, { createdAt: 10, formatVersion: 4 })
  assert.equal(life.execution.error.message, 'diverged')

  fixture.controller.resolveBlocked('s-life', 'ignore', 10, 4)
  assert.equal(fixture.controller.isBlocked('s-life', 10, 4), false)
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-life').resolution, 'resolution.local-only')
})

test('控制器：忽略后可以从状态恢复为阻塞', async () => {
  const fixture = createController({
    pull: async () => pullReport([{
      sessionId: 's-restore',
      status: 'error',
      kind: 'diverged',
      error: 'diverged',
      createdAt: 20,
      formatVersion: 4,
    }], 1),
  })
  await fixture.controller.run()
  fixture.controller.resolveBlocked('s-restore', 'ignore', 20, 4)
  assert.equal(fixture.controller.isBlocked('s-restore', 20, 4), false)
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-restore').resolution, 'resolution.local-only')

  fixture.controller.restoreBlocked('s-restore', 20, 4)
  assert.equal(fixture.controller.isBlocked('s-restore', 20, 4), true)
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-restore').resolution, null)
  assert.equal(fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-restore').execution.error.message, 'diverged')
})

test('控制器：从状态文件恢复 blocked 项', () => {
  const fixture = createController({
    initial: {
      revision: 4,
      blocked: [{ sessionId: 's-blocked', kind: 'diverged', message: 'old divergence', at: 10, createdAt: 10, formatVersion: 4 }],
    },
  })
  assert.equal(fixture.controller.isBlocked('s-blocked', 10, 4), true)
  const blocked = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's-blocked')
  assert.equal(blocked.relation, 'plan.history-diverged')
  assert.equal(blocked.resolution, null)
  assert.deepEqual(blocked.lifecycle, { createdAt: 10, formatVersion: 4 })
  assert.equal(blocked.execution.error.message, 'old divergence')
})

test('控制器：会话聚合：push+pull 一行，pull 追平后清除 remote-ahead', async () => {
  const fixture = createController({
    push: async () => pushReport([{
      sessionId: 's1', status: 'remote-ahead', pendingEvents: 5, totalEvents: 0,
    }]),
    pull: async () => pullReport([{
      sessionId: 's1', status: 'pulled', applied: 5, totalEvents: 5,
    }], 1),
  })
  const before = fixture.controller.snapshot()
  const result = await fixture.controller.run()
  const sessions = result.status.sessions
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].sessionId, 's1')
  assert.equal(sessions[0].relation, 'plan.in-sync')
  assert.equal(sessions[0].execution.outcome, 'exec.succeeded')
  assert.equal(sessions[0].execution.direction, 'pull')
  assert.equal(sessions[0].execution.applied, 5)
  assert.equal(sessions[0].pending.download, 0)
  assert.ok(result.status.statusVersion > before.statusVersion)
})

test('控制器：local-active 聚合为 deferred 并保留待下载事件数', async () => {
  const fixture = createController({
    push: async () => pushReport([{
      sessionId: 's1', status: 'remote-ahead', pendingEvents: 5, totalEvents: 0,
    }]),
    pull: async () => pullReport([{
      sessionId: 's1', status: 'local-active', totalEvents: 5, pendingEvents: 5,
    }], 0),
  })
  const result = await fixture.controller.run()
  const session = result.status.sessions[0]
  assert.equal(session.live, true)
  assert.equal(session.relation, 'plan.remote-ahead')
  assert.equal(session.pending.download, 5)
})

test('控制器：实时进度计数进入 live 聚合', async () => {
  let fixture
  fixture = createController({
    push: async () => {
      fixture.controller.updateProgress({
        sessionId: 's1', direction: 'push', phase: 'progress', progress: 0.4,
        totalEvents: 10, doneEvents: 4, totalBatches: 2, doneBatches: 1,
      })
      return pushReport([])
    },
  })
  const running = fixture.controller.run()
  const live = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's1')
  assert.equal(live.execution.phase, 'exec.running')
  assert.equal(live.execution.totalEvents, 10)
  assert.equal(live.execution.doneEvents, 4)
  assert.equal(live.pending.upload, 6)
  await running
})

test('控制器：subscribe 在状态变化时通知，可取消', async () => {
  const fixture = createController()
  let calls = 0
  const unsubscribe = fixture.controller.subscribe(() => { calls += 1 })
  await fixture.controller.run()
  assert.ok(calls > 0)
  const afterRun = calls
  unsubscribe()
  fixture.controller.notifyChanged()
  assert.equal(calls, afterRun)
})

test('控制器：推送错误进入退避，自动轮次跳过，手动轮次立即重试', async () => {
  let pushCalls = 0
  let fail = true
  const fixture = createController({
    push: async () => {
      pushCalls += 1
      return fail
        ? pushReport([{ sessionId: 's1', status: 'error', kind: 'server', error: '服务端 503' }])
        : pushReport([{ sessionId: 's1', status: 'pushed' }])
    },
    pull: async (state) => pullReport([], state.revision),
  })

  const first = await fixture.controller.run()
  assert.equal(first.ok, false)
  assert.equal(first.status.lastSuccess, null)
  assert.equal(first.status.retryCount, 1)
  assert.equal(first.status.lastError.kind, 'server')
  assert.equal(first.status.lastError.message, '服务端 503')
  assert.equal(first.status.nextRetryAt, 1_000 + 120_000)

  fixture.advance(30_000)
  const skipped = await fixture.controller.run()
  assert.equal(skipped.ok, false)
  assert.equal(skipped.code, 'backoff')
  assert.equal(pushCalls, 1)

  fail = false
  const manual = await fixture.controller.run({ manual: true })
  assert.equal(manual.ok, true)
  assert.equal(pushCalls, 2)
  assert.equal(manual.status.retryCount, 0)
  assert.equal(manual.status.nextRetryAt, null)
  assert.equal(manual.status.lastError, null)
  assert.equal(manual.status.lastSuccess, 31_000)
})

test('控制器：不可重试错误至少退避 5 分钟', async () => {
  const fixture = createController({
    push: async () => pushReport([{ sessionId: 's1', status: 'error', kind: 'auth', error: 'token 无效' }]),
  })
  const result = await fixture.controller.run()
  assert.equal(result.ok, false)
  assert.equal(result.status.lastError.kind, 'auth')
  assert.equal(result.status.nextRetryAt, 1_000 + 5 * 60_000)
})

test('控制器：拉取错误不推进 revision，已存在的 pending 会传给拉取', async () => {
  let received
  const fixture = createController({
    initial: { revision: 3, pending: { sessionId: 's9', targetSeq: 5, at: 99 } },
    pull: async (state) => {
      received = state
      return { configured: true, sessions: [{ sessionId: 's9', status: 'error', kind: 'network', error: '断网' }], revision: 9 }
    },
  })

  const result = await fixture.controller.run()
  assert.deepEqual(received, { revision: 3, pending: { sessionId: 's9', targetSeq: 5, at: 99 } })
  assert.equal(result.ok, false)
  assert.equal(result.status.revision, 3)
  assert.deepEqual(fixture.persists, [])
})

test('控制器：beginApply/endApply 立即落盘并反映在快照里', async () => {
  const fixture = createController()
  fixture.controller.beginApply('s1', 12)
  assert.deepEqual(fixture.controller.snapshot().pending, { sessionId: 's1', targetSeq: 12, at: 1_000 })
  assert.deepEqual(fixture.persists.at(-1), { revision: 0, pending: { sessionId: 's1', targetSeq: 12, at: 1_000 } })

  fixture.controller.endApply('s1')
  assert.equal(fixture.controller.snapshot().pending, null)
  assert.deepEqual(fixture.persists.at(-1), { revision: 0 })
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

test('控制器：未映射会话跨轮次持久化，回填成功后移除', async () => {
  const unmapped = {
    sessionId: 's1', status: 'unmapped', workspaceKey: 'workspace-key-0001', revision: 5,
    createdAt: 1, formatVersion: 4,
  }
  const fixture = createController({
    pull: async () => pullReport([unmapped], 9),
  })

  await fixture.controller.run()
  assert.deepEqual(fixture.controller.unmappedSessions(), [{
    sessionId: 's1', workspaceKey: 'workspace-key-0001', revision: 5, at: 1_000,
    createdAt: 1, formatVersion: 4,
  }])
  assert.deepEqual(fixture.persists.at(-1).unmapped, fixture.controller.unmappedSessions())

  // 下一轮游标已到 9、没有新变更：未映射记录不能丢。
  await fixture.controller.run()
  assert.equal(fixture.controller.unmappedSessions().length, 1)

  // 模拟新进程从 journal 恢复。
  const restored = createController({ initial: { revision: 9, unmapped: fixture.controller.unmappedSessions() } })
  assert.equal(restored.controller.unmappedSessions().length, 1)

  fixture.controller.recordBackfill(pullReport([{ sessionId: 's1', status: 'pulled', applied: 3 }], 9))
  assert.deepEqual(fixture.controller.unmappedSessions(), [])
  assert.equal(fixture.persists.at(-1).unmapped, undefined)
  const afterBackfill = fixture.controller.snapshot().sessions.find((session) => session.sessionId === 's1')
  assert.equal(afterBackfill.relation, 'plan.in-sync')
  assert.equal(afterBackfill.execution.applied, 3)
  assert.equal(afterBackfill.execution.outcome, 'exec.succeeded')
})

test('控制器：并发触发返回 already-running，上一轮结束后才允许下一轮', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let started
  const entered = new Promise((resolve) => { started = resolve })
  const fixture = createController({
    push: async () => {
      started()
      await gate
      return pushReport([])
    },
  })

  const first = fixture.controller.run()
  await entered
  const second = await fixture.controller.run({ manual: true })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'already-running')
  assert.equal(second.status.running, true)

  release()
  assert.equal((await first).ok, true)
  assert.equal(fixture.controller.snapshot().running, false)
})

test('控制器：未配置时不调用引擎，快照带原因', async () => {
  const fixture = createController({
    configuration: () => ({ configured: false, reason: 'passphrase 未配置' }),
  })
  const result = await fixture.controller.run({ manual: true })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'unconfigured')
  assert.equal(result.message, 'passphrase 未配置')
  assert.equal(result.status.configured, false)
  assert.equal(result.status.reason, 'passphrase 未配置')
  assert.equal(result.status.lastAttempt, null)
  assert.deepEqual(fixture.calls, { push: 0, pull: 0 })
})

test('控制器：全局租约不在时跳过推送，但仍拉取', async () => {
  let pushCalls = 0
  let pullCalls = 0
  const fixture = createController({
    deviceLease: () => ({ state: 'foreign', error: 'held by other' }),
    push: async () => { pushCalls += 1; return pushReport([]) },
    pull: async () => { pullCalls += 1; return pullReport([{ sessionId: 's1', status: 'pulled', applied: 2, totalEvents: 2 }], 1) },
  })
  const result = await fixture.controller.run()
  assert.equal(result.ok, true)
  assert.equal(pushCalls, 0)
  assert.equal(pullCalls, 1)
  assert.equal(result.status.deviceLease.state, 'foreign')
  assert.equal(result.status.sessions.find((session) => session.sessionId === 's1').execution.applied, 2)
})

test('控制器：执行前占住拉取会话，结束后释放（异常也释放）', async () => {
  const events = []
  const tasks = [{
    ordinal: 0, sessionId: 's1', rootId: 's1', depth: 0, direction: 'pull',
    state: 'queued', reason: 'remote-ahead', totalEvents: 1, doneEvents: 0, progress: 0,
  }]
  const make = (fail) => new SyncController({
    tasks: {
      scan: async () => ({ tasks }),
      hold: async (list) => { events.push('hold:' + list.map((task) => task.sessionId).join(',')) },
      releaseHolds: async () => { events.push('release') },
      execute: async () => {
        events.push('execute')
        if (fail) throw new Error('boom')
        return { state: 'done', totalEvents: 1, doneEvents: 1 }
      },
    },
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
  const events = []
  let releaseScan
  const gate = new Promise((resolve) => { releaseScan = resolve })
  const task = {
    ordinal: 0, sessionId: 's-pull', rootId: 's-pull', depth: 0, direction: 'pull',
    state: 'checking', reason: 'remote-ahead', relation: 'plan.remote-ahead',
    totalEvents: 3, doneEvents: 0, progress: 0, localLastSeq: 3, remoteLastSeq: 6,
  }
  let controller
  controller = new SyncController({
    tasks: {
      scan: async (_mode, hooks) => {
        events.push('scan:start')
        hooks.setTasks([task])
        await gate
        return { tasks: [{ ...task, state: 'queued' }] }
      },
      hold: async () => {
        events.push('hold')
        return [{ sessionId: 's-pull', message: 'already owned by an active write handle', outcome: 'exec.write-owned' }]
      },
      releaseHolds: async () => { events.push('release') },
      execute: async () => { events.push('execute'); return { state: 'done' } },
    },
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  const running = controller.run({ manual: true })
  await new Promise((resolve) => setImmediate(resolve))
  const planned = controller.snapshot().sessions.find((session) => session.sessionId === 's-pull')
  assert.equal(planned.relation, 'plan.remote-ahead')
  assert.equal(planned.execution.phase, 'exec.queued')
  assert.equal(planned.resolution, null)
  releaseScan()
  const result = await running
  assert.equal(result.ok, true)
  assert.deepEqual(events, ['scan:start', 'hold', 'release'])
  const after = result.status.sessions.find((session) => session.sessionId === 's-pull')
  assert.equal(after.relation, 'plan.remote-ahead')
  assert.equal(after.execution.outcome, 'exec.write-owned')
  assert.match(after.execution.error.message, /already owned/u)
  const taskAfter = result.status.run.tasks.find((item) => item.sessionId === 's-pull')
  assert.equal(taskAfter.state, 'deferred')
})

test('控制器：pull 优先于 push，每个 pull 完成立即按会话释放并恢复 in-sync', async () => {
  const events = []
  const tasks = [
    { ordinal: 0, sessionId: 'push-1', rootId: 'push-1', depth: 0, direction: 'push',
      state: 'queued', reason: 'local-ahead', relation: 'plan.local-ahead', totalEvents: 1, doneEvents: 0, progress: 0 },
    { ordinal: 1, sessionId: 'pull-1', rootId: 'pull-1', depth: 0, direction: 'pull',
      state: 'queued', reason: 'remote-ahead', relation: 'plan.remote-ahead', totalEvents: 2, doneEvents: 0, progress: 0 },
    { ordinal: 2, sessionId: 'pull-2', rootId: 'pull-2', depth: 1, direction: 'pull',
      state: 'queued', reason: 'local-missing', relation: 'plan.local-missing', totalEvents: 3, doneEvents: 0, progress: 0 },
  ]
  let controller
  controller = new SyncController({
    tasks: {
      scan: async () => ({ tasks }),
      hold: async () => { events.push('hold'); return [] },
      releaseHold: async (id) => { events.push('release:' + id) },
      releaseHolds: async () => { events.push('releaseAll') },
      execute: async (task) => {
        events.push('execute:' + task.sessionId)
        if (task.sessionId === 'push-1') {
          const settled = controller.snapshot().sessions.find((session) => session.sessionId === 'pull-1')
          assert.equal(settled.relation, 'plan.in-sync')
          assert.equal(settled.execution.outcome, 'exec.succeeded')
        }
        return { state: 'done', totalEvents: task.totalEvents, doneEvents: task.totalEvents }
      },
    },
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
  const controller = new SyncController({
    tasks: {
      scan: async () => ({
        tasks: [{
          ordinal: 0, sessionId: 'div', rootId: 'div', depth: 0, direction: 'push',
          state: 'queued', reason: 'local-ahead', relation: 'plan.local-ahead',
          totalEvents: 1, doneEvents: 0, progress: 0, createdAt: 10, formatVersion: 4,
        }],
      }),
      execute: async () => ({
        state: 'failed', kind: 'diverged', error: '共享前缀不一致（diverged）',
        createdAt: 10, formatVersion: 4,
      }),
    },
    persist: () => {},
    configuration: () => ({ configured: true }),
    intervalMs: 60_000,
  })
  const result = await controller.run({ manual: true })
  const blocked = result.status.sessions.find((session) => session.sessionId === 'div')
  assert.equal(blocked.relation, 'plan.history-diverged')
  assert.equal(blocked.resolution, null)
  assert.equal(blocked.execution.outcome, 'exec.blocked')
  assert.deepEqual(blocked.lifecycle, { createdAt: 10, formatVersion: 4 })
  controller.resolveBlocked('div', 'ignore', 10, 4)
  let after = controller.snapshot().sessions.find((session) => session.sessionId === 'div')
  assert.equal(after.relation, 'plan.history-diverged')
  assert.equal(after.resolution, 'resolution.local-only')
  controller.restoreBlocked('div', 10, 4)
  after = controller.snapshot().sessions.find((session) => session.sessionId === 'div')
  assert.equal(after.resolution, null)
})
