import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'

const SOURCE = readFileSync(fileURLToPath(new URL('../client/client.bubble-view.js', import.meta.url)), 'utf8')
const HELPERS_SOURCE = readFileSync(fileURLToPath(new URL('../client/client.helpers.js', import.meta.url)), 'utf8')

/** 加载纯视图分块。 */
function loadDeriveBubbleView() {
  let helpersRegistration
  let registration
  const sandbox = {
    window: { __ModuleLoader__: { load(config) { registration = config } } },
  }
  vm.createContext(sandbox)
  sandbox.window.__ModuleLoader__.load = (config) => {
    if (config.chunk === 'client.helpers.js') helpersRegistration = config
    else registration = config
  }
  vm.runInContext(HELPERS_SOURCE, sandbox, { filename: 'client.helpers.js' })
  vm.runInContext(SOURCE, sandbox, { filename: 'client.bubble-view.js' })
  assert.equal(registration.chunk, 'client.bubble-view.js')
  const helpers = helpersRegistration.factory(() => { throw new Error('unexpected require') })
    .create({ runtime: { h: () => null } })
  return registration.factory(() => { throw new Error('unexpected require') })
    .create({ helpers }).deriveBubbleView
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

test('错误处理项从新 relation/execution/resolution 状态生成分叉条件', () => {
  const session = {
    sessionId: 'session-b',
    relation: 'plan.history-diverged',
    resolution: null,
    lifecycle: { createdAt: 11, formatVersion: 4 },
    execution: {
      phase: 'exec.finished',
      outcome: 'exec.blocked',
      error: { kind: 'diverged', message: '共享前缀不一致' },
    },
    cwdPending: false,
  }
  const view = deriveBubbleView({
    status: {
      running: false,
      sessions: [session],
      run: { id: 9, state: 'finished', tasks: [task({ sessionId: 'session-b', state: 'blocked', stage: 'failed', kind: 'diverged', outcome: 'exec.blocked', error: '共享前缀不一致' })] },
    },
    setup: { configured: true },
    titleOf: (id) => titles[id],
    now: 1000,
  })
  assert.equal(view.issues.length, 1)
  const issue = view.issues[0]
  assert.equal(issue.sessionId, 'session-b')
  assert.equal(issue.kind, 'diverged')
  assert.equal(issue.conditionTitle, '历史分叉')
  assert.equal(issue.message, '共享前缀不一致')
  assert.equal(issue.stage, 'failed')
  assert.equal(issue.actions, undefined)
  assert.equal(issue.createdAt, 11)
  assert.equal(issue.formatVersion, 4)
  assert.equal(view.rows[0].hasIssue, true)
  assert.equal(view.rows[0].issue.kind, 'diverged')
})

test('local-only 与 cwd 都归入非阻塞待处理，默认隐藏但任务行仍可打开详情', () => {
  const localOnly = {
    sessionId: 'session-l',
    relation: 'plan.history-diverged',
    resolution: 'resolution.local-only',
    lifecycle: { createdAt: 21, formatVersion: 4 },
    execution: { phase: 'exec.finished', error: { kind: 'diverged', message: '已忽略分叉' } },
    cwdPending: false,
  }
  const cwd = {
    sessionId: 'session-cwd',
    relation: 'plan.remote-ahead',
    resolution: null,
    lifecycle: { createdAt: 31, formatVersion: 4 },
    execution: { phase: 'exec.finished', outcome: 'exec.succeeded' },
    cwdPending: true,
  }
  const view = deriveBubbleView({
    status: {
      running: false,
      sessions: [localOnly, cwd],
      run: { id: 10, state: 'finished', tasks: [
        task({ sessionId: 'session-l', direction: 'pull', state: 'deferred', kind: 'diverged', error: '已忽略分叉' }),
        task({ sessionId: 'session-cwd', direction: 'pull', state: 'done', stage: 'done', progress: 1 }),
      ] },
    },
    setup: { configured: true },
    titleOf: (id) => titles[id] || id,
    now: 1000,
  })
  assert.equal(view.rows.length, 2)
  const rows = Object.fromEntries(view.rows.map((row) => [row.sessionId, row]))
  assert.equal(rows['session-l'].hasIssue, true)
  assert.equal(rows['session-l'].issue.kind, 'local-only')
  assert.equal(rows['session-l'].issue.conditionTitle, '仅本地继续')
  assert.equal(rows['session-l'].issue.stage, 'waiting-local')
  assert.equal(rows['session-l'].issue.nonBlocking, true)
  assert.equal(rows['session-cwd'].hasIssue, true)
  assert.equal(rows['session-cwd'].issue.kind, 'cwd')
  assert.equal(rows['session-cwd'].issue.conditionTitle, 'cwd 在工作区外')
  assert.equal(rows['session-cwd'].issue.stage, 'waiting-cwd')
  assert.equal(rows['session-cwd'].issue.nonBlocking, true)
  assert.equal(view.issues.length, 0)
  assert.equal(view.nonBlockingCount, 2)
  assert.equal(view.title, '等待处理')
  assert.equal(view.subtitle, '已完成 1/2 · 1 个等待')
  assert.equal(view.footerText, '1 个等待')
  assert.equal(view.failed, false)

  const expanded = deriveBubbleView({
    status: {
      running: false,
      sessions: [localOnly, cwd],
      run: { id: 10, state: 'finished', tasks: [
        task({ sessionId: 'session-l', direction: 'pull', state: 'deferred', kind: 'diverged', error: '已忽略分叉' }),
        task({ sessionId: 'session-cwd', direction: 'pull', state: 'done', stage: 'done', progress: 1 }),
      ] },
    },
    setup: { configured: true },
    titleOf: (id) => titles[id] || id,
    now: 1000,
    showNonBlocking: true,
  })
  assert.equal(expanded.issues.length, 2)
  assert.equal(expanded.issues[0].sessionId, 'session-l')
  assert.equal(expanded.issues[0].kind, 'local-only')
  assert.equal(expanded.issues[1].sessionId, 'session-cwd')
  assert.equal(expanded.issues[1].kind, 'cwd')
  assert.equal(expanded.title, '需要处理')
  assert.equal(expanded.subtitle, '已完成 1/2 · 2 个会话待处理')
  assert.equal(expanded.footerText, '2 个待处理')
})

test('任务结束后 cwdPending 只有勾选查看非阻塞性待处理会话才显示，且不计入任务进度', () => {
  const session = {
    sessionId: 'session-cwd',
    relation: 'plan.in-sync',
    resolution: null,
    execution: { phase: 'exec.idle', totalEvents: 0, doneEvents: 0 },
    cwdPending: true,
  }
  const view = deriveBubbleView({
    status: {
      running: false,
      sessions: [session],
      run: { id: 11, state: 'finished', tasks: [] },
    },
    setup: { configured: true },
    titleOf: (id) => titles[id] || id,
    now: 1000,
  })
  assert.equal(view.rows.length, 0)
  assert.equal(view.issues.length, 0)
  assert.equal(view.nonBlockingCount, 1)
  assert.equal(view.total, 0)
  assert.equal(view.done, 0)
  assert.equal(view.empty, true)
  assert.equal(view.title, '同步完成')
  assert.equal(view.subtitle, '没有待同步任务')
  assert.equal(view.footerText, '没有待同步任务')

  const expanded = deriveBubbleView({
    status: {
      running: false,
      sessions: [session],
      run: { id: 11, state: 'finished', tasks: [] },
    },
    setup: { configured: true },
    titleOf: (id) => titles[id] || id,
    now: 1000,
    showNonBlocking: true,
  })
  assert.equal(expanded.rows.length, 1)
  const row = expanded.rows[0]
  assert.equal(row.sessionId, 'session-cwd')
  assert.equal(row.persistent, true)
  assert.equal(row.hasIssue, true)
  assert.equal(row.stage, 'waiting-cwd')
  assert.equal(row.stageText, '等待 cwd 处理')
  assert.equal(row.arrow, '◌')
  assert.equal(row.issue.kind, 'cwd')
  assert.equal(row.issue.conditionTitle, 'cwd 在工作区外')
  assert.equal(expanded.issues.length, 1)
  assert.equal(expanded.nonBlockingCount, 1)
  assert.equal(expanded.total, 0)
  assert.equal(expanded.done, 0)
  assert.equal(expanded.empty, false)
  assert.equal(expanded.title, '需要处理')
  assert.equal(expanded.subtitle, '1 个会话待处理')
  assert.equal(expanded.footerText, '1 个待处理')
  assert.equal(expanded.overallShow, false)
})

test('任务结束后的 local-only 也已决策但归入非阻塞待处理，勾选后才显示为仅本地继续', () => {
  const session = {
    sessionId: 'session-l',
    relation: 'plan.history-diverged',
    resolution: 'resolution.local-only',
    lifecycle: { createdAt: 21, formatVersion: 4 },
    execution: { phase: 'exec.idle', outcome: 'exec.blocked', error: { kind: 'diverged', message: '已忽略分叉' } },
    cwdPending: false,
  }
  const view = deriveBubbleView({
    status: {
      running: false,
      sessions: [session],
      run: { id: 12, state: 'finished', tasks: [] },
    },
    setup: { configured: true },
    titleOf: (id) => titles[id] || id,
    now: 1000,
  })
  assert.equal(view.rows.length, 0)
  assert.equal(view.issues.length, 0)
  assert.equal(view.nonBlockingCount, 1)

  const expanded = deriveBubbleView({
    status: {
      running: false,
      sessions: [session],
      run: { id: 12, state: 'finished', tasks: [] },
    },
    setup: { configured: true },
    titleOf: (id) => titles[id] || id,
    now: 1000,
    showNonBlocking: true,
  })
  assert.equal(expanded.rows.length, 1)
  const row = expanded.rows[0]
  assert.equal(row.persistent, true)
  assert.equal(row.nonBlocking, true)
  assert.equal(row.hasIssue, true)
  assert.equal(row.stage, 'waiting-local')
  assert.equal(row.stageText, '仅本地继续')
  assert.equal(row.issue.kind, 'local-only')
  assert.equal(expanded.issues.length, 1)
  assert.equal(expanded.title, '需要处理')
  assert.equal(expanded.subtitle, '1 个会话待处理')
  assert.equal(expanded.footerText, '1 个待处理')
})

test('未映射和历史分叉是阻塞性持久行，始终显示且不以非阻塞选项隐藏', () => {
  const unmapped = {
    sessionId: 'session-u',
    relation: 'plan.workspace-unmapped',
    resolution: null,
    execution: { phase: 'exec.idle' },
    cwdPending: false,
  }
  const diverged = {
    sessionId: 'session-d',
    relation: 'plan.history-diverged',
    resolution: null,
    execution: { phase: 'exec.finished', outcome: 'exec.blocked', error: { kind: 'diverged', message: '共享前缀不一致' } },
    cwdPending: false,
  }
  const view = deriveBubbleView({
    status: {
      running: false,
      sessions: [unmapped, diverged],
      run: { id: 12, state: 'finished', tasks: [] },
    },
    setup: { configured: true },
    titleOf: (id) => titles[id] || id,
    now: 1000,
  })
  assert.equal(view.rows.length, 2)
  assert.equal(view.rows.every((row) => row.persistent === true), true)
  assert.equal(view.nonBlockingCount, 0)
  assert.equal(view.issues.length, 2)
  assert.equal([...view.issues].map((issue) => issue.kind).sort().join(','), 'diverged,unmapped')
  assert.equal(view.issues.every((issue) => issue.nonBlocking === false), true)
  const byId = Object.fromEntries(view.rows.map((row) => [row.sessionId, row]))
  assert.equal(byId['session-u'].stageText, '工作区未映射')
  assert.equal(byId['session-d'].stageText, '历史分叉')
  assert.equal(view.title, '同步失败')
  assert.equal(view.footerText, '1 个失败 · 1 个待处理')
})

test('普通错误按错误分类生成标题，写占用不显示为失败', () => {
  const status = {
    running: false,
    sessions: [],
    run: { id: 11, state: 'finished', tasks: [
      task({ sessionId: 'session-x', direction: 'pull', state: 'failed', stage: 'failed', kind: 'auth', error: 'token 已失效' }),
      task({ sessionId: 'session-y', direction: 'pull', state: 'deferred', stage: 'waiting-write', outcome: 'exec.write-owned', kind: 'write-owned', error: '会话已被 DSH 打开，无法占用写句柄' }),
    ] },
  }
  const view = deriveBubbleView({ status, setup: { configured: true }, titleOf: (id) => titles[id] || id, now: 1000 })
  const auth = view.issues.find((issue) => issue.sessionId === 'session-x')
  const writeOwned = view.issues.find((issue) => issue.sessionId === 'session-y')
  assert.equal(auth.kind, 'auth')
  assert.equal(auth.conditionTitle, '设备认证失败')
  assert.equal(auth.severity, 'failed')
  assert.equal(writeOwned.kind, 'write-owned')
  assert.equal(writeOwned.conditionTitle, '会话已被 DSH 打开')
  assert.equal(writeOwned.stage, 'waiting-write')
  assert.equal(writeOwned.severity, 'attention')
  assert.equal(view.failed, true)
})

test('部分完成显示尾部待继续，不按已完成或失败处理', () => {
  const view = deriveBubbleView({
    status: {
      running: false,
      run: { id: 12, state: 'finished', tasks: [
        task({
          sessionId: 'session-p', direction: 'pull', state: 'done', stage: 'done',
          relation: 'plan.remote-ahead', outcome: 'exec.partial', error: '尾部待继续',
        }),
      ] },
    },
    setup: { configured: true }, titleOf: (id) => titles[id] || id, now: 1000,
  })
  const row = view.rows[0]
  assert.equal(row.stage, 'partial')
  assert.equal(row.stageText, '尾部待继续')
  assert.equal(row.waiting, true)
  assert.equal(view.done, 0)
  assert.equal(view.title, '需要处理')
  assert.equal(row.issue.kind, 'partial')
  assert.equal(row.issue.conditionTitle, '部分同步')
})

test('unknown 的主文案固定，原始 message 只作为 issue 技术信息保留', () => {
  const raw = '写句柄被占用，同时租约丢失（历史分叉）'
  const view = deriveBubbleView({
    status: {
      running: false,
      run: { id: 13, state: 'finished', tasks: [
        task({ sessionId: 'session-u', state: 'failed', stage: 'failed', outcome: 'exec.failed', kind: 'unknown', error: raw }),
      ] },
    },
    setup: { configured: true }, titleOf: (id) => titles[id] || id, now: 1000,
  })
  assert.equal(view.rows[0].stage, 'failed')
  assert.equal(view.rows[0].issue.kind, 'unknown')
  assert.equal(view.rows[0].issue.conditionTitle, '同步需要处理')
  assert.equal(view.rows[0].issue.message, raw)
})

test('整轮错误摘要只在没有被会话行错误覆盖时出现，且只带分类和重试次数', () => {
  const standalone = deriveBubbleView({
    status: {
      running: false,
      retryCount: 2,
      lastError: { kind: 'server', message: '服务端 503 原始文本', at: 900 },
      run: { id: 14, state: 'finished', tasks: [] },
    },
    setup: { configured: true }, titleOf: (id) => titles[id] || id, now: 1000,
  })
  assert.deepEqual(
    { kind: standalone.lastError.kind, title: standalone.lastError.title, retryCount: standalone.lastError.retryCount },
    { kind: 'server', title: '服务端错误', retryCount: 2 },
  )
  assert.equal(standalone.lastError.message, '服务端 503 原始文本')
  assert.equal(standalone.title, '同步失败')
  assert.equal(standalone.failed, true)

  const covered = deriveBubbleView({
    status: {
      running: false,
      retryCount: 1,
      lastError: { kind: 'server', message: '服务端 503', at: 900 },
      run: { id: 15, state: 'finished', tasks: [
        task({ sessionId: 'session-a', state: 'failed', stage: 'failed', kind: 'server', outcome: 'exec.failed', error: '服务端 503' }),
      ] },
    },
    setup: { configured: true }, titleOf: (id) => titles[id] || id, now: 1000,
  })
  assert.equal(covered.lastError, null)
  assert.equal(covered.title, '同步失败')
})

test('等待阶段只看结构化字段，不因错误文本出现“租约/写句柄”而改变阶段', () => {
  const view = deriveBubbleView({
    status: {
      running: false,
      run: { id: 16, state: 'finished', tasks: [
        task({
          sessionId: 'session-w', direction: 'pull', state: 'deferred', kind: 'network',
          relation: 'plan.remote-ahead', error: '写句柄被占用，租约丢失，历史分叉',
        }),
      ] },
    },
    setup: { configured: true }, titleOf: (id) => titles[id] || id, now: 1000,
  })
  assert.equal(view.rows[0].stage, 'waiting-retry')
  assert.equal(view.rows[0].issue.kind, 'network')
  assert.equal(view.rows[0].hasIssue, true)
})
