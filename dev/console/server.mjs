#!/usr/bin/env node
/**
 * DSH 双实例开发控制台。
 *
 * 页面：上方左右两个 iframe（A/B 两套独立 DSH），下方左右两个日志控制台。
 * 服务端：
 *   - 用独立 DSH_HOME 启动两套临时实例；
 *   - 捕获两个实例的 stdout/stderr；
 *   - 提供 /api/log/:side 接收插件 debug sink 的结构化日志；
 *   - 通过 SSE 把日志推给页面。
 *
 * 只绑定 127.0.0.1；实例目录在 <repo>/.tmp/dev-console/ 内，版本运行时目录由开发者本地配置。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFakeAi } from './fake-ai.mjs'
import { runScenario, scenarioList } from './scenarios.mjs'
import { createClientChunkWatcher } from '../../scripts/client-hmr.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const tempRoot = join(repoRoot, '.tmp', 'dev-console')
const versionStateRoot = join(tempRoot, 'versions')
const versionSettingsFile = join(versionStateRoot, 'settings.json')
const versionRuntimeFile = join(versionStateRoot, 'runtime-state.json')
const defaultVersionDir = '.tmp/dev-console/versions'
const pluginDir = join(repoRoot, 'packages', 'plugin')
const pluginBuild = join(pluginDir, 'scripts', 'build.mjs')
const clientChunkWatcher = createClientChunkWatcher({
  dir: join(pluginDir, 'client'),
  onChange: function () { console.log('client 分块已变化，已 stamp 入口触发 DSH HMR') },
})
const serverEntry = join(repoRoot, 'packages', 'server', 'src', 'index.ts')
const devDsh = join(repoRoot, 'scripts', 'dev-dsh.mjs')
const pageFile = join(here, 'index.html')
const consolePort = Number(process.env.DEV_CONSOLE_PORT ?? '3092')
const sidePorts = {
  a: Number(process.env.DEV_CONSOLE_A_PORT ?? '3090'),
  b: Number(process.env.DEV_CONSOLE_B_PORT ?? '3091'),
}
const bindHost = '127.0.0.1'
const MAX_LOGS = 3000
const MAX_LOG_CHARS = 32_000
const credentials = process.env.DEV_CONSOLE_CREDENTIALS === undefined
  ? undefined
  : resolve(process.env.DEV_CONSOLE_CREDENTIALS)

const syncDataDir = join(tempRoot, 'sync-data')
const syncCredentialsFile = join(tempRoot, 'sync-credentials.json')
const onboardingCodeFile = join(syncDataDir, 'onboarding-code.json')
const benchTracePath = process.env.DEV_CONSOLE_TRACE?.trim()
  ? resolve(process.env.DEV_CONSOLE_TRACE)
  : join(repoRoot, 'tests', 'fixtures', 'shapes', 'b0e-69587.trace.json')
const syncPort = Number(process.env.DEV_CONSOLE_SYNC_PORT ?? '8787')
const syncUrl = (process.env.DEV_CONSOLE_SYNC_SERVER?.trim() || `http://${bindHost}:${syncPort}`)
  .replace(/\/+$/u, '')
const syncMode = process.env.DEV_CONSOLE_SYNC === 'off'
  ? 'off'
  : process.env.DEV_CONSOLE_SYNC_SERVER?.trim() ? 'external' : 'local'
const envSyncTokens = {
  a: process.env.DEV_CONSOLE_SYNC_TOKEN_A?.trim() ?? '',
  b: process.env.DEV_CONSOLE_SYNC_TOKEN_B?.trim() ?? '',
}
const envSyncPassphrase = process.env.DEV_CONSOLE_SYNC_PASSPHRASE?.trim() ?? ''

/** 同步服务端状态；token/passphrase 只留在闭包与 0600 临时文件里，不进 /api/state。 */
const sync = {
  mode: syncMode,
  url: syncUrl,
  status: syncMode === 'off' ? 'off' : 'idle',
  ready: false,
  error: null,
  child: null,
  credentials: undefined,
  prepare: null,
  patch: undefined,
  health: undefined,
  buffers: { stdout: '', stderr: '' },
  stopping: false,
}

/** 本地假模型服务；`DEV_CONSOLE_FAKE_AI=off` 时关闭，A/B 使用真实模型。 */
const fakeAiEnabled = process.env.DEV_CONSOLE_FAKE_AI !== 'off'
const fakeAiPort = Number(process.env.DEV_CONSOLE_FAKE_AI_PORT ?? '8790')
const fakeAiOverlay = join(tempRoot, 'fake-ai.overlay.yml')
let fakeAi
if (fakeAiEnabled) {
  try {
    fakeAi = await startFakeAi({ host: bindHost, port: fakeAiPort })
  } catch (error) {
    console.error(`假模型服务监听 ${fakeAiPort} 失败，改用随机端口：${error instanceof Error ? error.message : String(error)}`)
    try {
      fakeAi = await startFakeAi({ host: bindHost, port: 0 })
    } catch (retryError) {
      console.error(`假模型服务启动失败：${retryError instanceof Error ? retryError.message : String(retryError)}`)
      fakeAi = undefined
    }
  }
  // 假模型只接管 API-key 路由；账号路由（deepseek-account）会绕过本地端点并可能
  // 因 reasoning effort 不匹配直接失败，所以在 dev overlay 里关掉它，并把默认
  // 模型钉到 deepseek-official/deepseek-flash。
  if (fakeAi !== undefined) {
    mkdirSync(tempRoot, { recursive: true })
    writeFileSync(fakeAiOverlay, [
      '# 由 dev/console 生成：假模型模式只保留 API-key 路由。',
      '- id: llm-deepseek-account',
      '  disabled: true',
      '- id: agent-default-model',
      '  config:',
      '    provider: deepseek-official',
      '    model: deepseek-flash',
      '',
    ].join('\n'))
  }
}

/** ANSI 颜色序列；控制台里不需要。 */
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g

/** @type {Map<string, ReturnType<typeof makeSide>>} */
const sides = new Map()

let buildPromise

/** DSH 版本运行时注册表与本地选择；全部只写本地忽略目录。 */
const versionRuntimes = new Map()
const versionJobs = new Map()
let versionSettings = {
  versionsDir: defaultVersionDir,
  sourceRepo: '',
  sourceFallbackRemote: '',
}
let versionSelected = { a: 'global', b: 'global' }
let versionLastRun = { a: null, b: null }
let globalVersion = null

/**
 * 造一侧的运行状态。
 * @param {'a'|'b'} id - 侧标识。
 * @param {string} label - 显示名。
 * @param {number} port - DSH 端口。
 */
function makeSide(id, label, port) {
  return {
    id,
    label,
    port,
    home: join(tempRoot, id, 'home'),
    documents: join(tempRoot, id, 'documents'),
    scenarioPatch: join(tempRoot, id, 'scenario-overlay.json'),
    child: null,
    url: null,
    status: 'idle',
    setup: 'unknown',
    lastError: null,
    logs: [],
    nextLogId: 1,
    clients: new Set(),
    buffers: { stdout: '', stderr: '' },
    preparing: null,
    stopping: false,
    tokenTimer: null,
    runtimeKey: 'global',
    installedRuntime: null,
    runtimeAtLaunch: null,
  }
}

sides.set('a', makeSide('a', 'A', sidePorts.a))
sides.set('b', makeSide('b', 'B', sidePorts.b))
loadVersionState()

/** 写 JSON 响应。 */
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** 读一个小 JSON 请求体。 */
async function readBody(req, limit = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error(`请求体超过 ${limit} 字节`)
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** 读 JSON 文件，失败返回 undefined。 */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 判断 DSH profile 是否已安装并启用本插件。 */
function pluginInstalled(side) {
  const profile = readJson(join(side.home, 'profiles', 'web', 'package.json'))
  const dependency = profile?.dependencies?.['dsh-session-cloudsync'] !== undefined
  const bundles = Array.isArray(profile?.dsh?.profile?.bundles) ? profile.dsh.profile.bundles : []
  return dependency && bundles.includes('dsh-session-cloudsync')
}

/** 是否已构建。 */
function pluginBuilt() {
  return existsSync(join(pluginDir, 'lib', 'index.js'))
}

/** 去掉 ANSI，统一换行。 */
function clean(text) {
  return String(text).replace(ANSI, '').replace(/\r/g, '')
}

/** 从 host 输出推测级别。 */
function levelOf(text) {
  const withoutZeroCounts = String(text).replace(/\b(?:0|no)\s+(?:failed|failures?|errors?)\b/giu, '')
  if (/\b(error|fatal|exception|unhandled|failed|失败)\b/iu.test(withoutZeroCounts)) return 'error'
  if (/\b(warn|warning|警告)\b/iu.test(withoutZeroCounts)) return 'warn'
  return 'info'
}

/** SSE 发一帧。 */
function sse(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  } catch {
    // 断开的连接由 close 清理。
  }
}

/**
 * 追加一条日志并广播。
 * @param {ReturnType<typeof makeSide>} side - 侧。
 * @param {'info'|'warn'|'error'} level - 级别。
 * @param {string} message - 文本。
 * @param {string} source - 来源标签。
 */
function appendLog(side, level, message, source = 'host') {
  const text = clean(message).trimEnd()
  if (text === '') return
  const entry = {
    id: side.nextLogId++,
    time: Date.now(),
    level,
    source,
    message: text.length > MAX_LOG_CHARS ? `${text.slice(0, MAX_LOG_CHARS)}…` : text,
  }
  side.logs.push(entry)
  if (side.logs.length > MAX_LOGS) side.logs.splice(0, side.logs.length - MAX_LOGS)
  for (const client of side.clients) sse(client, 'log', entry)
}

/**
 * 跑一个命令并捕获输出；用于 token 签发等不能回显到控制台的敏感命令。
 * @param {string} command - 可执行文件。
 * @param {string[]} args - 参数。
 * @param {NodeJS.ProcessEnv} env - 环境。
 * @param {number} timeoutMs - 超时。
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function capture(command, args, env = { ...process.env }, timeoutMs = 30_000, cwd = repoRoot) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ code, stdout, stderr })
    }
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', () => finish(-1))
    child.on('close', (code) => finish(code ?? -1))
    timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish(-1)
    }, timeoutMs)
    timer.unref?.()
  })
}

/** 查服务端健康状态；不可达返回 undefined。 */
async function checkHealth(url) {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) })
    if (!response.ok) return undefined
    const body = await response.json()
    return body?.ok === true ? body : undefined
  } catch {
    return undefined
  }
}

/** 服务端日志脱敏：初始化密钥和 Bearer 不进入面板。 */
function redactServerLine(text) {
  return clean(text)
    .replace(/(初始化密钥[:：]\s*)\S+/gu, '$1<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._~-]+/gu, '$1<redacted>')
}

/** 把服务端输出写到两侧控制台。 */
function appendServerChunk(stream, chunk) {
  const input = sync.buffers[stream] + chunk.toString('utf8')
  const lines = input.split('\n')
  sync.buffers[stream] = lines.pop() ?? ''
  for (const line of lines) {
    const text = redactServerLine(line)
    if (text.trim() === '') continue
    for (const side of sides.values()) appendLog(side, levelOf(text), text, `sync-server:${stream}`)
  }
}

/** 读同步凭据文件；不存在或版本不对返回 undefined。 */
function readSyncCredentials() {
  const value = readJson(syncCredentialsFile)
  return value?.version === 1 ? value : undefined
}

/** 原子写同步凭据（0600；Windows 上 chmod 可能被忽略）。 */
function writeSyncCredentials(value) {
  mkdirSync(dirname(syncCredentialsFile), { recursive: true })
  writeFileSync(syncCredentialsFile, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(syncCredentialsFile, 0o600)
  } catch {
    // Windows 可能不支持 chmod。
  }
}

/** 给一个临时实例签发设备 token；输出不写日志。 */
async function mintSyncToken(label) {
  const result = await capture(process.execPath, [
    serverEntry, 'token', 'add', label, '--data-dir', syncDataDir,
  ])
  if (result.code !== 0) throw new Error(`签发设备 token 失败（exit ${String(result.code)}）`)
  let parsed
  try {
    parsed = JSON.parse(result.stdout.trim())
  } catch {
    throw new Error('签发设备 token 的输出不是 JSON')
  }
  if (typeof parsed?.token !== 'string' || parsed.token === '') throw new Error('签发设备 token 没有返回 token')
  return {
    token: parsed.token,
    deviceId: typeof parsed?.device?.deviceId === 'string' ? parsed.device.deviceId : undefined,
  }
}

/** 本地模式：确保 A/B 各有设备 token 和共享口令。 */
async function ensureSyncCredentials() {
  mkdirSync(syncDataDir, { recursive: true })
  const dbExists = existsSync(join(syncDataDir, 'db.sqlite'))
  let current = readSyncCredentials()
  if (current === undefined || !dbExists) {
    current = { version: 1, serverUrl: syncUrl, passphrase: '', tokens: {} }
  }
  if (!current.tokens || typeof current.tokens !== 'object') current.tokens = {}
  current.serverUrl = syncUrl
  if (envSyncPassphrase !== '') current.passphrase = envSyncPassphrase
  if (typeof current.passphrase !== 'string' || current.passphrase === '') {
    current.passphrase = randomBytes(24).toString('base64url')
  }
  for (const side of sides.values()) {
    const envToken = envSyncTokens[side.id]
    if (envToken !== '') {
      current.tokens[side.id] = { token: envToken, deviceId: 'external' }
      continue
    }
    if (typeof current.tokens[side.id]?.token !== 'string' || current.tokens[side.id].token === '') {
      const minted = await mintSyncToken(`console-${side.id}`)
      current.tokens[side.id] = minted
    }
  }
  // 场景夹具专用设备：只由控制台种子推送使用，不和 A/B 插件争租约。
  if (typeof current.tokens.seed?.token !== 'string' || current.tokens.seed.token === '') {
    current.tokens.seed = await mintSyncToken('console-seed')
  }
  writeSyncCredentials(current)
  sync.credentials = current
  return current
}

/** 外部模式：token/passphrase 必须由环境提供，不落盘。 */
function externalSyncCredentials() {
  if (envSyncPassphrase === '') throw new Error('外部同步服务端需要 DEV_CONSOLE_SYNC_PASSPHRASE')
  for (const side of sides.values()) {
    if (envSyncTokens[side.id] === '') {
      throw new Error(`外部同步服务端需要 DEV_CONSOLE_SYNC_TOKEN_${side.id.toUpperCase()}`)
    }
  }
  return {
    version: 1,
    serverUrl: syncUrl,
    passphrase: envSyncPassphrase,
    tokens: {
      a: { token: envSyncTokens.a, deviceId: 'external' },
      b: { token: envSyncTokens.b, deviceId: 'external' },
    },
  }
}

/** 等服务端健康检查通过。 */
async function waitForSyncHealth() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const health = await checkHealth(syncUrl)
    if (health !== undefined) {
      sync.health = health
      return
    }
    await new Promise((resolvePromise) => {
      const timer = setTimeout(resolvePromise, 250)
      timer.unref?.()
    })
  }
  throw new Error(`同步服务端在 10s 内没有通过 /health：${syncUrl}`)
}

/** 启动本地同步服务端。 */
function startSyncServer() {
  const child = spawn(process.execPath, [
    serverEntry, 'serve',
    '--data-dir', syncDataDir,
    '--host', bindHost,
    '--port', String(syncPort),
  ], {
    cwd: repoRoot,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  sync.child = child
  child.stdout.on('data', (chunk) => appendServerChunk('stdout', chunk))
  child.stderr.on('data', (chunk) => appendServerChunk('stderr', chunk))
  child.on('error', (error) => {
    sync.error = error.message
    sync.status = 'error'
    sync.ready = false
  })
  child.on('close', (code) => {
    for (const stream of ['stdout', 'stderr']) {
      if (sync.buffers[stream] !== '') appendServerChunk(stream, '\n')
    }
    const wasStopping = sync.stopping
    sync.stopping = false
    sync.child = null
    sync.ready = false
    sync.health = undefined
    if (wasStopping) {
      sync.status = 'idle'
      return
    }
    sync.status = 'error'
    if (sync.error === null) sync.error = `同步服务端退出（code ${String(code)}）`
    for (const side of sides.values()) {
      appendLog(side, 'error', sync.error, 'sync-server')
    }
  })
  return child
}

/** 确保同步服务端与凭据就绪；prepare 和 start 共用。 */
async function ensureSync() {
  if (sync.mode === 'off') {
    sync.status = 'off'
    sync.ready = false
    return
  }
  if (sync.ready) return
  if (sync.prepare !== null) return sync.prepare
  sync.prepare = (async () => {
    sync.status = 'starting'
    sync.error = null
    const existing = await checkHealth(syncUrl)
    if (existing !== undefined) sync.health = existing
    if (sync.mode === 'external') {
      sync.credentials = externalSyncCredentials()
      if (existing === undefined) throw new Error(`外部同步服务端不可达：${syncUrl}`)
      sync.ready = true
      sync.status = 'external'
      return
    }
    if (existing !== undefined && sync.child === null) {
      throw new Error(
        `端口 ${syncPort} 已有其他同步服务端；请停止它，或设置 DEV_CONSOLE_SYNC_SERVER、`
        + 'DEV_CONSOLE_SYNC_TOKEN_A/B、DEV_CONSOLE_SYNC_PASSPHRASE 指向它',
      )
    }
    await ensureSyncCredentials()
    if (existing === undefined) {
      startSyncServer()
      await waitForSyncHealth()
    }
    sync.ready = true
    sync.status = 'local'
  })().catch((error) => {
    sync.ready = false
    sync.status = 'error'
    sync.error = error instanceof Error ? error.message : String(error)
    for (const side of sides.values()) appendLog(side, 'error', sync.error, 'sync-server')
    throw error
  }).finally(() => {
    sync.prepare = null
  })
  return sync.prepare
}

/** 读取当前服务端初始化状态与本地初始化密钥。 */
async function setupCodeInfo() {
  const adminUrl = `${syncUrl}/admin`
  if (sync.mode !== 'local') {
    return {
      available: false,
      mode: sync.mode,
      adminUrl,
      reason: '外部同步服务端不由控制台管理',
    }
  }
  let initialized = false
  let serverReachable = false
  try {
    const response = await fetch(`${sync.url}/setup/state`, { signal: AbortSignal.timeout(2_000) })
    if (response.ok) {
      const body = await response.json()
      initialized = body?.value?.initialized === true
      serverReachable = true
    }
  } catch {
    // 服务端未启动时继续看本地文件，界面会提示。
  }
  let stored
  try {
    const parsed = JSON.parse(readFileSync(onboardingCodeFile, 'utf8'))
    if (typeof parsed?.code === 'string' && Number.isSafeInteger(parsed?.expiresAt)) {
      stored = { code: parsed.code, expiresAt: parsed.expiresAt }
    }
  } catch {
    // 没有文件或文件损坏。
  }
  const expiresAt = stored?.expiresAt
  const valid = stored !== undefined && expiresAt !== undefined && expiresAt > Date.now()
  if (initialized) {
    return {
      available: false,
      initialized: true,
      serverReachable,
      adminUrl,
      expiresAt,
      reason: '服务端已完成初始化，请用管理密码登录管理台',
    }
  }
  if (!serverReachable) {
    return {
      available: false,
      initialized,
      serverReachable,
      adminUrl,
      expiresAt,
      reason: '同步服务端未运行；启动服务端后会生成新的初始化密钥',
    }
  }
  if (!valid) {
    return {
      available: false,
      initialized,
      serverReachable,
      adminUrl,
      expiresAt,
      reason: '初始化密钥未生成或已过期；重启同步服务端会生成新密钥',
    }
  }
  return {
    available: true,
    initialized,
    serverReachable,
    adminUrl,
    code: stored.code,
    expiresAt,
  }
}

/** 重启本地同步服务端（保留数据），用于重新生成初始化密钥。 */
async function restartLocalSync() {
  if (sync.mode !== 'local') throw new Error('只有本地同步服务端可以重启')
  await stopSyncServer()
  sync.status = 'idle'
  sync.ready = false
  sync.error = null
  await ensureSync()
  return setupCodeInfo()
}

/** 停本地同步服务端。 */
async function stopSyncServer() {  const child = sync.child
  if (child === null) {
    sync.ready = false
    sync.status = sync.mode === 'off' ? 'off' : 'idle'
    return
  }
  sync.stopping = true
  sync.ready = false
  if (process.platform === 'win32') {
    await new Promise((resolvePromise) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      killer.on('close', () => resolvePromise())
      killer.on('error', () => resolvePromise())
    })
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
  }
  sync.child = null
  sync.ready = false
  sync.status = 'idle'
}


/** 带 HTTP 状态码的错误。 */
function httpError(statusCode, message, extra = {}) {
  const error = new Error(message)
  error.statusCode = statusCode
  Object.assign(error, extra)
  return error
}

/** 一侧是否处于准备、启动、运行或停止中。 */
function versionSideActive(side) {
  return side.preparing !== null
    || side.stopping === true
    || (side.child !== null && side.child.exitCode === null)
    || ['preparing', 'starting', 'running', 'stopping'].includes(side.status)
    || side.setup === 'preparing'
}

function anyVersionSideActive() {
  for (const side of sides.values()) if (versionSideActive(side)) return true
  return false
}

function versionInstallBusy() {
  for (const job of versionJobs.values()) if (job.status === 'installing') return true
  return false
}

/** 版本管理入口统一要求 A/B 都完全停止。 */
function assertNoRunningInstances() {
  for (const side of sides.values()) {
    if (versionSideActive(side)) {
      throw httpError(409, `请先停止实例 ${side.label}，等待其完全退出后再管理 DSH 版本`)
    }
  }
}

function assertNoVersionInstall() {
  if (versionInstallBusy()) throw httpError(409, '已有 DSH 版本安装/构建任务进行中，请等待完成')
}

/** 把任意输入变成可安全用作单级目录名的片段。 */
function versionDirPart(value) {
  return String(value).trim().replace(/[^A-Za-z0-9._-]+/gu, '_').replace(/^\.+$/u, '_') || '_'
}

function resolveVersionSettingPath(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text === '' ? '' : resolve(repoRoot, text)
}

function versionRootFor() {
  return resolveVersionSettingPath(versionSettings.versionsDir)
}

function pathInside(root, target) {
  if (root === '' || target === '') return false
  const rootResolved = resolve(root)
  const targetResolved = resolve(target)
  const prefix = rootResolved.endsWith(sep) ? rootResolved : `${rootResolved}${sep}`
  if (process.platform === 'win32') {
    return targetResolved !== rootResolved && targetResolved.toLowerCase().startsWith(prefix.toLowerCase())
  }
  return targetResolved !== rootResolved && targetResolved.startsWith(prefix)
}

function assertManagedVersionDir(kind, dir) {
  const root = versionRootFor(kind)
  if (root === '') throw httpError(400, '请先配置版本保存目录')
  if (!pathInside(root, dir)) throw httpError(400, `拒绝操作配置根目录之外的路径：${dir}`)
  if (!existsSync(root)) return
  const rootReal = realpathSync(root)
  let probe = resolve(dir)
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe || probe === root) break
    probe = parent
  }
  if (existsSync(probe) && (probe === root || pathInside(root, probe))) {
    const probeReal = realpathSync(probe)
    if (probeReal !== rootReal && !pathInside(rootReal, probeReal)) {
      throw httpError(400, `拒绝操作符号链接跳出的路径：${dir}`)
    }
  }
}

function versionRuntimeDir(record) {
  const root = versionRootFor(record.kind)
  if (root === '') return ''
  return record.kind === 'npm'
    ? join(root, 'npm', versionDirPart(record.spec))
    : join(root, 'source', versionDirPart(record.spec))
}

function versionRuntimeAvailable(record) {
  const dir = versionRuntimeDir(record)
  if (dir === '') return false
  if (!pathInside(versionRootFor(record.kind), dir)) return false
  if (record.kind === 'npm') {
    return existsSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  }
  if (record.kind === 'source') {
    return existsSync(join(dir, 'apps', 'cli', 'src', 'bin.ts'))
      && existsSync(join(dir, 'node_modules', 'tsx'))
  }
  return false
}

function versionRuntimeForSide(side) {
  const key = side.runtimeKey || 'global'
  if (key === 'global') {
    return {
      key: 'global', kind: 'global', label: '当前全局包', version: globalVersion,
      command: 'dsh', prefixArgs: [], cwd: repoRoot,
    }
  }
  const record = versionRuntimes.get(key)
  if (record === undefined) throw httpError(409, `DSH 版本不存在：${key}`)
  if (!versionRuntimeAvailable(record)) throw httpError(409, `DSH 版本不可用：${record.label || key}（版本目录缺失或尚未构建完成）`)
  if (record.kind === 'npm') {
    return {
      key, kind: 'npm', label: record.label || `npm ${record.spec}`, version: record.version || null,
      command: process.execPath,
      prefixArgs: [join(versionRuntimeDir(record), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')],
      cwd: repoRoot,
    }
  }
  return {
    key, kind: 'source', label: record.label || `源码 ${record.spec}`, version: record.version || null,
    command: process.execPath,
    prefixArgs: ['--import', 'tsx/esm', 'apps/cli/src/bin.ts'],
    cwd: versionRuntimeDir(record),
  }
}

function parseDshVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(String(value || '').trim())
  if (match === null) return null
  return {
    major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]),
    pre: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/** 比较 semver；任一方无法解析时返回 null。 */
function compareDshVersions(left, right) {
  const a = parseDshVersion(left)
  const b = parseDshVersion(right)
  if (a === null || b === null) return null
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNumeric = /^\d+$/u.test(x)
    const yNumeric = /^\d+$/u.test(y)
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

function downgradeInfoForSide(side) {
  const last = versionLastRun[side.id]
  if (!last || typeof last !== 'object') return null
  let runtime
  try {
    runtime = versionRuntimeForSide(side)
  } catch {
    return null
  }
  const fromVersion = typeof last.version === 'string' ? last.version : ''
  const toVersion = typeof runtime.version === 'string' ? runtime.version : ''
  if (fromVersion !== '' && toVersion !== '' && fromVersion === toVersion) return null
  const compared = compareDshVersions(toVersion, fromVersion)
  const needsConfirm = fromVersion === '' || toVersion === '' || compared === null || compared < 0
  if (!needsConfirm) return null
  const token = `version-downgrade|${side.id}|${last.runtimeKey || ''}|${fromVersion}|${runtime.key}|${toVersion}`
  return {
    side: side.id,
    from: { runtimeKey: last.runtimeKey || null, version: fromVersion || null },
    to: { runtimeKey: runtime.key, version: toVersion || null, label: runtime.label },
    unresolved: fromVersion === '' || toVersion === '' || compared === null,
    token,
  }
}

function listVersionEntries() {
  const entries = [{
    key: 'global',
    kind: 'global',
    label: '当前全局包',
    spec: 'dsh',
    version: globalVersion,
    available: true,
    status: 'ready',
    detail: 'PATH 中的 dsh',
  }]
  for (const [key, record] of versionRuntimes) {
    const available = versionRuntimeAvailable(record)
    entries.push({
      key,
      kind: record.kind,
      label: record.label || key,
      spec: record.spec,
      version: record.version || null,
      available,
      status: available ? 'ready' : 'missing',
      dir: versionRuntimeDir(record) || null,
      repository: record.repository || null,
      commit: record.commit || null,
      fallbackRemoteUsed: record.fallbackRemoteUsed || null,
    })
  }
  for (const [key, job] of versionJobs) {
    if (versionRuntimes.has(key)) continue
    entries.push({
      key,
      kind: job.kind,
      label: job.label,
      spec: job.spec,
      version: null,
      available: false,
      status: job.status,
      error: job.error || null,
      phase: job.phase || null,
      startedAt: job.startedAt || null,
    })
  }
  return entries
}

function versionSnapshot() {
  const installing = versionInstallBusy()
  return {
    settings: { ...versionSettings },
    entries: listVersionEntries(),
    installing,
    canManage: !anyVersionSideActive() && !installing,
    globalVersion,
  }
}

function sideVersionState(side) {
  const key = side.runtimeKey || 'global'
  let label = '当前全局包'
  let version = globalVersion
  let ready = true
  if (key !== 'global') {
    const record = versionRuntimes.get(key)
    if (record === undefined) {
      label = key
      version = null
      ready = false
    } else {
      label = record.label || key
      version = record.version || null
      ready = versionRuntimeAvailable(record)
    }
  }
  return {
    runtimeKey: key,
    runtimeLabel: label,
    runtimeVersion: version,
    runtimeReady: ready,
    lastRun: versionLastRun[side.id] || null,
  }
}

function loadVersionState() {
  const savedSettings = readJson(versionSettingsFile)
  if (savedSettings !== undefined && savedSettings !== null && typeof savedSettings === 'object') {
    for (const key of Object.keys(versionSettings)) {
      if (typeof savedSettings[key] === 'string') versionSettings[key] = savedSettings[key]
    }
  }
  const saved = readJson(versionRuntimeFile)
  if (saved !== undefined && saved !== null && typeof saved === 'object') {
    if (saved.selected !== undefined && saved.selected !== null && typeof saved.selected === 'object') {
      for (const id of ['a', 'b']) {
        if (typeof saved.selected[id] === 'string' && saved.selected[id] !== '') versionSelected[id] = saved.selected[id]
      }
    }
    if (saved.lastRun !== undefined && saved.lastRun !== null && typeof saved.lastRun === 'object') {
      for (const id of ['a', 'b']) {
        const record = saved.lastRun[id]
        if (record !== undefined && record !== null && typeof record === 'object') {
          versionLastRun[id] = {
            runtimeKey: typeof record.runtimeKey === 'string' ? record.runtimeKey : null,
            version: typeof record.version === 'string' ? record.version : null,
            at: typeof record.at === 'number' ? record.at : null,
          }
        }
      }
    }
    if (saved.runtimes !== undefined && saved.runtimes !== null && typeof saved.runtimes === 'object') {
      for (const [key, record] of Object.entries(saved.runtimes)) {
        if (record === null || typeof record !== 'object') continue
        if (record.kind !== 'npm' && record.kind !== 'source') continue
        if (typeof record.spec !== 'string' || record.spec.trim() === '') continue
        versionRuntimes.set(key, {
          key,
          kind: record.kind,
          spec: record.spec,
          label: typeof record.label === 'string' ? record.label : key,
          version: typeof record.version === 'string' ? record.version : null,
          repository: typeof record.repository === 'string' ? record.repository : null,
          commit: typeof record.commit === 'string' ? record.commit : null,
          fallbackRemoteUsed: typeof record.fallbackRemoteUsed === 'string' ? record.fallbackRemoteUsed : null,
          installedAt: typeof record.installedAt === 'number' ? record.installedAt : null,
        })
      }
    }
  }
  if (versionSettings.versionsDir.trim() === '') versionSettings.versionsDir = defaultVersionDir
  for (const side of sides.values()) {
    const selected = versionSelected[side.id] || 'global'
    side.runtimeKey = selected === 'global' || versionRuntimes.has(selected) ? selected : 'global'
    versionSelected[side.id] = side.runtimeKey
  }
}

function saveVersionSettings() {
  mkdirSync(versionStateRoot, { recursive: true })
  writeFileSync(versionSettingsFile, `${JSON.stringify(versionSettings, null, 2)}\n`)
}

function saveVersionRuntimeState() {
  mkdirSync(versionStateRoot, { recursive: true })
  writeFileSync(versionRuntimeFile, `${JSON.stringify({
    selected: versionSelected,
    lastRun: versionLastRun,
    runtimes: Object.fromEntries(versionRuntimes),
  }, null, 2)}\n`)
}

function ensureWorkspaceOverlay(side) {
  const overlay = join(dirname(side.home), 'overlay.yml')
  mkdirSync(dirname(overlay), { recursive: true })
  writeFileSync(overlay, [
    '# 由 dev/console 生成：把该侧首次使用的工作区限制在临时目录内。',
    '- id: workspace-controller',
    '  config:',
    `    documentsDirectory: '${side.documents.replace(/\\/gu, '/')}'`,
    '',
  ].join('\n'))
  return overlay
}

/** 判断路径在控制台临时根内。 */
function insideTempRoot(path) {
  const resolved = resolve(path)
  const root = resolve(tempRoot)
  return resolved !== root && resolved.startsWith(`${root}${sep}`)
}

/** 清空一侧日志并通知 SSE 客户端。 */
function clearSideLogs(side) {
  side.logs = []
  side.nextLogId = 1
  for (const client of side.clients) sse(client, 'clear', {})
}

/** 清理选中的 DSH 数据和/或本地同步服务端。 */
async function cleanData(request) {
  const selected = Array.isArray(request?.sides)
    ? request.sides.filter((id) => id === 'a' || id === 'b')
    : []
  const cleanServer = request?.server === true
  if (selected.length === 0 && !cleanServer) throw new Error('没有选择要清理的数据')

  const removed = { sides: [], server: false }
  for (const id of selected) {
    const side = sides.get(id)
    if (side === undefined) continue
    await stopSide(side)
    const dir = join(tempRoot, id)
    if (!insideTempRoot(dir)) throw new Error(`拒绝清理临时目录之外的路径：${dir}`)
    rmSync(dir, { recursive: true, force: true })
    side.home = join(tempRoot, id, 'home')
    side.documents = join(tempRoot, id, 'documents')
    side.url = null
    side.status = 'idle'
    side.setup = 'unknown'
    side.lastError = null
    side.installedRuntime = null
    side.runtimeAtLaunch = null
    versionLastRun[side.id] = null
    saveVersionRuntimeState()
    side.buffers = { stdout: '', stderr: '' }
    side.tokenSince = 0
    clearSideLogs(side)
    removed.sides.push(id)
  }

  if (cleanServer) {
    if (sync.mode !== 'local') throw new Error('外部同步服务端不能由控制台清理')
    await stopSyncServer()
    for (const side of sides.values()) await stopSide(side)
    if (!insideTempRoot(syncDataDir)) throw new Error(`拒绝清理临时目录之外的路径：${syncDataDir}`)
    rmSync(syncDataDir, { recursive: true, force: true })
    if (!insideTempRoot(syncCredentialsFile)) throw new Error(`拒绝清理临时目录之外的路径：${syncCredentialsFile}`)
    rmSync(syncCredentialsFile, { force: true })
    sync.credentials = undefined
    sync.ready = false
    sync.error = null
    sync.status = 'idle'
    sync.buffers = { stdout: '', stderr: '' }
    removed.server = true
  }
  return removed
}

/** 重新应用预配置：确保服务端/凭据，再重启正在运行的实例。 */
async function restorePreconfigured(restart = true) {
  if (sync.mode === 'off') throw new Error('同步预配置已关闭（DEV_CONSOLE_SYNC=off）')
  await ensureSync()
  const restarted = []
  if (!restart) return { sync: state().sync, restarted }
  for (const side of sides.values()) {
    const wasRunning = side.child !== null && side.child.exitCode === null
    if (!wasRunning) continue
    await stopSide(side)
    await startSide(side)
    restarted.push(side.id)
  }
  return { sync: state().sync, restarted }
}

/** 导入大会话时注入的图片：渲染好的 logo PNG（`DEV_CONSOLE_BENCH_IMAGES` 控制张数，默认 2）。 */
function benchAttachments() {
  const count = Number(process.env.DEV_CONSOLE_BENCH_IMAGES ?? '2')
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('DEV_CONSOLE_BENCH_IMAGES 必须是非负整数')
  return ['logo.png', 'logo-dark.png'].slice(0, Math.min(count, 2)).map((name) => ({
    name,
    data: readFileSync(join(repoRoot, 'tests', 'fixtures', 'attachments', name)),
  }))
}

/** 把形状轨迹生成的大会话导入选中的临时实例。 */
async function importLargeSession(request) {
  if (!existsSync(benchTracePath)) {
    throw new Error(`找不到大会话形状轨迹：${benchTracePath}（可用 pnpm bench:trace 生成）`)
  }
  const selected = Array.isArray(request?.sides)
    ? request.sides.filter((id) => id === 'a' || id === 'b')
    : []
  if (selected.length === 0) throw new Error('没有选择要导入的实例')
  const trace = JSON.parse(readFileSync(benchTracePath, 'utf8'))
  const { importBenchSession } = await import('../../tests/tools/import-bench-session.ts')
  const imported = []
  for (const id of selected) {
    const side = sides.get(id)
    if (side === undefined) continue
    const wasRunning = side.child !== null && side.child.exitCode === null
    if (wasRunning) await stopSide(side)
    try {
      clearPluginConfig(side)
      await prepareSide(side)
      const cwd = join(side.documents, 'deepseek-harness', 'default-workspace')
      const result = importBenchSession({
        trace,
        home: side.home,
        cwd,
        id: 'session-bench-shape',
        attachments: benchAttachments(),
      })
      // 重新导入是全新会话；清掉同 id 的旧投影缓存，避免旧模型选择/标题行污染。
      rmSync(join(side.home, 'storages', 'session_projcache', 'sessions', `${result.sessionId}.json`), { force: true })
      appendLog(
        side,
        'info',
        `已导入大会话 ${result.sessionId}（${(result.bytes / 1_048_576).toFixed(1)} MB`
          + `${result.attachments > 0 ? `，${result.attachments} 张图片` : ''}）到 ${cwd}`,
        'bench',
      )
      imported.push({
        side: id,
        sessionId: result.sessionId,
        bytes: result.bytes,
        attachments: result.attachments,
        restarted: wasRunning,
      })
      if (wasRunning) await startSide(side)
    } catch (error) {
      if (wasRunning) await startSide(side).catch(() => {})
      throw error
    }
  }
  return { imported }
}

/** 删除临时 profile 的场景插件配置 patch。 */
function clearPluginConfig(side) {
  rmSync(side.scenarioPatch, { force: true })
}

/** 写入临时 profile 的场景插件配置 patch（JSON 也是合法 YAML）。 */
function setPluginConfig(side, config) {
  mkdirSync(dirname(side.scenarioPatch), { recursive: true })
  writeFileSync(side.scenarioPatch, JSON.stringify([{ id: 'session-cloudsync', config }], null, 2))
}

/** 重置一侧的临时 home/documents，用于可重复的场景夹具。 */
async function resetSideForScenario(side) {
  if (side.child !== null && side.child.exitCode === null) await stopSide(side)
  clearPluginConfig(side)
  rmSync(side.home, { recursive: true, force: true })
  rmSync(side.documents, { recursive: true, force: true })
  side.logs = []
  side.url = null
  side.status = 'idle'
  side.setup = 'unknown'
  side.installedRuntime = null
  side.runtimeAtLaunch = null
  await prepareSide(side)
}

/** 按场景导入会话夹具。 */
async function importSession(request) {
  const scenarioId = typeof request?.scenarioId === 'string' && request.scenarioId !== ''
    ? request.scenarioId
    : 'benchmark-large'
  const selectedSides = Array.isArray(request?.sides) ? request.sides : []
  const result = await runScenario(scenarioId, { sides: selectedSides }, {
    importLargeSession,
    syncMode: sync.mode,
    ensureSync,
    getSyncInfo: () => ({
      url: sync.url,
      passphrase: sync.credentials?.passphrase,
      tokens: sync.credentials?.tokens,
    }),
    getSide: (id) => sides.get(id),
    stopAllSides: async () => {
      await Promise.all([...sides.values()].map((side) => stopSide(side)))
    },
    clearLocalSyncLease: async () => {
      if (sync.mode !== 'local') return
      const dbFile = join(syncDataDir, 'db.sqlite')
      if (!existsSync(dbFile)) return
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(dbFile)
      try {
        db.prepare(`DELETE FROM leases WHERE dataset = 'default' AND resource = 'sync'`).run()
      } finally {
        db.close()
      }
    },
    clearScenarioRemoteSessions: async () => {
      if (sync.mode !== 'local') return
      const dbFile = join(syncDataDir, 'db.sqlite')
      if (!existsSync(dbFile)) return
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(dbFile)
      try {
        // 只清理控制台场景生成的测试会话；真实用户会话/设备台账不动。
        for (const table of ['append_requests', 'tombstones', 'session_resets', 'session_events', 'sessions']) {
          db.prepare(`DELETE FROM ${table} WHERE session_id LIKE 'session-scn-%'`).run()
        }
      } finally {
        db.close()
      }
    },
    getActiveSyncLease: async (sideId) => {
      if (sync.mode !== 'local' || sync.credentials === undefined) return undefined
      const credential = sync.credentials.tokens?.[sideId]
      if (credential === undefined) return undefined
      const dbFile = join(syncDataDir, 'db.sqlite')
      if (!existsSync(dbFile)) return undefined
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(dbFile)
      try {
        const row = db.prepare(
          `SELECT device_id, client_id, lease_until FROM leases WHERE dataset = 'default' AND resource = 'sync'`,
        ).get()
        if (row === undefined
          || String(row.device_id) !== credential.deviceId
          || Number(row.lease_until) <= Date.now()) return undefined
        return {
          token: credential.token,
          clientId: String(row.client_id),
          leaseUntil: Number(row.lease_until),
        }
      } finally {
        db.close()
      }
    },
    stopSide,
    prepareSide,
    startSide,
    resetSideForScenario,
    setPluginConfig,
    clearPluginConfig,
    appendLog,
    getTrace: () => JSON.parse(readFileSync(benchTracePath, 'utf8')),
  })
  return { scenarioId, ...result, assertions: result.assertions ?? [] }
}

/** 追加一个 host 子进程的数据块，按行切分。 */
function appendHostChunk(side, stream, chunk) {
  const input = side.buffers[stream] + chunk.toString('utf8')
  const lines = input.split('\n')
  side.buffers[stream] = lines.pop() ?? ''
  for (const line of lines) {
    const text = clean(line)
    if (text.trim() !== '') appendLog(side, levelOf(text), text, `host:${stream}`)
  }
}

/** 清理 DSH 嵌套环境变量，并注入本侧同步预配置。 */
function cleanDshEnv(side) {
  const env = { ...process.env, DSH_HOME: side.home }
  for (const key of ['DSH_SESSION_ID', 'DSH_SHELL', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_WEB_URL']) delete env[key]
  env.DSH_SESSION_CLOUDSYNC_DEV_LOG = `http://${bindHost}:${consolePort}/api/log/${side.id}`
  if (sync.ready && sync.credentials !== undefined) {
    const credential = sync.credentials.tokens[side.id]
    if (credential !== undefined) {
      env.DSH_SESSION_CLOUDSYNC_SERVER_URL = sync.url
      env.DSH_SESSION_CLOUDSYNC_TOKEN = credential.token
      env.DSH_SESSION_CLOUDSYNC_PASSPHRASE = sync.credentials.passphrase
      env.DSH_SESSION_CLOUDSYNC_DEVICE_NAME = `console-${side.id}`
    }
  } else {
    for (const key of [
      'DSH_SESSION_CLOUDSYNC_SERVER_URL',
      'DSH_SESSION_CLOUDSYNC_TOKEN',
      'DSH_SESSION_CLOUDSYNC_PASSPHRASE',
      'DSH_SESSION_CLOUDSYNC_DEVICE_NAME',
    ]) delete env[key]
  }
  if (fakeAi !== undefined) {
    env.DEEPSEEK_BASE_URL = fakeAi.url
    env.DEEPSEEK_API_KEY = 'sk-local-dev-fake'
  }
  return env
}

/** Windows cmd 最小引号处理。 */
function quoteCmd(value) {
  return /[\s"]/u.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value
}

/**
 * 跑一个子进程并把输出写进对应控制台。
 * @param {ReturnType<typeof makeSide>} side - 侧。
 * @param {string} command - 可执行文件。
 * @param {string[]} args - 参数。
 * @param {NodeJS.ProcessEnv} env - 环境。
 * @param {number} timeoutMs - 超时。
 * @param {{ cwd?: string, source?: string }} options - 工作目录与日志来源。
 * @returns {Promise<number>} 退出码。
 */
function runProcess(side, command, args, env, timeoutMs = 180_000, options = {}) {
  return new Promise((resolvePromise) => {
    const cwd = options.cwd ?? repoRoot
    const source = options.source ?? 'setup'
    appendLog(side, 'info', `$ ${command} ${args.join(' ')}`, source)
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (typeof options.onChild === 'function') options.onChild(child)
    let settled = false
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(code)
    }
    const collect = (stream) => (chunk) => {
      for (const line of clean(chunk.toString('utf8')).split('\n')) {
        if (line.trim() !== '') appendLog(side, levelOf(line), line, `${source}:${stream}`)
      }
    }
    child.stdout.on('data', collect('stdout'))
    child.stderr.on('data', collect('stderr'))
    child.on('error', (error) => {
      appendLog(side, 'error', `启动失败：${error.message}`, source)
      finish(-1)
    })
    child.on('close', (code) => finish(code ?? -1))
    const timer = setTimeout(() => {
      appendLog(side, 'error', `命令超时（${timeoutMs}ms），已终止`, 'setup')
      child.kill('SIGTERM')
      finish(-1)
    }, timeoutMs)
    timer.unref?.()
  })
}

/** Windows 上 npm/npx/pnpm/dsh 经过 cmd.exe；其余命令直接 spawn。 */
function toolInvocation(command, args) {
  if (process.platform === 'win32' && ['npm', 'npx', 'pnpm', 'dsh'].includes(command)) {
    const line = [command, ...args].map(quoteCmd).join(' ')
    return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', line] }
  }
  return { command, args }
}

/** 捕获命令输出；用于版本号、远端地址等不应刷满日志的短查询。 */
function captureTool(command, args, options = {}) {
  const launch = toolInvocation(command, args)
  return capture(launch.command, launch.args, options.env ?? { ...process.env }, options.timeoutMs ?? 30_000, options.cwd ?? repoRoot)
}

/** 在指定 cwd 跑工具并把日志写到侧控制台。 */
function runTool(side, command, args, options = {}) {
  const launch = toolInvocation(command, args)
  return runProcess(side, launch.command, launch.args, options.env ?? { ...process.env }, options.timeoutMs ?? 180_000, {
    cwd: options.cwd ?? repoRoot,
    source: options.source ?? 'setup',
    onChild: options.onChild,
  })
}

/** 跑 dsh 子命令；按当前侧选中的版本运行时，Windows 经过 cmd.exe。 */
function runDsh(side, args, env, timeoutMs) {
  const runtime = versionRuntimeForSide(side)
  if (runtime.kind === 'global') {
    if (process.platform === 'win32') {
      const line = ['dsh', ...args].map(quoteCmd).join(' ')
      return runProcess(side, process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], env, timeoutMs)
    }
    return runProcess(side, 'dsh', args, env, timeoutMs)
  }
  return runProcess(side, runtime.command, [...runtime.prefixArgs, ...args], env, timeoutMs, {
    cwd: runtime.cwd,
    source: 'setup',
  })
}

/** 探测全局 dsh 的版本号；失败保持原值。 */
async function refreshGlobalVersion() {
  const result = await captureTool('dsh', ['--version'], { timeoutMs: 30_000 })
  if (result.code !== 0) return globalVersion
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u.exec(`${result.stdout}\n${result.stderr}`)
  if (match !== null) globalVersion = match[1]
  return globalVersion
}

/**
 * 打开本机系统原生目录选择器。
 *
 * 浏览器出于安全限制拿不到所选目录的绝对路径，所以这里由 dev console 服务端
 * 打开同一台机器上的目录对话框，再把选中的路径返回给页面。
 */
async function pickNativeDirectory(initial) {
  const initialPath = resolveVersionSettingPath(initial)
  if (process.platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$d.Description = $env:DSH_PICK_TITLE',
      '$d.ShowNewFolderButton = $true',
      'if ($env:DSH_PICK_INITIAL -and (Test-Path -LiteralPath $env:DSH_PICK_INITIAL)) { $d.SelectedPath = $env:DSH_PICK_INITIAL }',
      '$r = $d.ShowDialog()',
      'if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
    ].join('\n')
    const env = { ...process.env, DSH_PICK_INITIAL: initialPath, DSH_PICK_TITLE: '选择 DSH 版本相关目录' }
    let result = await capture('powershell.exe', ['-NoProfile', '-STA', '-Command', script], env, 300_000)
    if (result.code !== 0) {
      const fallback = await capture('pwsh', ['-NoProfile', '-STA', '-Command', script], env, 300_000)
      if (fallback.code === 0) result = fallback
      else return { ok: false, error: clean(fallback.stderr || result.stderr).trim() || '无法打开系统目录选择器，请手动填写路径' }
    }
    return { ok: true, path: clean(result.stdout).trim() || null }
  }
  if (process.platform === 'darwin') {
    const result = await capture('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择 DSH 版本相关目录")'], { ...process.env }, 300_000)
    if (result.code === 0) return { ok: true, path: result.stdout.trim() || null }
    if (/user cancel/iu.test(result.stderr)) return { ok: true, path: null }
    return { ok: false, error: clean(result.stderr).trim() || '无法打开系统目录选择器，请手动填写路径' }
  }
  if (process.platform === 'linux') {
    const args = ['--file-selection', '--directory', '--title=选择 DSH 版本相关目录']
    if (initialPath !== '') args.push(`--filename=${initialPath.replace(/\/+$/u, '')}/`)
    const result = await capture('zenity', args, { ...process.env }, 300_000)
    if (result.code === 0) return { ok: true, path: result.stdout.trim() || null }
    if (result.code === 1) return { ok: true, path: null }
    return { ok: false, error: clean(result.stderr).trim() || '无法打开系统目录选择器，请手动填写路径' }
  }
  return { ok: false, error: '当前平台无法打开系统目录选择器，请手动填写路径' }
}

function versionLogSide() {
  return sides.get('a') || [...sides.values()][0]
}

function validNpmVersion(value) {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value)
}

function validSourceRef(value) {
  return value.length > 0
    && value.length <= 160
    && !value.startsWith('-')
    && !value.startsWith('/')
    && !value.endsWith('/')
    && !value.includes('..')
    && /^[A-Za-z0-9._/-]+$/u.test(value)
}

function normalizeVersionRequest(source, value) {
  const kind = typeof source === 'string' ? source.trim() : ''
  const spec = typeof value === 'string' ? value.trim() : ''
  if (kind === 'npm') {
    if (!validNpmVersion(spec)) throw httpError(400, 'npm 版本号不合法，请填写完整 semver（例如 0.2.2-rc.1）')
    return { kind, spec, key: `npm:${spec}`, label: `npm ${spec}` }
  }
  if (kind === 'source') {
    if (!validSourceRef(spec)) throw httpError(400, '源码 ref 不合法：只支持 tag/branch 名称，不能包含空格、.. 或特殊字符')
    return { kind, spec, key: `source:${spec}`, label: `源码 ${spec}` }
  }
  throw httpError(400, '未知的版本来源')
}

function isHttpOrGitUrl(value) {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|git@|file:)/iu.test(value)
}

function normalizeGitSource(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  return isHttpOrGitUrl(text) ? text : resolve(repoRoot, text)
}

/** 读取本地已克隆仓库的 origin；没有或读取失败时返回空串。 */
async function gitOriginOf(path) {
  const result = await captureTool('git', ['-C', path, 'remote', 'get-url', 'origin'], { timeoutMs: 30_000 })
  return result.code === 0 ? result.stdout.trim() : ''
}

function readVersionField(dir, file) {
  const pkg = readJson(join(dir, ...file))
  return typeof pkg?.version === 'string' ? pkg.version : null
}

async function installSourceVersion(job, dir) {
  const side = versionLogSide()
  const run = (command, args, options = {}) => {
    if (job.cancelled === true) return Promise.resolve(-1)
    return runTool(side, command, args, {
      ...options,
      onChild: (child) => { job.child = child },
    })
  }
  const source = normalizeGitSource(versionSettings.sourceRepo)
  if (source === '') throw new Error('请先配置源码仓库地址或本地 Git 仓库路径')
  const sourceIsUrl = isHttpOrGitUrl(source)
  if (!sourceIsUrl && !existsSync(source)) throw new Error(`源码仓库路径不存在：${source}`)
  mkdirSync(dir, { recursive: true })

  let code = await run('git', ['init'], { cwd: dir, timeoutMs: 60_000, source: 'versions' })
  if (code !== 0) throw new Error(`git init 失败（exit ${code}）`)

  job.phase = '获取 ' + job.spec
  code = await run('git', ['fetch', '--depth', '1', source, job.spec], {
    cwd: dir, timeoutMs: 600_000, source: 'versions',
  })
  let usedFallback = null
  if (code !== 0) {
    let fallback = normalizeGitSource(versionSettings.sourceFallbackRemote)
    if (fallback === '' && !sourceIsUrl) {
      const origin = await gitOriginOf(source)
      if (origin !== '') fallback = isHttpOrGitUrl(origin) ? origin : resolve(source, origin)
    }
    if (fallback !== '' && fallback !== source) {
      appendLog(side, 'warn', `从 ${source} 获取 ${job.spec} 失败，回退远端：${fallback}`, 'versions')
      job.phase = '回退远端获取 ' + job.spec
      code = await run('git', ['fetch', '--depth', '1', fallback, job.spec], {
        cwd: dir, timeoutMs: 600_000, source: 'versions',
      })
      if (code === 0) usedFallback = fallback
    }
  }
  if (code !== 0) {
    throw new Error('git fetch 失败：ref 可能不在本地浅层 clone 中，且没有可用的远端回退')
  }

  job.phase = '检出 ' + job.spec
  code = await run('git', ['checkout', '--detach', 'FETCH_HEAD'], { cwd: dir, timeoutMs: 120_000, source: 'versions' })
  if (code !== 0) throw new Error(`git checkout 失败（exit ${code}）`)
  const commitResult = await captureTool('git', ['rev-parse', 'HEAD'], { cwd: dir, timeoutMs: 30_000 })
  const commit = commitResult.code === 0 ? commitResult.stdout.trim().split(/\s+/u)[0] || null : null

  const rootPkg = readJson(join(dir, 'package.json'))
  const packageManager = typeof rootPkg?.packageManager === 'string' ? rootPkg.packageManager.trim() : ''
  const pnpmMatch = /^pnpm@([0-9A-Za-z.+-]+)$/u.exec(packageManager)
  const pnpmCommand = pnpmMatch === null
    ? { command: 'pnpm', prefix: [] }
    : { command: 'npx', prefix: ['--yes', `pnpm@${pnpmMatch[1]}`] }

  job.phase = '安装源码依赖'
  // 不让 npx 在 clone 目录里解析到本地 node_modules/.bin/pnpm（其 Windows shim 在嵌套路径下会失效）；
  // 统一在仓库根目录启动 pnpm，再用 --dir 指向目标 checkout。
  code = await run(pnpmCommand.command, [...pnpmCommand.prefix, '--dir', dir, 'install', '--frozen-lockfile'], {
    cwd: repoRoot, timeoutMs: 1_800_000, source: 'versions',
  })
  if (code !== 0) throw new Error(`源码依赖安装失败（exit ${code}）`)
  job.phase = '构建源码'
  code = await run(pnpmCommand.command, [...pnpmCommand.prefix, '--dir', dir, 'run', 'build'], {
    cwd: repoRoot, timeoutMs: 1_800_000, source: 'versions',
  })
  if (code !== 0) throw new Error(`源码构建失败（exit ${code}）`)
  if (!existsSync(join(dir, 'apps', 'cli', 'src', 'bin.ts')) || !existsSync(join(dir, 'node_modules', 'tsx'))) {
    throw new Error('源码构建结束但缺少 CLI 入口或 tsx 依赖')
  }
  const version = readVersionField(dir, ['apps', 'cli', 'package.json'])
    || readVersionField(dir, ['package.json'])
  return {
    key: job.key,
    kind: 'source',
    spec: job.spec,
    label: `源码 ${job.spec}`,
    version,
    repository: source,
    commit,
    fallbackRemoteUsed: usedFallback,
    installedAt: Date.now(),
  }
}

async function installNpmVersion(job, dir) {
  const side = versionLogSide()
  const run = (command, args, options = {}) => {
    if (job.cancelled === true) return Promise.resolve(-1)
    return runTool(side, command, args, {
      ...options,
      onChild: (child) => { job.child = child },
    })
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'dsh-dev-console-runtime', private: true }, null, 2)}\n`)
  job.phase = '安装 npm 包'
  const code = await run('npm', [
    'install', '--prefix', dir, '--no-save', '--no-audit', '--no-fund', `@deepseek-ai/dsh@${job.spec}`,
  ], { cwd: repoRoot, timeoutMs: 1_200_000, source: 'versions' })
  if (code !== 0) throw new Error(`npm install 失败（exit ${code}）`)
  const version = readVersionField(dir, ['node_modules', '@deepseek-ai', 'dsh', 'package.json'])
  return {
    key: job.key,
    kind: 'npm',
    spec: job.spec,
    label: `npm ${job.spec}`,
    version,
    installedAt: Date.now(),
  }
}

async function installVersion(source, value) {
  assertNoRunningInstances()
  assertNoVersionInstall()
  const request = normalizeVersionRequest(source, value)
  const existing = versionRuntimes.get(request.key)
  if (existing !== undefined && versionRuntimeAvailable(existing)) return existing
  if (existing !== undefined) versionRuntimes.delete(request.key)
  versionJobs.delete(request.key)

  const job = {
    key: request.key,
    kind: request.kind,
    spec: request.spec,
    label: request.label,
    status: 'installing',
    phase: '准备目录',
    error: null,
    startedAt: Date.now(),
    child: null,
    cancelled: false,
  }
  versionJobs.set(request.key, job)
  let dir = ''
  try {
    const root = versionRootFor(request.kind)
    if (root === '') {
      throw new Error('请先配置版本保存目录')
    }
    dir = request.kind === 'npm'
      ? join(root, 'npm', versionDirPart(request.spec))
      : join(root, 'source', versionDirPart(request.spec))
    assertManagedVersionDir(request.kind, dir)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    const record = request.kind === 'npm'
      ? await installNpmVersion(job, dir)
      : await installSourceVersion(job, dir)
    if (!versionRuntimeAvailable(record)) throw new Error('安装结束但版本入口不可用')
    versionRuntimes.set(request.key, record)
    versionJobs.delete(request.key)
    saveVersionRuntimeState()
    appendLog(versionLogSide(), 'info', `DSH 版本已安装：${record.label}${record.version ? ` (${record.version})` : ''}`, 'versions')
    return record
  } catch (error) {
    job.status = 'error'
    job.error = job.cancelled === true ? '安装已取消' : (error instanceof Error ? error.message : String(error))
    if (dir !== '') {
      try {
        assertManagedVersionDir(request.kind, dir)
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
      } catch {
        // 清理失败不影响安装错误上报。
      }
    }
    appendLog(versionLogSide(), 'error', `DSH 版本安装失败：${request.label}：${job.error}`, 'versions')
    throw job.cancelled === true ? httpError(409, '安装已取消') : error
  }
}

function terminateChildProcess(child) {
  if (child === null || child === undefined || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
    }
  } catch {
    // 子进程已经退出。
  }
}

function cancelVersion(key) {
  const job = versionJobs.get(key)
  if (job === undefined || job.status !== 'installing') throw httpError(404, `没有正在安装的版本：${key}`)
  job.cancelled = true
  job.phase = '正在取消…'
  terminateChildProcess(job.child)
  appendLog(versionLogSide(), 'warn', `已请求取消 DSH 版本安装：${job.label}`, 'versions')
  return { key }
}

async function removeVersion(key) {
  assertNoRunningInstances()
  assertNoVersionInstall()
  if (key === 'global') throw httpError(400, '全局包版本不能删除')
  const record = versionRuntimes.get(key)
  if (record === undefined && !versionJobs.has(key)) throw httpError(404, `版本不存在：${key}`)
  if (record !== undefined) {
    const dir = versionRuntimeDir(record)
    if (dir !== '') {
      assertManagedVersionDir(record.kind, dir)
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    }
    versionRuntimes.delete(key)
    for (const side of sides.values()) {
      if (side.runtimeKey !== key) continue
      side.runtimeKey = 'global'
      versionSelected[side.id] = 'global'
      side.setup = 'unknown'
      side.lastError = null
    }
  }
  versionJobs.delete(key)
  saveVersionRuntimeState()
  return { removed: key }
}

function selectRuntime(sideId, key) {
  assertNoRunningInstances()
  assertNoVersionInstall()
  const side = sides.get(sideId)
  if (side === undefined) throw httpError(400, '未知的实例')
  if (key !== 'global') {
    const record = versionRuntimes.get(key)
    if (record === undefined) throw httpError(404, `版本不存在：${key}`)
    if (!versionRuntimeAvailable(record)) throw httpError(409, `版本不可用：${record.label || key}`)
  }
  if (side.runtimeKey === key) return sideVersionState(side)
  side.runtimeKey = key
  versionSelected[sideId] = key
  side.setup = 'unknown'
  side.lastError = null
  saveVersionRuntimeState()
  return sideVersionState(side)
}

function updateVersionSettings(body) {
  assertNoRunningInstances()
  assertNoVersionInstall()
  const next = { ...versionSettings }
  for (const key of ['versionsDir', 'sourceRepo', 'sourceFallbackRemote']) {
    if (typeof body?.[key] === 'string') next[key] = body[key].trim()
  }
  if (next.versionsDir === '') next.versionsDir = defaultVersionDir
  versionSettings = next
  saveVersionSettings()
  for (const side of sides.values()) {
    if (side.runtimeKey === 'global') continue
    const record = versionRuntimes.get(side.runtimeKey)
    if (record !== undefined && versionRuntimeAvailable(record)) continue
    side.runtimeKey = 'global'
    versionSelected[side.id] = 'global'
    side.setup = 'unknown'
    side.lastError = null
  }
  saveVersionRuntimeState()
  return { ...versionSettings }
}

/** 构建插件产物；多侧共享一次。默认每轮准备都重建，避免 dev 面板用到旧 lib。 */
async function ensureBuilt(side) {
  if (process.env.DEV_CONSOLE_SKIP_BUILD === '1' && pluginBuilt()) return
  if (buildPromise === undefined) {
    appendLog(side, 'info', '构建插件 lib/…', 'setup')
    buildPromise = runProcess(side, process.execPath, [pluginBuild], { ...process.env }, 180_000)
      .then((code) => {
        if (code !== 0) throw new Error(`插件构建失败（exit ${code}）`)
        if (!pluginBuilt()) throw new Error('插件构建结束但没有 lib/index.js')
      })
      .finally(() => {
        buildPromise = undefined
      })
  }
  await buildPromise
}

/** 准备一侧：建目录、构建、安装插件。 */
async function prepareSide(side, force = false) {
  if (side.preparing !== null) return side.preparing
  side.preparing = (async () => {
    side.setup = 'preparing'
    side.lastError = null
    appendLog(side, 'info', `准备实例 ${side.label}（${side.home}）`, 'setup')
    assertNoVersionInstall()
    const runtime = versionRuntimeForSide(side)
    appendLog(side, 'info', `DSH 运行时：${runtime.label}${runtime.version ? ` ${runtime.version}` : ''}`, 'setup')
    mkdirSync(side.home, { recursive: true })
    mkdirSync(side.documents, { recursive: true })
    await ensureSync()
    await ensureBuilt(side)
    if (force || !pluginInstalled(side) || side.installedRuntime !== runtime.key) {
      appendLog(side, 'info', '安装/更新 dsh-session-cloudsync 到该实例 profile…', 'setup')
      const code = await runDsh(side, ['plugin', '--profile', 'web', 'add', pluginDir], cleanDshEnv(side))
      if (code !== 0) throw new Error(`dsh plugin add 失败（exit ${code}）`)
      side.installedRuntime = runtime.key
    }
    // 可选：额外装 registry bundle，用于测试跨设备插件版本差异。
    // 例：DEV_CONSOLE_EXTRA_A=dsh-plugin-release-probe@0.0.2
    //     DEV_CONSOLE_EXTRA_B=dsh-plugin-release-probe@0.0.8
    const extraSpecs = (process.env[`DEV_CONSOLE_EXTRA_${side.id.toUpperCase()}`] ?? '')
      .split(',')
      .map((spec) => spec.trim())
      .filter((spec) => spec !== '')
    for (const spec of extraSpecs) {
      if (!/^\S+$/u.test(spec)) throw new Error(`额外插件 spec 非法：${spec}`)
      appendLog(side, 'info', `安装额外插件：${spec}`, 'setup')
      const code = await runDsh(side, ['plugin', '--profile', 'web', 'add', spec], cleanDshEnv(side))
      if (code !== 0) throw new Error(`dsh plugin add ${spec} 失败（exit ${code}）`)
    }
    side.setup = 'ready'
    appendLog(side, 'info', `实例 ${side.label} 准备完成`, 'setup')
  })().catch((error) => {
    side.setup = 'error'
    side.lastError = error instanceof Error ? error.message : String(error)
    appendLog(side, 'error', `准备失败：${side.lastError}`, 'setup')
    throw error
  }).finally(() => {
    side.preparing = null
  })
  return side.preparing
}

/** 启动一侧。 */
async function startSide(side, options = {}) {
  if (side.child !== null && side.child.exitCode === null) return { started: false, reason: '已在运行' }
  if (side.runtimeKey === 'global') await refreshGlobalVersion()
  const downgrade = downgradeInfoForSide(side)
  if (downgrade !== null && options.confirmDowngrade !== downgrade.token) {
    throw httpError(409, `实例 ${side.label} 的版本降级需要确认`, {
      code: 'downgrade-required',
      downgrades: [downgrade],
    })
  }
  assertNoVersionInstall()
  await prepareSide(side)
  if (side.child !== null && side.child.exitCode === null) return { started: false, reason: '已在运行' }
  const runtime = versionRuntimeForSide(side)

  side.status = 'starting'
  side.lastError = null
  side.url = null
  side.stopping = false
  appendLog(side, 'info', `启动 DSH ${side.label} :${side.port}`, 'host')
  appendLog(side, 'info', fakeAi === undefined
    ? '模型：真实模型（假模型关闭）'
    : `模型：本地假模型 ${fakeAi.url}（deepseek-official；账号路由已禁用）`, 'host')
  side.tokenSince = side.logs.length

  const overlay = ensureWorkspaceOverlay(side)
  let child
  if (runtime.kind === 'global') {
    const args = ['--port', String(side.port), '--home', side.home, '--documents', side.documents]
    if (fakeAi !== undefined) args.push('--patch', fakeAiOverlay)
    if (existsSync(side.scenarioPatch)) args.push('--patch', side.scenarioPatch)
    if (credentials !== undefined) args.push('--credentials', credentials)
    child = spawn(process.execPath, [devDsh, ...args], {
      cwd: repoRoot,
      env: cleanDshEnv(side),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
  } else {
    if (credentials !== undefined) copyFileSync(credentials, join(side.home, '.credentials.yaml'))
    const args = ['--profile', 'web', '--patch', overlay]
    if (fakeAi !== undefined) args.push('--patch', fakeAiOverlay)
    if (existsSync(side.scenarioPatch)) args.push('--patch', side.scenarioPatch)
    args.push('--no-open', '--port', String(side.port))
    child = spawn(runtime.command, [...runtime.prefixArgs, ...args], {
      cwd: runtime.cwd,
      env: cleanDshEnv(side),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
  }
  side.child = child
  side.runtimeAtLaunch = runtime
  side.status = 'starting'
  child.stdout.on('data', (chunk) => appendHostChunk(side, 'stdout', chunk))
  child.stderr.on('data', (chunk) => appendHostChunk(side, 'stderr', chunk))
  child.on('error', (error) => {
    side.lastError = error.message
    side.status = 'error'
    side.runtimeAtLaunch = null
    appendLog(side, 'error', `DSH 启动失败：${error.message}`, 'host')
  })
  child.on('close', (code) => {
    if (side.tokenTimer !== null) {
      clearInterval(side.tokenTimer)
      side.tokenTimer = null
    }
    for (const stream of ['stdout', 'stderr']) {
      if (side.buffers[stream] !== '') appendHostChunk(side, stream, '\n')
    }
    const wasStopping = side.stopping
    appendLog(side, code === 0 || wasStopping ? 'info' : 'error', `DSH ${side.label} 退出（code ${String(code)}）`, 'host')
    side.child = null
    side.runtimeAtLaunch = null
    side.url = null
    side.status = code === 0 || wasStopping ? 'idle' : 'error'
    side.stopping = false
  })

  // 从 host 日志里抓 token URL；抓不到就保持 null，页面会显示等待。
  side.tokenTimer = setInterval(() => {
    if (side.url !== null || side.child === null) return
    const text = side.logs.slice(side.tokenSince).map((entry) => entry.message).join('\n')
    const matches = [...text.matchAll(/[?&]token=([A-Za-z0-9_-]+)/gu)]
    const match = matches.at(-1)
    if (match !== undefined && match[1] !== undefined) {
      side.url = `http://${bindHost}:${side.port}/?token=${match[1]}`
      side.status = 'running'
      const launched = side.runtimeAtLaunch
      if (launched !== null) {
        versionLastRun[side.id] = {
          runtimeKey: launched.key,
          version: launched.version || null,
          at: Date.now(),
        }
        saveVersionRuntimeState()
      }
      appendLog(side, 'info', `页面就绪：${side.url}`, 'host')
      if (side.tokenTimer !== null) {
        clearInterval(side.tokenTimer)
        side.tokenTimer = null
      }
    }
  }, 250)
  side.tokenTimer.unref?.()
  return { started: true }
}

/** 停一侧（Windows 杀进程树）。 */
async function stopSide(side) {
  const child = side.child
  if (child === null) return { stopped: false, reason: '未运行' }
  side.stopping = true
  side.status = 'stopping'
  appendLog(side, 'info', `停止 DSH ${side.label}…`, 'host')
  const closed = new Promise((resolvePromise) => {
    if (child.exitCode !== null) return resolvePromise()
    child.once('close', () => resolvePromise())
  })
  if (process.platform === 'win32') {
    await new Promise((resolvePromise) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      killer.on('close', () => resolvePromise())
      killer.on('error', () => resolvePromise())
    })
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
  }
  await Promise.race([
    closed,
    new Promise((resolvePromise) => {
      const timer = setTimeout(resolvePromise, 5_000)
      timer.unref?.()
    }),
  ])
  if (side.child === child) {
    // close 事件通常已经把 child 清空；这里兜底，避免 restart 立刻看到旧 child。
    side.child = null
    side.url = null
    side.status = 'idle'
  }
  return { stopped: true }
}

/** 单侧状态。 */
function sideState(side) {
  return {
    id: side.id,
    label: side.label,
    port: side.port,
    home: side.home,
    url: side.url,
    status: side.status,
    setup: side.setup,
    lastError: side.lastError,
    running: side.child !== null && side.child.exitCode === null,
    pluginInstalled: pluginInstalled(side),
    syncConfigured: sync.ready
      && sync.credentials !== undefined
      && sync.credentials.tokens[side.id] !== undefined
      && existsSync(side.home),
    logCount: side.logs.length,
    ingestUrl: `http://${bindHost}:${consolePort}/api/log/${side.id}`,
    ...sideVersionState(side),
  }
}

/** 全局状态。 */
function state() {
  return {
    consolePort,
    pluginBuilt: pluginBuilt(),
    credentialsConfigured: credentials !== undefined && existsSync(credentials),
    sync: {
      mode: sync.mode,
      url: sync.url,
      status: sync.status,
      ready: sync.ready,
      error: sync.error,
      ...sync.health === undefined ? {} : { health: sync.health },
      ...sync.mode === 'local' ? { dataDir: syncDataDir } : {},
    },
    importTrace: {
      available: existsSync(benchTracePath),
      path: benchTracePath,
    },
    sessionScenarios: scenarioList(),
    fakeAi: fakeAi === undefined
      ? { enabled: false }
      : { enabled: true, url: fakeAi.url },
    versions: versionSnapshot(),
    sides: [...sides.values()].map(sideState),
  }
}

/** 打开一条日志 SSE。 */
function logStream(req, res, side) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write('retry: 1000\n\n')
  sse(res, 'snapshot', side.logs)
  side.clients.add(res)
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n')
    } catch {
      // close 处理。
    }
  }, 15_000)
  heartbeat.unref?.()
  const cleanup = () => {
    clearInterval(heartbeat)
    side.clients.delete(res)
    try {
      res.end()
    } catch {
      // 已断开。
    }
  }
  // 只挂 res：Node 的 GET IncomingMessage 可能在请求体读完时就触发 close，
  // 会把刚建立的 SSE 当场关掉。
  res.on('close', cleanup)
}

/** 处理 /api/log/:side。 */
async function ingestLog(req, res, side) {
  let body
  try {
    body = await readBody(req)
  } catch (error) {
    json(res, 413, { ok: false, error: error instanceof Error ? error.message : String(error) })
    return
  }
  const entries = Array.isArray(body?.entries) ? body.entries : [body]
  let accepted = 0
  for (const raw of entries.slice(0, 100)) {
    if (raw === null || typeof raw !== 'object') continue
    const level = raw.level === 'warn' || raw.level === 'error' ? raw.level : 'info'
    const message = typeof raw.message === 'string' ? raw.message : ''
    if (message.trim() === '') continue
    const source = typeof raw.source === 'string' && raw.source.trim() !== ''
      ? raw.source.slice(0, 80)
      : 'plugin'
    appendLog(side, level, message, source)
    accepted += 1
  }
  json(res, 200, { ok: true, accepted })
}

/** 静默关闭所有实例。 */
function shutdown() {
  clientChunkWatcher.close()
  if (sync.child !== null) {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(sync.child.pid), '/T', '/F'], { stdio: 'ignore' })
      } else {
        process.kill(-sync.child.pid, 'SIGTERM')
      }
    } catch {
      // 已退出。
    }
  }
  for (const side of sides.values()) {
    if (side.child !== null) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(side.child.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
          process.kill(-side.child.pid, 'SIGTERM')
        }
      } catch {
        // 已退出。
      }
    }
  }
  for (const job of versionJobs.values()) terminateChildProcess(job.child)
  void fakeAi?.close()
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${bindHost}:${consolePort}`)
  const pathname = url.pathname
  try {
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const page = readFileSync(pageFile)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(page)
      return
    }
    if (req.method === 'GET' && pathname === '/api/state') {
      json(res, 200, state())
      return
    }
    if (req.method === 'GET' && pathname === '/api/versions') {
      json(res, 200, { ok: true, versions: versionSnapshot() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/versions/settings') {
      const body = await readBody(req)
      const settings = updateVersionSettings(body)
      json(res, 200, { ok: true, settings, versions: versionSnapshot() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/versions/install') {
      const body = await readBody(req)
      const record = await installVersion(body?.source, body?.value)
      json(res, 200, { ok: true, record, versions: versionSnapshot() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/versions/remove') {
      const body = await readBody(req)
      const result = await removeVersion(body?.key)
      json(res, 200, { ok: true, ...result, versions: versionSnapshot() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/versions/cancel') {
      const body = await readBody(req)
      const result = cancelVersion(body?.key)
      json(res, 200, { ok: true, ...result, versions: versionSnapshot() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/versions/select') {
      const body = await readBody(req)
      const side = selectRuntime(body?.side, body?.key)
      json(res, 200, { ok: true, side, versions: versionSnapshot() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/pick-directory') {
      const body = await readBody(req)
      const picked = await pickNativeDirectory(body?.initial)
      if (!picked.ok) return json(res, 500, { ok: false, error: picked.error })
      json(res, 200, { ok: true, path: picked.path })
      return
    }
    if (pathname === '/api/fake-ai' || pathname.startsWith('/api/fake-ai/')) {
      if (fakeAi === undefined) return json(res, 200, { ok: false, error: '假模型服务未启用（DEV_CONSOLE_FAKE_AI=off）' })
      if (req.method === 'GET' && pathname === '/api/fake-ai') {
        json(res, 200, { ok: true, value: fakeAi.snapshot() })
        return
      }
      if (req.method === 'POST' && pathname === '/api/fake-ai/rules') {
        const body = await readBody(req)
        try {
          const value = body?.rules === undefined || body.rules === null
            ? fakeAi.resetRules()
            : fakeAi.setRules(body.rules)
          json(res, 200, { ok: true, value })
        } catch (error) {
          json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/api/fake-ai/reset') {
        fakeAi.reset()
        json(res, 200, { ok: true, value: fakeAi.snapshot() })
        return
      }
      json(res, 404, { ok: false, error: 'not found' })
      return
    }
    if (req.method === 'GET' && pathname.startsWith('/api/logs/')) {
      const side = sides.get(pathname.slice('/api/logs/'.length))
      if (side === undefined) return json(res, 404, { ok: false, error: 'unknown side' })
      logStream(req, res, side)
      return
    }
    if (req.method === 'POST' && pathname.startsWith('/api/log/')) {
      const side = sides.get(pathname.slice('/api/log/'.length))
      if (side === undefined) return json(res, 404, { ok: false, error: 'unknown side' })
      await ingestLog(req, res, side)
      return
    }
    if (req.method === 'POST' && pathname.startsWith('/api/clear/')) {
      const side = sides.get(pathname.slice('/api/clear/'.length))
      if (side === undefined) return json(res, 404, { ok: false, error: 'unknown side' })
      clearSideLogs(side)
      json(res, 200, { ok: true })
      return
    }
    if (req.method === 'GET' && pathname === '/api/sync/setup-code') {
      json(res, 200, { ok: true, setup: await setupCodeInfo(), sync: state().sync })
      return
    }
    if (req.method === 'POST' && pathname === '/api/sync/restart') {
      const setup = await restartLocalSync()
      json(res, 200, { ok: true, setup, sync: state().sync })
      return
    }
    if (req.method === 'POST' && pathname === '/api/clean') {      const body = await readBody(req)
      const removed = await cleanData(body)
      json(res, 200, { ok: true, removed, state: state() })
      return
    }
    if (req.method === 'POST' && (pathname === '/api/import-session' || pathname === '/api/import-large')) {
      const body = await readBody(req)
      const result = await importSession(pathname === '/api/import-large'
        ? { ...body, scenarioId: body?.scenarioId ?? 'benchmark-large' }
        : body)
      json(res, 200, { ok: true, ...result, state: state() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/restore') {
      const body = await readBody(req)
      const result = await restorePreconfigured(body?.restart !== false)
      json(res, 200, { ok: true, ...result, state: state() })
      return
    }

    const match = /^\/api\/(start|stop|prepare|restart)\/([ab])$/u.exec(pathname)
    if (req.method === 'POST' && match !== null) {
      const side = sides.get(match[2])
      if (side === undefined) return json(res, 404, { ok: false, error: 'unknown side' })
      const body = match[1] === 'start' || match[1] === 'restart' ? await readBody(req) : {}
      const confirmed = body?.confirmDowngrade !== null && typeof body?.confirmDowngrade === 'object'
        ? body.confirmDowngrade
        : {}
      if (match[1] === 'prepare') {
        await prepareSide(side, url.searchParams.get('force') === '1')
        json(res, 200, { ok: true, side: sideState(side) })
        return
      }
      if (match[1] === 'start') {
        const result = await startSide(side, { confirmDowngrade: confirmed[side.id] })
        json(res, 200, { ok: true, ...result, side: sideState(side) })
        return
      }
      if (match[1] === 'stop') {
        const result = await stopSide(side)
        json(res, 200, { ok: true, ...result, side: sideState(side) })
        return
      }
      if (side.runtimeKey === 'global') await refreshGlobalVersion()
      const downgrade = downgradeInfoForSide(side)
      if (downgrade !== null && confirmed[side.id] !== downgrade.token) {
        throw httpError(409, `实例 ${side.label} 的版本降级需要确认`, {
          code: 'downgrade-required',
          downgrades: [downgrade],
        })
      }
      await stopSide(side)
      const result = await startSide(side, { confirmDowngrade: confirmed[side.id] })
      json(res, 200, { ok: true, ...result, side: sideState(side) })
      return
    }

    if (req.method === 'POST' && (pathname === '/api/start' || pathname === '/api/stop' || pathname === '/api/prepare')) {
      const action = pathname.slice('/api/'.length)
      const body = action === 'start' ? await readBody(req) : {}
      const confirmed = body?.confirmDowngrade !== null && typeof body?.confirmDowngrade === 'object'
        ? body.confirmDowngrade
        : {}
      if (action === 'start') {
        await refreshGlobalVersion()
        const needed = []
        for (const side of sides.values()) {
          const downgrade = downgradeInfoForSide(side)
          if (downgrade !== null && confirmed[side.id] !== downgrade.token) needed.push(downgrade)
        }
        if (needed.length > 0) {
          throw httpError(409, '存在降级启动，需要确认', { code: 'downgrade-required', downgrades: needed })
        }
      }
      for (const side of sides.values()) {
        if (action === 'stop') {
          await stopSide(side)
          continue
        }
        if (action === 'prepare') {
          await prepareSide(side, url.searchParams.get('force') === '1')
          continue
        }
        await startSide(side, { confirmDowngrade: confirmed[side.id] })
      }
      json(res, 200, { ok: true, sides: [...sides.values()].map(sideState) })
      return
    }

    json(res, 404, { ok: false, error: 'not found' })
  } catch (error) {
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500
    if (statusCode >= 500) {
      const fallback = sides.get('a')
      if (fallback !== undefined) {
        appendLog(fallback, 'error', error instanceof Error ? error.message : String(error), 'console')
      }
    }
    const body = { ok: false, error: error instanceof Error ? error.message : String(error) }
    if (typeof error?.code === 'string') body.code = error.code
    if (Array.isArray(error?.downgrades)) body.downgrades = error.downgrades
    json(res, statusCode, body)
  }
})

void refreshGlobalVersion()

server.listen(consolePort, bindHost, () => {
  console.log(`DSH 双实例控制台：http://${bindHost}:${consolePort}/`)
  console.log(`A：http://${bindHost}:${sidePorts.a}/  B：http://${bindHost}:${sidePorts.b}/`)
  console.log(`同步服务端：${sync.mode === 'off' ? '关闭' : syncUrl}（${sync.mode}）`)
  console.log(`假模型：${fakeAi === undefined ? '关闭（A/B 使用真实模型）' : `${fakeAi.url}（Anthropic Messages）`}`)
  console.log(`实例目录：${tempRoot}`)
  if (credentials === undefined) {
    console.log('登录态：未指定 DEV_CONSOLE_CREDENTIALS（两套实例都不会复制凭据）')
  } else {
    console.log(`登录态：${credentials}`)
  }
})

server.on('error', (error) => {
  console.error(`控制台启动失败：${error.message}`)
  process.exitCode = 1
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    shutdown()
    server.close(() => process.exit(0))
  })
}
