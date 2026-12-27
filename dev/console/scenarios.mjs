/**
 * 双实例控制台的会话场景定义。
 *
 * 每个场景只描述受控的 setup/assert 行为；不允许执行任意用户脚本。
 * 第一增量：benchmark-large + 多会话 remote-ahead-pull / local-missing-pull。
 *
 * @module dev/console/scenarios
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** @typedef {{ id: string, label: string, description: string, available: boolean, reason?: string }} ScenarioMeta */

/** 小会话切口：均落在 trace 的 turn/end 之后，保证尾部闭合。 */
const PULL_SPECS = [
  { id: 'pull-large', localEvents: 993, remoteEvents: 1584 },
  { id: 'pull-medium', localEvents: 567, remoteEvents: 1132 },
  { id: 'pull-small', localEvents: 210, remoteEvents: 547 },
]
const MISSING_SPECS = [
  { id: 'missing-large', remoteEvents: 1584 },
  { id: 'missing-medium', remoteEvents: 1132 },
  { id: 'missing-small', remoteEvents: 547 },
]

/**
 * 对外暴露的场景元数据；不包含函数。
 * @returns {readonly ScenarioMeta[]}
 */
export function scenarioList() {
  return SCENARIOS.map(({ id, label, description, available, reason }) => ({
    id,
    label,
    description,
    available,
    ...reason === undefined ? {} : { reason },
  }))
}

/**
 * 执行一个场景。
 * @param {string} id - 场景 id。
 * @param {{ sides: readonly string[] }} input - UI 传入的侧选择。
 * @param {any} ctx - 控制台注入的执行能力。
 * @returns {Promise<{ imported?: unknown[], assertions?: unknown[] }>}
 */
export async function runScenario(id, input, ctx) {
  const scenario = SCENARIOS.find((item) => item.id === id)
  if (scenario === undefined) throw new Error(`未知场景：${id}`)
  if (!scenario.available || scenario.run === undefined) {
    throw new Error(`场景尚未实现：${scenario.label}${scenario.reason === undefined ? '' : `（${scenario.reason}）`}`)
  }
  return await scenario.run(input, ctx)
}

/** 取唯一选中的目标侧。 */
function targetSide(input, ctx) {
  const ids = Array.isArray(input.sides) ? input.sides : []
  if (ids.length !== 1) throw new Error('这个场景需要且只能选择一个目标侧')
  const side = ctx.getSide(ids[0])
  if (side === undefined) throw new Error(`未知实例：${ids[0]}`)
  return side
}

/** 取默认工作区目录。 */
function workspaceCwdOf(side) {
  return join(side.documents, 'deepseek-harness', 'default-workspace')
}

/** 切片 trace；保留同一前缀，便于制造“本地旧副本 vs 远端新版本”。 */
function traceSlice(trace, eventCount) {
  // DSH 要求第一帧正好是会话头；切片后不能沿用原轨迹的帧布局。
  const frames = [1]
  let remaining = eventCount
  while (remaining > 0) {
    const take = Math.min(64, remaining)
    frames.push(take)
    remaining -= take
  }
  return {
    ...trace,
    frames,
    source: { ...trace.source, eventCount },
    events: trace.events.slice(0, eventCount),
  }
}

/** 导入本地小会话。 */
async function importLocal(ctx, side, trace, id, eventCount) {
  const { importBenchSession } = await import('../../tests/tools/import-bench-session.ts')
  return importBenchSession({
    trace: traceSlice(trace, eventCount),
    home: side.home,
    cwd: workspaceCwdOf(side),
    id,
  })
}

/** 直接向 console 本地同步服务端推送一个合成会话种子。 */
async function seedRemote(ctx, side, trace, id, eventCount) {
  const info = ctx.getSyncInfo()
  const token = info.tokens?.seed?.token
  if (typeof token !== 'string' || token === '' || !info.passphrase) throw new Error('同步服务端凭据未就绪')
  const { generateSession } = await import('../../tests/tools/make-bench-session.ts')
  const { pushSessionTask } = await import('../../packages/plugin/src/engine.ts')
  const { vaultKeyForConfig } = await import('../../packages/plugin/src/vault-sync.ts')
  const { workspaceKeyOf } = await import('../../packages/shared/src/vault.ts')
  const cwd = workspaceCwdOf(side)
  const generated = generateSession(traceSlice(trace, eventCount), { cwd, id })
  const workspaceKey = workspaceKeyOf(
    vaultKeyForConfig({ serverUrl: info.url, passphrase: info.passphrase }),
    cwd,
  )
  const clientId = '0000000000000000'
  const headers = {
    authorization: `Bearer ${token}`,
    'x-client-id': clientId,
  }
  const lease = await fetch(`${info.url}/v2/sync/lease`, { method: 'POST', headers })
  if (!lease.ok) throw new Error(`seed lease 失败：HTTP ${lease.status}`)
  try {
    const record = {
      header: generated.header,
      events: generated.events.map((event) => structuredClone(event)),
    }
    const handle = {
      header: record.header,
      inheritedEventCount: 0,
      read: async () => ({ events: record.events }),
      append: async (events) => { record.events.push(...events) },
      flush: async () => {},
      close: async () => {},
    }
    const persistence = {
      list: async () => [{ header: record.header, eventCount: record.events.length, sizeBytes: 0 }],
      open: async () => handle,
    }
    const report = await pushSessionTask({
      persistence,
      sessions: { get: () => undefined, flush: async () => true },
      config: {
        serverUrl: info.url,
        token,
        passphrase: info.passphrase,
        clientId,
        batchEvents: 50,
        includeSubagents: false,
      },
      isTailOpen: () => false,
      openWrite: async () => handle,
      workspaceKeyOf: () => workspaceKey,
    }, {
      header: record.header,
      eventCount: record.events.length,
      sizeBytes: 0,
    }, true)
    if (report.status === 'error') throw new Error(`seed remote ${id} 失败：${report.error ?? 'unknown'}`)
    return report
  } finally {
    await fetch(`${info.url}/v2/sync/lease`, { method: 'DELETE', headers }).catch(() => {})
  }
}

/** 等目标侧启动同步后，所有会话 receipt 追平。 */
async function waitForReceipts(side, expected, timeoutMs = 90_000) {
  const stateFile = join(side.home, 'session-cloudsync', 'state.json')
  const started = Date.now()
  let last = undefined
  for (;;) {
    try {
      const journal = JSON.parse(readFileSync(stateFile, 'utf8'))
      last = journal.receipts ?? {}
      const complete = expected.every(({ id, minSeq }) => {
        const receipt = last[id]
        return receipt !== undefined
          && typeof receipt.localLastSeq === 'number'
          && receipt.localLastSeq === receipt.remoteLastSeq
          && receipt.localLastSeq >= minSeq
      })
      if (complete) return last
    } catch { /* 正在启动或还没写回执 */ }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等回执超时（${Math.round((Date.now() - started) / 1000)}s）: ${JSON.stringify(Object.keys(last ?? {}))}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

/** 生成断言的公共格式。 */
function assertion(name, ok, detail) {
  return { name, ok, detail }
}

/** 运行“远端领先、多会话拉取”场景。 */
async function runRemoteAheadPull(input, ctx) {
  if (ctx.syncMode === 'off' || ctx.syncMode === 'external') {
    throw new Error('remote-ahead-pull 需要 console 本地同步服务端')
  }
  const side = targetSide(input, ctx)
  const trace = ctx.getTrace()
  await ctx.ensureSync()
  await ctx.stopAllSides()
  await ctx.clearLocalSyncLease()
  await ctx.resetSideForScenario(side)
  ctx.setPluginConfig(side, {
    syncSessionIds: [],
    autoSync: false,
    includeSubagents: false,
    intervalMs: 60_000,
  })
  const imported = []
  for (const spec of PULL_SPECS) {
    const id = `session-scn-${spec.id}`
    const local = await importLocal(ctx, side, trace, id, spec.localEvents)
    await seedRemote(ctx, side, trace, id, spec.remoteEvents)
    imported.push({ side: side.id, sessionId: id, localEvents: spec.localEvents, remoteEvents: spec.remoteEvents, bytes: local.bytes })
  }
  await ctx.startSide(side)
  const assertions = []
  try {
    const receipts = await waitForReceipts(side, PULL_SPECS.map((spec) => ({ id: `session-scn-${spec.id}`, minSeq: spec.localEvents - 1 })))
    for (const spec of PULL_SPECS) {
      const id = `session-scn-${spec.id}`
      const receipt = receipts[id]
      assertions.push(assertion(`${spec.id}-pulled`, receipt !== undefined && receipt.localLastSeq === receipt.remoteLastSeq,
        receipt === undefined ? '没有 receipt' : `local=${receipt.localLastSeq} remote=${receipt.remoteLastSeq}`))
    }
  } catch (error) {
    assertions.push(assertion('pull-all', false, error instanceof Error ? error.message : String(error)))
  }
  return { imported, assertions }
}

/** 运行“远端-only、多会话本地缺失”场景。 */
async function runLocalMissingPull(input, ctx) {
  if (ctx.syncMode === 'off' || ctx.syncMode === 'external') {
    throw new Error('local-missing-pull 需要 console 本地同步服务端')
  }
  const side = targetSide(input, ctx)
  const trace = ctx.getTrace()
  await ctx.ensureSync()
  await ctx.stopAllSides()
  await ctx.clearLocalSyncLease()
  await ctx.resetSideForScenario(side)
  ctx.setPluginConfig(side, {
    syncSessionIds: [],
    autoSync: true,
    includeSubagents: false,
    intervalMs: 1_000,
  })
  const imported = []
  for (const spec of MISSING_SPECS) {
    const id = `session-scn-${spec.id}`
    await seedRemote(ctx, side, trace, id, spec.remoteEvents)
    imported.push({ side: side.id, sessionId: id, remoteEvents: spec.remoteEvents })
  }
  await ctx.startSide(side)
  const assertions = []
  try {
    const receipts = await waitForReceipts(side, MISSING_SPECS.map((spec) => ({ id: `session-scn-${spec.id}`, minSeq: spec.remoteEvents - 1 })))
    for (const spec of MISSING_SPECS) {
      const id = `session-scn-${spec.id}`
      const receipt = receipts[id]
      assertions.push(assertion(`${spec.id}-created`, receipt !== undefined && typeof receipt.localLastSeq === 'number',
        receipt === undefined ? '没有 receipt' : `local=${receipt.localLastSeq} remote=${receipt.remoteLastSeq}`))
    }
  } catch (error) {
    assertions.push(assertion('pull-all', false, error instanceof Error ? error.message : String(error)))
  }
  return { imported, assertions }
}

/** @type {readonly (ScenarioMeta & { run?: (input: { sides: readonly string[] }, ctx: any) => Promise<{ imported?: unknown[], assertions?: unknown[] }> })[]} */
export const SCENARIOS = [
  {
    id: 'benchmark-large',
    label: '大会话读写性能',
    description: '生成约 69,587 事件 / 52 MB 的 Benchmark 69k 合成会话；用于大会话读写、请求与阶段性能测试。',
    available: true,
    async run(input, ctx) {
      const result = await ctx.importLargeSession({ sides: input.sides })
      return { ...result, assertions: [] }
    },
  },
  {
    id: 'remote-ahead-pull',
    label: '远端领先拉取（多会话）',
    description: '3 个本地旧副本（大/中/小）+ 远端较新版本，验证多会话 pull 队列；首次启动同步后检查三个会话都拉到实际远端末端。',
    available: true,
    run: runRemoteAheadPull,
  },
  {
    id: 'local-missing-pull',
    label: '本地缺失拉取（多会话）',
    description: '3 个仅存在于服务端的会话（大/中/小），验证本地缺失创建与逐会话 receipt 收敛。',
    available: true,
    run: runLocalMissingPull,
  },
  {
    id: 'write-owned-multi',
    label: '官方占用写句柄（多队列）',
    description: '多拉取队列中一个会话被官方提前打开，验证 exec.write-owned 不阻塞其他会话且保持 composer 禁用。',
    available: false,
    reason: '后续实现：需要控制官方打开会话的时序',
  },
]
