import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'

const SOURCE = readFileSync(fileURLToPath(new URL('../client/client.bubble-view.js', import.meta.url)), 'utf8')

/** 加载纯视图分块。 */
function loadDeriveBubbleView() {
  let registration
  const sandbox = {
    window: { __ModuleLoader__: { load(config) { registration = config } } },
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'client.bubble-view.js' })
  assert.equal(registration.chunk, 'client.bubble-view.js')
  return registration.factory(() => { throw new Error('unexpected require') }).create({}).deriveBubbleView
}

const titles = {
  'session-a': '会话 A',
  'session-b': '下载会话',
  'session-c': '排队上传',
  'session-x': '扫描中的会话',
}

function task(overrides) {
  return {
    sessionId: 'session-a',
    direction: 'pull',
    state: 'running',
    totalEvents: 0,
    doneEvents: 0,
    progress: 0,
    ...overrides,
  }
}

const deriveBubbleView = loadDeriveBubbleView()

test('气泡视图只读取 status.run.tasks，不渲染旧 status.sessions 双条分支', () => {
  const status = {
    running: false,
    sessions: [{ sessionId: 'legacy', totalEvents: 12 }],
    run: { id: 1, state: 'finished', tasks: [task({ sessionId: 'session-b', state: 'done', stage: 'done', progress: 1 })] },
  }
  const view = deriveBubbleView({ status, setup: { configured: true }, titleOf: (id) => titles[id], now: 1000 })
  assert.equal(view.rows.length, 1)
  assert.equal(view.rows[0].sessionId, 'session-b')
  assert.equal(view.total, 1)
  assert.equal(view.done, 1)
})

test('逐会话卡片：只有上传/下载用方向进度并显示百分比，其余阶段不显示计数', () => {
  const status = {
    running: true,
    lastSuccess: null,
    run: {
      id: 2,
      state: 'running',
      phase: 'transferring',
      tasks: [
        task({ sessionId: 'session-a', state: 'done', stage: 'done', progress: 1, totalEvents: 10, doneEvents: 10 }),
        task({ sessionId: 'session-b', direction: 'pull', state: 'running', stage: 'downloading', progress: 0.46, totalEvents: 1000, doneEvents: 460 }),
        task({ sessionId: 'session-c', direction: 'push', state: 'queued', progress: 0, totalEvents: 5, doneEvents: 0 }),
        task({ sessionId: 'session-d', direction: 'push', state: 'running', stage: 'uploading', progress: 0.42, totalEvents: 100, doneEvents: 42 }),
        task({ sessionId: 'session-e', direction: 'push', state: 'running', stage: 'reading', progress: 0.2 }),
        task({ sessionId: 'session-f', direction: 'pull', state: 'running', stage: 'verifying', progress: 0.7 }),
      ],
    },
  }
  const view = deriveBubbleView({ status, setup: { configured: true }, titleOf: (id) => titles[id] || id, now: 1000 })
  const byId = Object.fromEntries(view.rows.map((row) => [row.sessionId, row]))
  assert.equal(byId['session-b'].stage, 'downloading')
  assert.equal(byId['session-b'].percent, 46)
  assert.equal(byId['session-b'].countText, '46%')
  assert.equal(byId['session-b'].arrow, '↓')
  assert.equal(byId['session-b'].detail, '460/1000')
  assert.equal(byId['session-b'].progress, 0.46)
  assert.equal(byId['session-d'].stage, 'uploading')
  assert.equal(byId['session-d'].countText, '42%')
  assert.equal(byId['session-d'].arrow, '↑')
  assert.equal(byId['session-c'].stage, 'queued')
  assert.equal(byId['session-c'].stageText, '等待中')
  assert.equal(byId['session-c'].arrow, '↑')
  assert.equal(byId['session-c'].countText, '')
  assert.equal(byId['session-e'].stage, 'reading')
  assert.equal(byId['session-e'].stageText, '读取中')
  assert.equal(byId['session-e'].countText, '')
  assert.equal(byId['session-f'].stage, 'verifying')
  assert.equal(byId['session-f'].countText, '')
  assert.equal(byId['session-a'].arrow, '✓')
  assert.equal(byId['session-a'].progress, 1)
  assert.deepEqual({ ...view.counts }, { total: 6, done: 1, running: 4, queued: 1, waiting: 0, failed: 0, blocked: 0, deferred: 0 })
  assert.equal(view.overallShow, true)
  assert.equal(view.overallPercent, 17)
  assert.equal(view.title, '正在同步')
  assert.equal(view.subtitle, '已完成 1/6 · 正在处理「下载会话」')
})

test('标题与整体计数覆盖下载、全部完成、扫描和空闲状态', () => {
  const downloading = deriveBubbleView({
    status: { running: true, run: { id: 3, state: 'running', phase: 'transferring', tasks: [
      task({ sessionId: 'session-b', stage: 'downloading', progress: 0.5, totalEvents: 10, doneEvents: 5 }),
    ] } },
    setup: { configured: true }, titleOf: (id) => titles[id], now: 1000,
  })
  assert.equal(downloading.title, '正在下载')
  assert.equal(downloading.subtitle, '已完成 0/1 · 正在处理「下载会话」')
  assert.equal(downloading.footerText, '1 个进行中')

  const complete = deriveBubbleView({
    status: { running: false, run: { id: 4, state: 'finished', tasks: [
      task({ sessionId: 'session-a', state: 'done', stage: 'done', progress: 1 }),
      task({ sessionId: 'session-b', state: 'done', stage: 'done', progress: 1 }),
    ] } },
    setup: { configured: true }, titleOf: (id) => titles[id], now: 1000,
  })
  assert.equal(complete.title, '同步完成')
  assert.equal(complete.subtitle, '2/2 已完成')
  assert.equal(complete.footerText, '全部完成')
  assert.equal(complete.overallShow, false)
  assert.equal(complete.overallPercent, 100)

  const scanning = deriveBubbleView({
    status: { running: true, run: { id: 5, state: 'running', phase: 'scanning', scan: { checked: 1, total: 3, currentSessionId: 'session-x' }, tasks: [
      task({ sessionId: 'session-x', state: 'checking', direction: 'pull' }),
    ] } },
    setup: { configured: true }, titleOf: (id) => titles[id], now: 1000,
  })
  assert.equal(scanning.title, '正在校验')
  assert.equal(scanning.subtitle, '校验 1/3 · 扫描中的会话')
  assert.equal(scanning.rows[0].stage, 'verifying')
  assert.equal(scanning.rows[0].stageText, '校验中')
  assert.equal(scanning.activeSessionId, 'session-x')

  const empty = deriveBubbleView({
    status: { running: false, lastSuccess: 1000 - 5 * 60000, run: { id: 6, state: 'finished', tasks: [] } },
    setup: { configured: true }, titleOf: (id) => titles[id], now: 1000,
  })
  assert.equal(empty.empty, true)
  assert.equal(empty.title, '同步完成')
  assert.equal(empty.subtitle, '上次成功 5 分钟前')
  assert.equal(empty.footerText, '没有待同步任务')
})

test('失败、历史分叉和等待任务映射到新阶段并保留错误信息', () => {
  const view = deriveBubbleView({
    status: { running: false, run: { id: 7, state: 'finished', tasks: [
      task({ sessionId: 'session-a', state: 'failed', stage: 'failed', outcome: 'exec.failed', error: '网络断开' }),
      task({ sessionId: 'session-b', state: 'failed', stage: 'failed', outcome: 'exec.blocked', kind: 'diverged', relation: 'plan.history-diverged', error: '历史已分叉' }),
      task({ sessionId: 'session-c', state: 'deferred', outcome: 'exec.write-owned', error: '会话已被 DSH 打开，无法占用写句柄' }),
    ] } },
    setup: { configured: true }, titleOf: (id) => titles[id], now: 1000,
  })
  const byId = Object.fromEntries(view.rows.map((row) => [row.sessionId, row]))
  assert.equal(byId['session-a'].stage, 'failed')
  assert.equal(byId['session-a'].stageText, '失败')
  assert.equal(byId['session-a'].error, '网络断开')
  assert.equal(byId['session-a'].arrow, '!')
  assert.equal(byId['session-b'].stage, 'failed')
  assert.equal(byId['session-b'].stageText, '历史分叉')
  assert.equal(byId['session-b'].arrow, '!')
  assert.equal(byId['session-c'].stage, 'waiting-write')
  assert.equal(byId['session-c'].stageText, '写入被占用')
  assert.equal(byId['session-c'].waiting, true)
  assert.equal(byId['session-c'].arrow, '◌')
  assert.equal(view.failed, true)
  assert.equal(view.blocked, 0)
  assert.equal(view.waiting, 1)
  assert.equal(view.title, '同步失败')
  assert.equal(view.subtitle, '有任务未完成，已暂停')
})

test('只读租约优先显示租约提示', () => {
  const view = deriveBubbleView({
    status: { running: false, deviceLease: { state: 'foreign' }, run: { id: 8, state: 'finished', tasks: [] } },
    setup: { configured: true }, titleOf: (id) => titles[id], now: 1000,
  })
  assert.equal(view.leaseBlocked, true)
  assert.equal(view.title, '只读同步')
  assert.equal(view.subtitle, '另一台设备持有全局同步锁；本机当前只拉取')
})
