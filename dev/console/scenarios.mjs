/**
 * 双实例控制台的会话场景定义。
 *
 * 每个场景只描述受控的 setup/assert 行为；不允许执行任意用户脚本。
 * - benchmark-large：大会话读写性能；
 * - remote-ahead-pull / local-missing-pull：两阶段拉取准备态。
 *   先让开机同步追平基线，再在服务端追加大量远端事件，留给用户手动触发拉取。
 *
 * @module dev/console/scenarios
 */
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** @typedef {{ id: string, label: string, description: string, available: boolean, reason?: string }} ScenarioMeta */

/** 小会话切口：均落在 trace 的 turn/end 之后，保证尾部闭合。 */
const PULL_SPECS = [
  { id: 'pull-large', localEvents: 993, baselineEvents: 1584, extendedEvents: 11906 },
  { id: 'pull-medium', localEvents: 567, baselineEvents: 1132, extendedEvents: 7914 },
  { id: 'pull-small', localEvents: 210, baselineEvents: 547, extendedEvents: 4986 },
]
const MISSING_SPECS = [
  { id: 'missing-large', extendedEvents: 11906 },
  { id: 'missing-medium', extendedEvents: 7914 },
  { id: 'missing-small', extendedEvents: 4986 },
]
/** 插件远端摘要缓存 TTL 15s；多等一点，保证手动触发时能看见刚追加的事件。 */
const SUMMARY_CACHE_WAIT_MS = 16_500

/** 可取消等待的毫秒数。 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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
 * @returns {Promise<{ imported?: unknown[], assertions?: unknown[], manualSyncRequired?: boolean }>}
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

/**
 * 直接向 console 本地同步服务端推送一个合成会话版本。
 *
 * - 普通模式用 console-seed token 申请并释放租约（用于目标侧未启动的基线写入）；
 * - liveLease 模式复用运行中目标侧自己的设备 token 与租约 clientId 续租，
 *   只追加新事件，不释放目标侧持续持有的租约。
 * 不提供 openWrite，避免 fake store 自己补 end-seed 破坏两台机器共享的前缀。
 */
async function seedRemote(ctx, side, trace, id, eventCount, options = {}) {
  const info = ctx.getSyncInfo()
  if (!info.passphrase) throw new Error('同步服务端凭据未就绪')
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

  let token
  let clientId
  let acquiredLease = false
  if (options.liveLease === true) {
    let active
    for (let attempt = 0; attempt < 60; attempt += 1) {
      active = await ctx.getActiveSyncLease(side.id)
      if (active !== undefined) break
      await sleep(500)
    }
    if (active === undefined) throw new Error('目标侧未持有同步租约，无法追加远端事件')
    token = active.token
    clientId = active.clientId
    const renew = await fetch(`${info.url}/v2/sync/lease`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-client-id': clientId },
    })
    if (!renew.ok) throw new Error(`续用目标侧租约失败：HTTP ${renew.status}`)
  } else {
    token = info.tokens?.seed?.token
    if (typeof token !== 'string' || token === '') throw new Error('同步服务端凭据未就绪')
    clientId = '0000000000000000'
    const lease = await fetch(`${info.url}/v2/sync/lease`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-client-id': clientId },
    })
    if (!lease.ok) throw new Error(`seed lease 失败：HTTP ${lease.status}`)
    acquiredLease = true
  }
  const headers = { authorization: `Bearer ${token}`, 'x-client-id': clientId }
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
      workspaceKeyOf: () => workspaceKey,
    }, {
      header: record.header,
      eventCount: record.events.length,
      sizeBytes: 0,
    }, true)
    if (report.status === 'error') throw new Error(`seed remote ${id} 失败：${report.error ?? 'unknown'}`)
    return report
  } finally {
    if (acquiredLease) {
      await fetch(`${info.url}/v2/sync/lease`, { method: 'DELETE', headers }).catch(() => {})
    }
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
    await sleep(500)
  }
}

/** 等目标侧 DSH 页面就绪；浏览器未打开时 workspace registry 会晚初始化，不能等它。 */
async function waitForSideReady(ctx, side, timeoutMs = 60_000) {
  const started = Date.now()
  for (;;) {
    if (ctx.getSide(side.id)?.url !== null && ctx.getSide(side.id)?.url !== undefined) return
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等待目标侧 DSH 页面就绪超时（${Math.round((Date.now() - started) / 1000)}s）`)
    }
    await sleep(250)
  }
}

/** 生成断言的公共格式。 */
function assertion(name, ok, detail) {
  return { name, ok, detail }
}

/**
 * 运行“远端领先、多会话拉取”准备态场景。
 *
 * 阶段 1：本地旧副本 + 远端较小新版本，开机自动同步应先把 3 个基线都追平。
 * 阶段 2：基线完成后，用目标侧自己的租约把 3 个远端会话追加到大版本；
 *         autoSync=false，等摘要缓存过期后返回，留给用户打开会话并手动触发拉取。
 */
async function runRemoteAheadPull(input, ctx) {
  if (ctx.syncMode === 'off' || ctx.syncMode === 'external') {
    throw new Error('remote-ahead-pull 需要 console 本地同步服务端')
  }
  const side = targetSide(input, ctx)
  const trace = ctx.getTrace()
  const tag = randomBytes(3).toString('hex')
  const specs = PULL_SPECS.map((spec) => ({ ...spec, sessionId: `session-scn-${spec.id}-${tag}` }))
  await ctx.ensureSync()
  await ctx.stopAllSides()
  await ctx.clearLocalSyncLease()
  await ctx.clearScenarioRemoteSessions()
  await ctx.resetSideForScenario(side)
  ctx.setPluginConfig(side, {
    syncSessionIds: [],
    autoSync: false,
    includeSubagents: false,
    intervalMs: 60_000,
  })
  const imported = []
  for (const spec of specs) {
    const local = await importLocal(ctx, side, trace, spec.sessionId, spec.localEvents)
    await seedRemote(ctx, side, trace, spec.sessionId, spec.baselineEvents)
    imported.push({
      side: side.id,
      sessionId: spec.sessionId,
      localEvents: spec.localEvents,
      baselineEvents: spec.baselineEvents,
      pendingExtendedEvents: spec.extendedEvents,
      bytes: local.bytes,
    })
  }
  await ctx.startSide(side)
  await waitForSideReady(ctx, side)
  const assertions = []
  let prepared = false
  try {
    const receipts = await waitForReceipts(
      side,
      specs.map((spec) => ({ id: spec.sessionId, minSeq: spec.baselineEvents - 1 })),
    )
    for (const spec of specs) {
      const receipt = receipts[spec.sessionId]
      assertions.push(assertion(
        `${spec.id}-baseline-synced`,
        receipt !== undefined && receipt.localLastSeq === receipt.remoteLastSeq,
        receipt === undefined ? '没有 receipt' : `local=${receipt.localLastSeq} remote=${receipt.remoteLastSeq}`,
      ))
    }
    // 基线已追平：现在给三个远端会话追加大量事件，不触发自动同步。
    for (const spec of specs) {
      await seedRemote(ctx, side, trace, spec.sessionId, spec.extendedEvents, { liveLease: true })
    }
    // 等插件 15s 远端摘要缓存过期，确保手动同步能看见新事件。
    await sleep(SUMMARY_CACHE_WAIT_MS)
    prepared = assertions.every((item) => item.ok)
  } catch (error) {
    assertions.push(assertion('staged-pull-prepare', false, error instanceof Error ? error.message : String(error)))
  }
  return { imported, assertions, manualSyncRequired: prepared }
}

/**
 * 运行“本地缺失、远端-only”准备态场景。
 *
 * 目标侧先空启动并完成开机同步/工作区初始化；之后用其租约在服务端写入
 * 3 个远端-only 大版本，等待摘要缓存过期后留给用户手动触发拉取。
 */
async function runLocalMissingPull(input, ctx) {
  if (ctx.syncMode === 'off' || ctx.syncMode === 'external') {
    throw new Error('local-missing-pull 需要 console 本地同步服务端')
  }
  const side = targetSide(input, ctx)
  const trace = ctx.getTrace()
  const tag = randomBytes(3).toString('hex')
  const specs = MISSING_SPECS.map((spec) => ({ ...spec, sessionId: `session-scn-${spec.id}-${tag}` }))
  await ctx.ensureSync()
  await ctx.stopAllSides()
  await ctx.clearLocalSyncLease()
  await ctx.clearScenarioRemoteSessions()
  await ctx.resetSideForScenario(side)
  ctx.setPluginConfig(side, {
    syncSessionIds: [],
    autoSync: false,
    includeSubagents: false,
    intervalMs: 60_000,
  })
  await ctx.startSide(side)
  await waitForSideReady(ctx, side)
  // 页面就绪时插件开机同步已跑完；再留几秒让空启动的同步收尾。工作区登记可等
  // 用户打开 DSH 页面后完成，不能作为这里的阻塞条件。
  await sleep(3_000)
  // 目标侧已持有全局租约；现在写入远端-only 大版本，不自动拉取。
  const imported = []
  for (const spec of specs) {
    await seedRemote(ctx, side, trace, spec.sessionId, spec.extendedEvents, { liveLease: true })
    imported.push({ side: side.id, sessionId: spec.sessionId, remoteEvents: spec.extendedEvents })
  }
  await sleep(SUMMARY_CACHE_WAIT_MS)
  return { imported, assertions: [], manualSyncRequired: true }
}

/** @type {readonly (ScenarioMeta & { run?: (input: { sides: readonly string[] }, ctx: any) => Promise<{ imported?: unknown[], assertions?: unknown[], manualSyncRequired?: boolean }> })[]} */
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
    description: '两阶段：先让 3 个旧副本完成开机基线同步；随后向服务端追加大量远端事件，等待摘要缓存过期后留给你手动触发拉取（不会自动拉取）。',
    available: true,
    run: runRemoteAheadPull,
  },
  {
    id: 'local-missing-pull',
    label: '本地缺失拉取（多会话）',
    description: '两阶段：目标侧先空启动并完成开机同步；随后在服务端写入 3 个远端-only 大量事件，留给你手动触发拉取（不会自动拉取）。',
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
