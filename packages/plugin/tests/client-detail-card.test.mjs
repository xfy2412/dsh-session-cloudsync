import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'

const SOURCE = readFileSync(fileURLToPath(new URL('../client/client.detail.js', import.meta.url)), 'utf8')
const HELPERS_SOURCE = readFileSync(fileURLToPath(new URL('../client/client.helpers.js', import.meta.url)), 'utf8')

/** 只加载详情分块的纯文本/条件函数；UI 部分不在这里渲染。 */
function loadDetailHelpers() {
  let helpersRegistration
  let registration
  const sandbox = {
    window: { __ModuleLoader__: { load(config) {
      if (config.chunk === 'client.helpers.js') helpersRegistration = config
      else registration = config
    } } },
  }
  vm.createContext(sandbox)
  vm.runInContext(HELPERS_SOURCE, sandbox, { filename: 'client.helpers.js' })
  vm.runInContext(SOURCE, sandbox, { filename: 'client.detail.js' })
  const helpers = helpersRegistration.factory(() => { throw new Error('unexpected require') })
    .create({ runtime: { h: () => null } })
  const imports = {
    runtime: {},
    helpers,
    sessionState: {},
    model: {},
    ui: {},
  }
  return registration.factory(() => { throw new Error('unexpected require') }).create(imports)
}

const detail = loadDetailHelpers()

test('详情卡片按错误 kind 给出人类说明，写入占用说明重启步骤', () => {
  assert.equal(detail.detailConditionTitle('diverged'), '历史分叉')
  assert.equal(detail.detailConditionTitle('write-owned'), '会话已被 DSH 打开')
  const writeOwned = detail.detailConditionExplain('write-owned', 'raw host error')
  assert.match(writeOwned, /不会释放写句柄/u)
  assert.match(writeOwned, /完全退出并重启 DSH/u)
  assert.match(writeOwned, /等待同步拉取完成/u)
  assert.match(writeOwned, /不要打开这个会话/u)
  assert.doesNotMatch(writeOwned, /raw host error/u)
  const diverged = detail.detailConditionExplain('diverged', '共享前缀不一致')
  assert.match(diverged, /不能自动合并/u)
  assert.match(diverged, /接受远端/u)
  assert.match(diverged, /仅本地继续/u)
  assert.match(detail.detailConditionExplain('network', 'x'), /无法连接服务端/u)
  assert.match(detail.detailConditionExplain('unknown', '原始错误'), /同步遇到未分类的问题/u)
  assert.doesNotMatch(detail.detailConditionExplain('unknown', '原始错误'), /原始错误/u)
})

test('详情条件保留原始错误给技术细节，并将 write-owned 识别为专用条件', () => {
  const raw = 'session "x" is already owned by an active write handle'
  const condition = detail.detailConditionOf(null, {
    state: 'deferred',
    kind: 'write-owned',
    error: raw,
  }, null, null)
  assert.equal(condition.kind, 'write-owned')
  assert.equal(condition.message, raw)

  const network = detail.detailConditionOf(null, {
    state: 'failed',
    kind: 'network',
    error: '连接超时',
  }, null, null)
  assert.equal(network.kind, 'network')
  assert.equal(network.message, '连接超时')
})

test('历史分叉即使 execution.error.kind 是 unknown 也按 diverged 处理', () => {
  const raw = '共享前缀事件 seq 1584 不一致（diverged）'
  const condition = detail.detailConditionOf({
    sessionId: 'diverged-1',
    relation: 'plan.history-diverged',
    resolution: null,
    execution: { phase: 'exec.finished', outcome: 'exec.blocked', error: { kind: 'unknown', message: raw } },
  }, {
    state: 'failed',
    outcome: 'exec.blocked',
    relation: 'plan.history-diverged',
    error: raw,
  }, null, null)
  assert.equal(condition.kind, 'diverged')
  assert.equal(condition.message, raw)
  assert.equal(detail.detailConditionTitle(condition.kind), '历史分叉')
})

test('条件分类不匹配 message 文本：写句柄字样不会覆盖结构化 kind', () => {
  const raw = '会话已被 DSH 打开，无法占用写句柄；租约丢失（历史分叉）'
  const condition = detail.detailConditionOf(null, {
    state: 'failed',
    kind: 'network',
    error: raw,
  }, null, null)
  assert.equal(condition.kind, 'network')
  assert.equal(condition.message, raw)
})
