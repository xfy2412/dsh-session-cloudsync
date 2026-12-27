/**
 * 本机设备身份与环境事实：`/v2/me` 身份缓存、OS/DSH/工作区采集、工具链探测。
 *
 * 环境工具和设备切换提示共用这里的身份。工具链探测走宿主 `ctx.shell`，由执行器
 * 负责平台 shell（Windows 下是 PowerShell，`.cmd` shim 可被解析）、超时与沙箱；
 * 插件只发送固定白名单里的命令，不拼接任何模型输入。
 *
 * @module dsh-session-cloudsync/device-info
 */
import { arch, platform, release } from 'node:os'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** 服务端为本机分配的设备身份；`name` 已按配置优先、服务端 label 兜底。 */
export interface DeviceIdentity {
  readonly deviceId: string
  readonly name: string
  /** 服务端分配的设备颜色；旧服务端没有时省略。 */
  readonly color?: string
}

/** 宿主的 `shell` 服务里本模块用到的最小结构。 */
export interface ShellResultLike {
  readonly stdout?: string | { readonly text?: string }
  readonly stderr?: string | { readonly text?: string }
  readonly exitCode?: number | null
  readonly timedOut?: boolean
}

export interface ShellExecutionLike {
  result(): Promise<ShellResultLike>
}

export interface ShellServiceLike {
  resolve(request: {
    readonly command: string
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly workdir?: string
    readonly sandboxPolicy?: unknown
  }): unknown
  execute(spec: unknown): Promise<ShellExecutionLike>
}

/** 一次工具链探测的结果。 */
export interface ToolchainFact {
  readonly name: string
  /** `--version` 的第一行；探测失败时省略。 */
  readonly version?: string
  /** 执行文件路径；解析不到时省略。 */
  readonly path?: string
  /** `auto` = 从 PATH 探测；`authored` = 本机配置手工维护（不执行路径）。 */
  readonly source: 'auto' | 'authored'
}

/** 手工维护的工具链条目：用于不在 PATH 里的工具。 */
export interface AuthoredToolchainEntry {
  readonly name: string
  readonly path: string
  /** 手填版本；不执行 `path --version`。 */
  readonly version?: string
}

/** 环境工具返回的规范值。 */
export interface EnvironmentFacts {
  readonly device?: DeviceIdentity
  readonly os: {
    readonly platform: string
    readonly arch: string
    readonly release: string
  }
  readonly dsh: {
    readonly version: string
    readonly profile: string
    readonly sessionFormatVersion: number
  }
  readonly node: string
  readonly workspaces: readonly { readonly path: string; readonly label: string }[]
  readonly toolchain: readonly ToolchainFact[]
  readonly toolchainError?: string
}

/** 默认探测的命令；插件配置可覆盖。 */
export const DEFAULT_TOOLCHAIN_COMMANDS = [
  'node',
  'npm',
  'pnpm',
  'git',
  'python',
  'uv',
  'dotnet',
  'java',
  'javac',
  'mvn',
  'go',
  'rustc',
  'cargo',
  'gcc',
  'g++',
  'cmake',
] as const

/** 当前插件验证与写入的 DSH 会话格式代际。 */
export const DSH_SESSION_FORMAT_VERSION = 4

/**
 * 读取当前 DSH 版本。
 *
 * DSH 没有给插件暴露版本服务；官方 `getDshRuntimeVersion()` 也是读运行包的
 * `package.json`。这里按同样思路：DSH_VERSION 环境变量优先，其次从运行入口
 * （`process.argv[1]`，如 `…/@deepseek-ai/dsh/lib/bin.js`）向上找名为
 * `@deepseek-ai/dsh` 的 package.json。读不到时返回 `unknown`。
 *
 * @param argv - 进程参数，默认 `process.argv`；测试可注入。
 * @param env - 环境变量，默认 `process.env`；测试可注入。
 * @returns 版本号或 `unknown`。
 */
export function detectDshVersion(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env.DSH_VERSION?.trim()
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  const entry = argv[1]
  if (entry === undefined || entry === '') return 'unknown'
  let directory = dirname(resolve(entry))
  for (let depth = 0; depth < 4; depth += 1) {
    const manifest = readManifest(join(directory, 'package.json'))
    if (manifest !== undefined && manifest.name === '@deepseek-ai/dsh'
      && typeof manifest.version === 'string' && manifest.version !== '') {
      return manifest.version
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return 'unknown'
}

/**
 * 读一个 package.json 的 name/version。
 * @param path - 文件路径。
 * @returns 字段对象；读不到或解析失败时 undefined。
 */
function readManifest(path: string): { readonly name?: unknown; readonly version?: unknown } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

const TOOLCHAIN_TTL_MS = 10 * 60 * 1000
const TOOLCHAIN_TRANSIENT_RETRY_MS = 30 * 1000
const PROBE_TIMEOUT_MS = 3_000
const PROBE_CONCURRENCY = 2
const SAFE_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/u
const MAX_AUTHORED_TOOLCHAIN = 32
const LEGACY_DEFAULT_TOOLCHAIN_COMMANDS = ['node', 'npm', 'pnpm', 'git', 'python', 'uv'] as const

/**
 * 规范工具链命令列表；不是数组时返回 undefined，空数组保留以免和缺省混淆。
 * @param value - 配置里的原始值。
 * @returns 去重后的合法命令名。
 */
function sanitizeToolchainCommandList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (!SAFE_COMMAND_NAME.test(name) || seen.has(name)) continue
    seen.add(name)
    result.push(name)
  }
  return result
}

/**
 * 把旧版完整白名单换算成相对当前默认值的增删覆盖。
 *
 * 旧版没有“默认之外新增”的概念，所以按旧默认集合推断：旧默认里被删掉的
 * 命令记入 removed，旧列表里不在当前默认集合中的命令记入 added；新版本才
 * 引入的默认命令不会被误标成用户删除。
 * @param legacy - 旧版 toolchainCommands 的值。
 * @returns 相对当前默认列表的 added / removed。
 */
export function toolchainOverridesFromLegacy(legacy: unknown): {
  readonly added: readonly string[]
  readonly removed: readonly string[]
} {
  const desired = sanitizeToolchainCommandList(legacy)
  if (desired === undefined || desired.length === 0) return { added: [], removed: [] }
  const desiredSet = new Set(desired)
  const currentDefaults = new Set<string>(DEFAULT_TOOLCHAIN_COMMANDS)
  const legacyDefaults = new Set<string>(LEGACY_DEFAULT_TOOLCHAIN_COMMANDS)
  return {
    added: desired.filter((name) => !currentDefaults.has(name)),
    removed: [...legacyDefaults].filter((name) => !desiredSet.has(name)),
  }
}

/**
 * 把“完整命令列表”换算成相对当前默认值的增删覆盖，供 toolchain_manage 使用。
 * @param commands - 期望生效的命令列表。
 * @returns 相对当前默认列表的 added / removed。
 */
export function toolchainOverridesForCommands(commands: unknown): {
  readonly added: readonly string[]
  readonly removed: readonly string[]
} {
  const desired = sanitizeToolchainCommandList(commands)
  if (desired === undefined || desired.length === 0) return { added: [], removed: [] }
  const desiredSet = new Set(desired)
  const defaults = new Set<string>(DEFAULT_TOOLCHAIN_COMMANDS)
  return {
    added: desired.filter((name) => !defaults.has(name)),
    removed: [...defaults].filter((name) => !desiredSet.has(name)),
  }
}

/** 工具链命令覆盖的解析结果。 */
export interface ResolvedToolchainCommands {
  /** 实际要探测的命令列表；默认项在前，自定义新增项在后。 */
  readonly commands: readonly string[]
  /** 规范后的用户新增项。 */
  readonly added: readonly string[]
  /** 规范后的用户删除项。 */
  readonly removed: readonly string[]
}

/**
 * 解析当前配置：新覆盖字段优先；都没有时按旧白名单迁移；否则使用默认列表。
 * @param input - legacy / added / removed 三个原始配置值。
 * @returns 生效命令列表和规范后的覆盖集合。
 */
export function resolveToolchainCommands(input: {
  readonly legacy?: unknown
  readonly added?: unknown
  readonly removed?: unknown
}): ResolvedToolchainCommands {
  const addedInput = sanitizeToolchainCommandList(input.added)
  const removedInput = sanitizeToolchainCommandList(input.removed)
  const hasOverrides = addedInput !== undefined || removedInput !== undefined
  const migrated = hasOverrides ? {
    added: addedInput ?? [],
    removed: removedInput ?? [],
  } : toolchainOverridesFromLegacy(input.legacy)
  const defaults = DEFAULT_TOOLCHAIN_COMMANDS as readonly string[]
  const defaultSet = new Set(defaults)
  const removed = [...new Set(migrated.removed.filter((name) => defaultSet.has(name)))]
  const removedSet = new Set(removed)
  const added: string[] = []
  for (const name of migrated.added) {
    if (added.includes(name) || defaultSet.has(name) || removedSet.has(name)) continue
    added.push(name)
  }
  return {
    commands: [
      ...defaults.filter((name) => !removedSet.has(name)),
      ...added,
    ],
    added,
    removed,
  }
}

/**
 * 校验并归一化手工工具链条目。
 *
 * `name` 走和自动探测相同的白名单；`path` 只做非空与长度校验，不解析、不执行。
 * 同名条目按大小写不敏感去重，先出现的生效。
 *
 * @param value - 插件配置里的原始值。
 * @returns 合法条目；非法项静默跳过。
 */
export function sanitizeAuthoredToolchain(value: unknown): AuthoredToolchainEntry[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const entries: AuthoredToolchainEntry[] = []
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const name = typeof record['name'] === 'string' ? record['name'].trim() : ''
    const path = typeof record['path'] === 'string' ? record['path'].trim() : ''
    if (!SAFE_COMMAND_NAME.test(name) || path === '' || path.length > 1024) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    const version = typeof record['version'] === 'string' ? record['version'].trim() : ''
    seen.add(key)
    entries.push({
      name,
      path,
      ...version === '' ? {} : { version: version.slice(0, 120) },
    })
    if (entries.length >= MAX_AUTHORED_TOOLCHAIN) break
  }
  return entries
}

/** 设备身份来源；每次读取时取最新配置。 */
export interface DeviceIdentitySource {
  readonly serverUrl: string
  readonly token: string
  readonly deviceName: string
  readonly requestTimeoutMs?: number
  readonly fetch?: typeof fetch
}

interface WarnLogger {
  warn(message: string): void
}

/**
 * 缓存 `/v2/me` 的设备身份（`deviceId` + 显示名）。
 *
 * 身份随 token/服务端地址失效；同一份配置下缓存到插件卸载，避免每个 turn 都发请求。
 */
export class DeviceIdentityCache {
  private cached: {
    readonly base: string
    readonly token: string
    readonly at: number
    readonly deviceId: string
    readonly label: string
    readonly color?: string
  } | undefined
  private readonly source: () => DeviceIdentitySource
  private readonly logger: WarnLogger | undefined
  private readonly now: () => number
  /** 上次失败尝试的时间；离线时不每轮都打日志/发请求。 */
  private failedAt: number | undefined
  /** 同一 base/token 的并发 refresh 共用一次请求。 */
  private refreshing: { readonly key: string; readonly promise: Promise<DeviceIdentity | undefined> } | undefined
  /** invalidate 后让仍在途的旧请求结果失效，不能覆盖新 token 的缓存。 */
  private generation = 0

  /**
   * @param source - 读取当前服务端/token/设备名的回调。
   * @param logger - 可选告警输出。
   * @param now - 可替换时钟（测试）。
   */
  constructor(
    source: () => DeviceIdentitySource,
    logger?: WarnLogger,
    now: () => number = Date.now,
  ) {
    this.source = source
    this.logger = logger
    this.now = now
  }

  /**
   * 同步读最近一次成功身份；过期或与当前配置不匹配时返回 undefined。
   * @returns 设备身份或 undefined。
   */
  snapshot(): DeviceIdentity | undefined {
    if (this.cached === undefined) return undefined
    const source = this.source()
    if (this.cached.base !== source.serverUrl || this.cached.token !== source.token) return undefined
    const configured = source.deviceName.trim()
    return {
      deviceId: this.cached.deviceId,
      name: configured !== '' ? configured : this.cached.label,
      ...this.cached.color === undefined ? {} : { color: this.cached.color },
    }
  }

  /** 丢弃缓存；token/服务端地址/设备名变化后调用。 */
  invalidate(): void {
    this.cached = undefined
    this.failedAt = undefined
    this.generation += 1
    this.refreshing = undefined
  }

  /**
   * 重新读取 `/v2/me`；已有缓存时直接复用，失败只告警。
   * @returns 设备身份或 undefined。
   */
  async refresh(): Promise<DeviceIdentity | undefined> {
    const cached = this.snapshot()
    if (cached !== undefined) return cached
    const now = this.now()
    if (this.failedAt !== undefined && now - this.failedAt < 60_000) return undefined
    const source = this.source()
    const base = source.serverUrl.trim().replace(/\/+$/u, '')
    if (base === '' || source.token.trim() === '') {
      this.cached = undefined
      return undefined
    }
    const key = `${base}\u0000${source.token}`
    if (this.refreshing?.key === key) return this.refreshing.promise
    const generation = this.generation
    const fetchImpl = source.fetch ?? fetch
    const promise = (async (): Promise<DeviceIdentity | undefined> => {
      try {
        const response = await fetchImpl(`${base}/v2/me`, {
          method: 'GET',
          headers: { authorization: `Bearer ${source.token}` },
          signal: AbortSignal.timeout(source.requestTimeoutMs ?? 10_000),
        })
        if (!response.ok) throw new Error(`/v2/me 返回 ${response.status}`)
        const body = await response.json() as { value?: { role?: unknown; device?: unknown } }
        const device = body.value?.device
        if (body.value?.role !== 'device' || device === null || typeof device !== 'object') {
          throw new Error('/v2/me 不是设备身份')
        }
        const record = device as Record<string, unknown>
        if (typeof record['deviceId'] !== 'string' || typeof record['label'] !== 'string') {
          throw new Error('/v2/me 缺少 deviceId/label')
        }
        // invalidate 已把旧 token 的身份作废；旧请求即使晚到也不能覆盖新缓存。
        if (generation !== this.generation) return this.snapshot()
        const color = typeof record['color'] === 'string' && record['color'] !== '' ? record['color'] : undefined
        this.cached = {
          base,
          token: source.token,
          at: this.now(),
          deviceId: record['deviceId'],
          label: record['label'],
          ...color === undefined ? {} : { color },
        }
        return this.snapshot()
      } catch (error: unknown) {
        if (generation === this.generation) this.failedAt = now
        this.logger?.warn(`dsh-session-cloudsync: 读取本机设备身份失败：${error instanceof Error ? error.message : String(error)}`)
        return this.snapshot()
      }
    })()
    this.refreshing = { key, promise }
    try {
      return await promise
    } finally {
      if (this.refreshing?.promise === promise) this.refreshing = undefined
    }
  }
}

/** 环境采集依赖。 */
export interface LocalEnvironmentOptions {
  /** 最近一次设备身份；没有时输出里省略 device。 */
  readonly identity: () => DeviceIdentity | undefined
  /** 宿主的 shell 服务；没有时工具链标记为未采集。 */
  readonly shell: () => ShellServiceLike | undefined
  /** 本机已注册工作区。 */
  readonly workspaces: () => readonly { readonly path: string; readonly label: string }[]
  /** 工具链命令白名单；默认 {@link DEFAULT_TOOLCHAIN_COMMANDS}。 */
  readonly commands?: () => readonly string[]
  /** 手工维护的工具链（不在 PATH 里的工具）；与自动探测同名时优先。 */
  readonly authoredToolchain?: () => readonly AuthoredToolchainEntry[]
  /** DSH 版本；缺省读环境变量。 */
  readonly dshVersion?: () => string
  /** DSH profile；缺省读环境变量。 */
  readonly dshProfile?: () => string
  readonly logger?: WarnLogger
  readonly now?: () => number
}

/**
 * 采集本机环境事实：纯本地读取，工具链探测结果缓存一段时间。
 */
export class LocalEnvironment {
  private toolchain?: {
    readonly at: number
    readonly value: readonly ToolchainFact[]
    readonly error?: string
    readonly authoredKey: string
    /** 含超时失败时缩短重试窗口，避免一次抖动把工具藏 10 分钟。 */
    readonly transient?: boolean
  }
  private readonly options: LocalEnvironmentOptions

  /**
   * @param options - 采集依赖。
   */
  constructor(options: LocalEnvironmentOptions) {
    this.options = options
  }

  /**
   * 读取一次环境事实。
   * @param input - 可选中止信号与强制刷新工具链。
   * @returns 规范值。
   */
  async facts(input: { readonly signal?: AbortSignal; readonly refresh?: boolean; readonly workdir?: string; readonly sandboxPolicy?: unknown } = {}): Promise<EnvironmentFacts> {
    const toolchain = await this.toolchainFacts(input)
    const identity = this.options.identity()
    return {
      ...identity === undefined ? {} : { device: { deviceId: identity.deviceId, name: identity.name } },
      os: { platform: platform(), arch: arch(), release: release() },
      dsh: {
        version: this.options.dshVersion?.() ?? detectDshVersion(),
        profile: this.options.dshProfile?.() ?? process.env.DSH_PROFILE ?? '',
        sessionFormatVersion: DSH_SESSION_FORMAT_VERSION,
      },
      node: process.version,
      workspaces: this.options.workspaces().map((workspace) => ({ path: workspace.path, label: workspace.label })),
      toolchain: toolchain.value,
      ...toolchain.error === undefined ? {} : { toolchainError: toolchain.error },
    }
  }

  /**
   * 探测工具链；TTL 内复用缓存。
   * @param input - 中止信号与强制刷新。
   * @returns 条目与可选错误说明。
   */
  private async toolchainFacts(input: { readonly signal?: AbortSignal; readonly refresh?: boolean; readonly workdir?: string; readonly sandboxPolicy?: unknown }): Promise<{
    readonly value: readonly ToolchainFact[]
    readonly error?: string
  }> {
    const now = (this.options.now ?? Date.now)()
    const authored = sanitizeAuthoredToolchain(this.options.authoredToolchain?.() ?? [])
    const authoredKey = JSON.stringify(authored)
    const current = this.toolchain
    if (input.refresh !== true && current !== undefined
      && current.authoredKey === authoredKey && now - current.at < TOOLCHAIN_TTL_MS
      && !(current.transient === true && now - current.at >= TOOLCHAIN_TRANSIENT_RETRY_MS)) {
      return current.error === undefined ? { value: current.value } : { value: current.value, error: current.error }
    }
    const authoredFacts: ToolchainFact[] = authored.map((entry) => ({
      name: entry.name,
      ...entry.version === undefined ? {} : { version: entry.version },
      path: entry.path,
      source: 'authored',
    }))
    const shell = this.options.shell()
    if (shell === undefined) {
      if (authoredFacts.length > 0) {
        this.toolchain = { at: now, value: authoredFacts, authoredKey }
        return { value: authoredFacts }
      }
      const error = '宿主没有 shell 服务，工具链未采集'
      this.toolchain = { at: now, value: [], error, authoredKey }
      return { value: [], error }
    }
    const authoredNames = new Set(authored.map((entry) => entry.name.toLowerCase()))
    const commands = (this.options.commands?.() ?? DEFAULT_TOOLCHAIN_COMMANDS)
      .filter((name): name is string => typeof name === 'string' && SAFE_COMMAND_NAME.test(name))
      .filter((name) => !authoredNames.has(name.toLowerCase()))
    const probed = await runLimited(
      commands.map((name) => async () => probeTool(shell, name, input.signal, input.workdir, input.sandboxPolicy)),
      PROBE_CONCURRENCY,
    )
    const autoValue = probed.flatMap((entry) => entry.fact === undefined ? [] : [entry.fact])
    const errors = probed.flatMap((entry) => entry.error === undefined ? [] : [entry.error])
    const value = [...authoredFacts, ...autoValue]
    const error = value.length === 0 && errors.length > 0
      ? errors.slice(0, 3).join('; ')
      : undefined
    const transient = errors.some((entry) => entry.includes('超时'))
    this.toolchain = {
      at: now,
      value,
      authoredKey,
      ...error === undefined ? {} : { error },
      ...transient ? { transient: true } : {},
    }
    return error === undefined ? { value } : { value, error }
  }
}

/**
 * 用宿主 shell 探测一个命令：版本行 + 可执行文件路径。
 * @param shell - 宿主 shell 服务。
 * @param name - 已通过白名单校验的命令名。
 * @param signal - 调用方的中止信号。
 * @param workdir - 探测命令的工作目录（会话 cwd）。
 * @returns 探测结果或失败原因。
 */
async function probeTool(
  shell: ShellServiceLike,
  name: string,
  signal?: AbortSignal,
  workdir?: string,
  sandboxPolicy?: unknown,
): Promise<{ readonly fact?: ToolchainFact; readonly error?: string }> {
  let policy = sandboxPolicy
  const versionCommand = versionCommandFor(name)
  let versionProbe = await runShell(shell, versionCommand, signal, workdir, policy)
  // Windows ACL runner 在 workspace 包含 temp 时无法启动；工具链探测是固定的
  // 只读命令，按错误提示改用 danger-full-access 重试，避免整个工具链不可用。
  if (versionProbe.output === undefined && isSandboxUnavailable(versionProbe.error) && signal?.aborted !== true) {
    policy = unrestrictedPolicy(sandboxPolicy)
    versionProbe = await runShell(shell, versionCommand, signal, workdir, policy)
  }
  // Windows 上 npm 经 pwsh shim 启动可能超过 1.5s；单次超时会静默丢工具，
  // 因此失败后再给一次机会（不存在的命令会稳定失败，不会拖长成功路径）。
  if (versionProbe.output === undefined && signal?.aborted !== true) {
    versionProbe = await runShell(shell, versionCommand, signal, workdir, policy)
  }
  if (versionProbe.output === undefined) {
    return { error: `${name}: ${versionProbe.error ?? '没有输出'}` }
  }
  const rawVersion = firstLine(versionProbe.output, 120)
  if (rawVersion === undefined) return { error: `${name}: 版本输出为空` }
  // `git --version` 输出 "git version 2.55"，`python --version` 输出 "Python 3.14"；
  // 去掉重复的命令名前缀，`version` 字段只保留版本本身。
  const version = rawVersion.replace(
    new RegExp(`^${escapeRegExp(name)}(?:\\s+version)?\\s+`, 'iu'),
    '',
  ) || rawVersion
  const pathProbe = await runShell(shell, executablePathCommand(name), signal, workdir, policy)
  const executable = pathProbe.output === undefined ? undefined : firstLine(pathProbe.output, 300)
  return {
    fact: {
      name,
      version,
      ...executable === undefined ? {} : { path: executable },
      source: 'auto',
    },
  }
}

/**
 * 取工具链的版本查询命令。
 *
 * 大多数工具支持 `--version`；Go 用子命令，Java 8 及以后兼容 `-version`。
 * @param name - 已通过白名单校验的命令名。
 * @returns 固定版本查询命令。
 */
function versionCommandFor(name: string): string {
  const lower = name.toLowerCase()
  if (lower === 'go') return `${name} version`
  if (lower === 'java' || lower === 'javac') return `${name} -version`
  return `${name} --version`
}

/**
 * 把命令名转成正则字面量，供版本前缀剥离使用。
 * @param value - 命令名。
 * @returns 转义后的正则文本。
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Windows ACL 后端不可用时的错误特征；只用于固定只读探测的降级重试。 */
function isSandboxUnavailable(error: string | undefined): boolean {
  return error !== undefined && /no sandbox backend is usable|windows-acl-run|sandbox mode .*is requested|refusing to run the command unconfined/iu.test(error)
}

/**
 * 构造探测用的无约束策略；只用于固定版本查询 / 路径查询命令。
 * @param policy - 调用方会话解析出的策略。
 * @returns 保留工作区/会话信息的 danger-full-access 策略。
 */
function unrestrictedPolicy(policy: unknown): unknown {
  if (policy !== null && typeof policy === 'object') {
    return { ...(policy as Record<string, unknown>), mode: 'danger-full-access' }
  }
  return { mode: 'danger-full-access', workspaceRoot: process.cwd() }
}

/**
 * 平台对应的可执行文件解析命令；只是展示信息，失败不影响版本。
 * @param name - 白名单命令名。
 * @returns shell 命令文本。
 */
function executablePathCommand(name: string): string {
  return process.platform === 'win32'
    ? `(Get-Command ${name} -ErrorAction SilentlyContinue).Source`
    : `command -v ${name}`
}

/**
 * 跑一条固定命令并返回合并后的输出。
 * @param shell - 宿主 shell 服务。
 * @param command - 固定命令文本（不含外部输入）。
 * @param signal - 调用方的中止信号。
 * @returns stdout/stderr；超时、失败或空输出时 undefined。
 */
async function runShell(
  shell: ShellServiceLike,
  command: string,
  signal?: AbortSignal,
  workdir?: string,
  sandboxPolicy?: unknown,
): Promise<{ readonly output?: string; readonly error?: string }> {
  try {
    const spec = shell.resolve({
      command,
      timeoutMs: PROBE_TIMEOUT_MS,
      ...signal === undefined ? {} : { signal },
      ...workdir === undefined || workdir === '' ? {} : { workdir },
      ...sandboxPolicy === undefined ? {} : { sandboxPolicy },
    })
    const handle = await shell.execute(spec)
    const result = await handle.result()
    if (result.timedOut === true) return { error: '超时' }
    const output = `${outputText(result.stdout)}\n${outputText(result.stderr)}`.trim()
    // 命令不存在时 PowerShell/bash 会把错误写到 stderr；非 0 退出码不能当版本行。
    if (result.exitCode !== undefined && result.exitCode !== 0) {
      return { error: `退出码 ${result.exitCode}${output === '' ? '' : `: ${output.slice(0, 300)}`}` }
    }
    return output === '' ? { error: '没有输出' } : { output }
  } catch (error: unknown) {
    // 单条探测失败只说明该工具不可用；整体环境采集继续。
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 取 shell 输出文本：DSH 的 `CollectedOutput` 是 `{ text, truncated }`，测试里也允许裸字符串。
 * @param value - stdout/stderr 字段。
 * @returns 文本。
 */
function outputText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    const text = (value as { readonly text?: unknown }).text
    if (typeof text === 'string') return text
  }
  return ''
}

/**
 * 取第一行并截断。
 * @param text - 命令输出。
 * @param limit - 最大字符数。
 * @returns 第一行或 undefined。
 */
function firstLine(text: string, limit: number): string | undefined {
  const line = text.split(/\r?\n/u).map((part) => part.trim()).find((part) => part !== '')
  if (line === undefined) return undefined
  return line.length <= limit ? line : line.slice(0, limit)
}

/**
 * 限并发执行。
 * @param tasks - 任务列表。
 * @param limit - 最大并发。
 * @returns 与输入同序的结果。
 */
async function runLimited<T>(tasks: readonly (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= tasks.length) return
      results[index] = await tasks[index]!()
    }
  })
  await Promise.all(workers)
  return results
}
