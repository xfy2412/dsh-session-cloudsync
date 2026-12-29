import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'

const SOURCE = readFileSync(fileURLToPath(new URL('../client/client.helpers.js', import.meta.url)), 'utf8')
const BAR_SOURCE = readFileSync(fileURLToPath(new URL('../client/client.bar.js', import.meta.url)), 'utf8')

function loadHelpers() {
  let registration
  const sandbox = {
    window: { __ModuleLoader__: { load(config) { registration = config } } },
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'client.helpers.js' })
  return registration.factory(() => { throw new Error('unexpected require') })
    .create({ runtime: { h: () => null } })
}

const helpers = loadHelpers()
const stateOf = helpers.sessionBarStateOf
const settled = helpers.scopeOptimisticSettled
const view = { sessionId: 's1', loading: false, value: { upload: true }, error: null }
const configured = {
  setup: { configured: true, reason: null },
  status: { lastError: null, sessions: [] },
}

function renderBar(snapshot, viewValue, options = {}) {
  let registration
  const sandbox = {
    window: { __ModuleLoader__: { load(config) { registration = config } } },
    localStorage: { getItem: () => null, setItem() {} },
  }
  vm.createContext(sandbox)
  vm.runInContext(BAR_SOURCE, sandbox, { filename: 'client.bar.js' })
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  const viewState = viewValue && typeof viewValue === 'object' && 'sessionId' in viewValue
    ? viewValue
    : { sessionId: 's1', loading: false, value: viewValue, error: null }
  const stateValues = [
    viewState,
    options.optimistic === undefined ? null : options.optimistic,
    false,
    false,
    false,
    0,
    options.dialog === undefined ? null : options.dialog,
    false,
    false,
    false,
    { loading: false, data: null, error: null },
    null,
  ]
  stateValues[2] = options.busy === true
  stateValues[3] = options.pushBusy === true
  let stateIndex = 0
  const React = {
    useState(initial) {
      const value = stateValues[stateIndex]
      stateIndex += 1
      return [value === undefined ? (typeof initial === 'function' ? initial() : initial) : value, () => {}]
    },
    useRef(value) { return { current: value } },
    useEffect() {},
  }
  const bar = registration.factory(() => { throw new Error('unexpected require') }).create({
    runtime: { h, React },
    helpers,
    sessionState: {
      ensureLocalAttachmentStatus() {},
      invalidateLocalAttachment() {},
      useActiveSession: () => 's1',
      useActiveSessionLocal: () => ({ sessionId: '', live: false, localLastSeq: null, tailOpen: false }),
      useLocalAttachmentStatus: () => null,
    },
    model: { useModel: () => snapshot },
  })
  return bar.SessionSyncBar({
    model: { refreshStatus: async () => null, openDetail() {} },
    openSettings() {},
  })
}

function flatTree(node, result = []) {
  if (Array.isArray(node)) {
    for (const child of node) flatTree(child, result)
  } else if (node && typeof node === 'object') {
    result.push(node)
    flatTree(node.children, result)
  }
  return result
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children || []).map(textOf).join('')
}

test('底栏：配置快照未就绪时显示读取中，不冒充未纳入上传', () => {
  const result = stateOf({ setup: null, status: null }, 's1', view)
  assert.equal(result.mode, 'loading')
  assert.match(result.label, /读取中/u)
  assert.equal(result.action, null)
})

test('底栏：统一快照未配置时显示未配置并给设置入口', () => {
  const result = stateOf({ setup: { configured: false, reason: 'token 未配置' }, status: null }, 's1', view)
  assert.equal(result.mode, 'unconfigured')
  assert.equal(result.label, '同步未配置')
  assert.equal(result.action, 'settings')
  assert.equal(result.title, 'token 未配置')
})

test('底栏：已配置但 session-status 网络失败时显示连接错误，不显示未纳入上传', () => {
  const error = Object.assign(new Error('fetch failed'), { code: 'network' })
  const result = stateOf(configured, 's1', { sessionId: 's1', loading: false, value: null, error })
  assert.equal(result.mode, 'error')
  assert.equal(result.label, '网络不可用')
  assert.equal(result.title, 'fetch failed')
  assert.equal(result.action, 'retry')
  assert.notEqual(result.label, '未纳入上传')
})

test('底栏：认证/配置错误给设置入口', () => {
  const error = Object.assign(new Error('token 无效'), { code: 'auth' })
  const result = stateOf(configured, 's1', { sessionId: 's1', loading: false, value: null, error })
  assert.equal(result.mode, 'error')
  assert.equal(result.label, '设备认证失败')
  assert.equal(result.action, 'settings')
})

test('底栏：切换会话后旧会话结果不沿用，读取中直到新结果回来', () => {
  const result = stateOf(configured, 's2', view)
  assert.equal(result.mode, 'loading')
  assert.match(result.label, /读取中/u)
})

test('底栏：请求刷新时已有视图仍显示数据，不闪回读取中', () => {
  const result = stateOf(configured, 's1', { sessionId: 's1', loading: true, value: { upload: true }, error: null })
  assert.equal(result.mode, 'ready')
})

test('底栏：已配置且请求成功但无条目时才显示未纳入上传', () => {
  const result = stateOf(configured, 's1', { sessionId: 's1', loading: false, value: null, error: null })
  assert.equal(result.mode, 'not-in-scope')
  assert.equal(result.label, '未纳入上传')
  assert.equal(result.action, 'scope')
})

test('底栏渲染：未纳入上传仍有上传开关；未配置与读取失败不显示开关', () => {
  const notInScope = renderBar(configured, null)
  assert.ok(flatTree(notInScope).some((node) => node.props.className === 'dssync-bar-scope'))
  assert.match(textOf(notInScope), /未纳入上传/u)
  assert.match(textOf(notInScope), /上传本会话/u)

  const unconfigured = renderBar({ setup: { configured: false, reason: 'token 未配置' }, status: null }, null)
  assert.equal(flatTree(unconfigured).some((node) => node.props.className === 'dssync-bar-scope'), false)
  assert.match(textOf(unconfigured), /同步未配置/u)

  const error = Object.assign(new Error('fetch failed'), { code: 'network' })
  const failed = renderBar(configured, { sessionId: 's1', loading: false, value: null, error })
  assert.equal(flatTree(failed).some((node) => node.props.className === 'dssync-bar-scope'), false)
  assert.match(textOf(failed), /网络不可用/u)
})

test('底栏渲染：点击上传后立即显示乐观开关态，绑定弹窗在未纳入上传分支也可见', () => {
  const pending = renderBar(configured, null, {
    optimistic: { sessionId: 's1', upload: true },
    busy: true,
  })
  const pendingNodes = flatTree(pending)
  const scope = pendingNodes.find((node) => node.props.className === 'dssync-bar-scope')
  assert.ok(scope)
  assert.equal(scope.props.title, '正在写入上传范围…')
  assert.ok(pendingNodes.some((node) => node.props.style && node.props.style.background === '#3d6ff0'))
  assert.match(textOf(pending), /正在更新上传范围…/u)

  const refreshing = renderBar(configured, null, {
    optimistic: { sessionId: 's1', upload: true },
  })
  assert.doesNotMatch(textOf(refreshing), /未纳入上传/u)
  assert.match(textOf(refreshing), /正在刷新同步状态…/u)

  const loadingRefresh = renderBar(configured, {
    sessionId: 's1', loading: true, value: null, error: null,
  }, {
    optimistic: { sessionId: 's1', upload: true },
  })
  assert.ok(flatTree(loadingRefresh).some((node) => node.props.className === 'dssync-bar-scope'))
  assert.doesNotMatch(textOf(loadingRefresh), /未纳入上传/u)
  assert.match(textOf(loadingRefresh), /正在刷新同步状态…/u)

  const binding = renderBar(configured, null, {
    dialog: { status: 'needs-binding', path: 'D:\\work', willCreateNew: false, candidates: [] },
  })
  assert.match(textOf(binding), /还没绑定远程工作区/u)
  assert.match(textOf(binding), /按本地路径新建/u)
})

test('底栏渲染：切换上传开关不会把推送按钮改成推送中', () => {
  const readyState = {
    setup: { configured: true, reason: null },
    status: { lastError: null, sessions: [], deviceLease: { state: 'held' } },
  }
  const readyView = {
    sessionId: 's1',
    loading: false,
    error: null,
    value: {
      sessionId: 's1', rootId: 's1', depth: 0, action: 'none', reason: 'local-ahead',
      localLastSeq: 10, remoteLastSeq: 9, headChainHash: null, formatVersion: 4,
      blocked: null, upload: true, live: false, tailOpen: false,
    },
  }
  const switching = renderBar(readyState, readyView, { busy: true })
  assert.match(textOf(switching), /↑ 推送/u)
  assert.doesNotMatch(textOf(switching), /推送中/u)
  const switchingNodes = flatTree(switching)
  const switchingPush = switchingNodes.find((node) => node.type === 'button' && textOf(node).includes('推送'))
  assert.equal(switchingPush.props.disabled, true)
  assert.equal(switchingPush.props.title, '正在更新上传范围')

  const pushing = renderBar(readyState, readyView, { pushBusy: true })
  assert.match(textOf(pushing), /推送中…/u)
  const pushingScope = flatTree(pushing).find((node) => node.props.className === 'dssync-bar-scope')
  assert.equal(pushingScope.props.title, '正在推送，暂不能修改上传范围')
  assert.equal(pushingScope.props.style.cursor, 'default')

  const turningOff = renderBar(readyState, readyView, { optimistic: { sessionId: 's1', upload: false } })
  const turningOffNodes = flatTree(turningOff)
  const turningOffPush = turningOffNodes.find((node) => node.type === 'button' && textOf(node).includes('推送'))
  assert.equal(turningOffPush.props.disabled, true)
  const turningOffScope = turningOffNodes.find((node) => node.props.className === 'dssync-bar-scope')
  assert.equal(turningOffScope.props.title, '正在刷新同步状态…')
})

test('底栏：仅本地决定的会话显示仅本地，不显示未纳入上传', () => {
  const state = {
    setup: { configured: true, reason: null },
    status: {
      lastError: null,
      sessions: [{ sessionId: 's1', resolution: 'resolution.local-only' }],
    },
  }
  const result = stateOf(state, 's1', { sessionId: 's1', loading: false, value: null, error: null })
  assert.equal(result.mode, 'local-only')
  assert.equal(result.label, '仅本地')
  assert.equal(result.action, 'detail')
})

test('底栏：关闭上传后视图消失也算乐观目标已确认，不会永远停在刷新中', () => {
  const targetOn = { sessionId: 's1', upload: true }
  const targetOff = { sessionId: 's1', upload: false }
  assert.equal(settled(targetOn, 's1', null), false)
  assert.equal(settled(targetOn, 's1', { upload: false }), false)
  assert.equal(settled(targetOn, 's1', { upload: true }), true)
  assert.equal(settled(targetOff, 's1', { upload: true }), false)
  assert.equal(settled(targetOff, 's1', null), true)
  assert.equal(settled(targetOff, 's1', { upload: false }), true)
})
