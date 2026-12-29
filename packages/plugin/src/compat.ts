/**
 * DSH 运行时兼容判定与最小兼容性接口。
 *
 * `engines.dsh` 是 DSH 的安装/加载边界；`dshRuntimeSupport` 是插件实际支持
 * 的运行时范围。这里只依赖 Node 内置模块，供极简入口在加载完整实现前使用。
 *
 * @module dsh-session-cloudsync/compat
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** 插件实际支持的 DSH 版本范围（最小包含、上界不包含）。 */
export interface DshRuntimeSupport {
  readonly min: string
  readonly maxExclusive: string
}

/** 兼容性判定原因。 */
export type DshCompatibilityReason = 'ok' | 'below-minimum' | 'above-maximum' | 'unknown'

/** 提供给极简客户端闸门的兼容性状态。 */
export interface DshCompatibility {
  readonly schemaVersion: 1
  readonly compatible: boolean
  readonly reason: DshCompatibilityReason
  readonly pluginVersion: string
  readonly dshVersion: string | null
  readonly supportedRange: string | null
}

/** 极简入口注册到 `ctx.connection.fetch` 的只读路由。 */
export interface DshCompatibilityRoute {
  readonly path: '/api/session-cloudsync/compatibility'
  readonly methods: readonly ['GET']
  readonly requestBody: 'buffered'
  readonly fetch: (request: Request) => Promise<Response>
}

interface ParsedVersion {
  readonly core: readonly [number, number, number]
  readonly prerelease: readonly (number | string)[]
}

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u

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

/**
 * 解析版本号。只接受 DSH 使用的 SemVer 形式，无法解析时返回 undefined。
 * @param value - 版本字符串。
 * @returns 可比较的版本结构或 undefined。
 */
function parseVersion(value: string): ParsedVersion | undefined {
  const match = SEMVER_RE.exec(value.trim())
  if (match === null) return undefined
  const prerelease = match[4] === undefined
    ? []
    : match[4].split('.').map((part): number | string => {
        if (!/^\d+$/u.test(part)) return part
        if (part.length > 1 && part.startsWith('0')) return part
        return Number(part)
      })
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease,
  }
}

/**
 * 比较两个 DSH 版本；无法解析时返回 null。
 * @param left - 左侧版本。
 * @param right - 右侧版本。
 * @returns 小于 0、0 或大于 0；无法比较时为 null。
 */
export function compareDshVersions(left: string, right: string): number | null {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === undefined || b === undefined) return null
  for (let index = 0; index < 3; index += 1) {
    const x = a.core[index]
    const y = b.core[index]
    if (x === undefined || y === undefined) return null
    if (x !== y) return x < y ? -1 : 1
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.prerelease[index]
    const y = b.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * 从 package.json 的私有字段解析运行时支持范围。
 * @param value - `dshRuntimeSupport` 字段原值。
 * @returns 合法范围或 undefined。
 */
export function parseDshRuntimeSupport(value: unknown): DshRuntimeSupport | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const raw = value as { readonly min?: unknown; readonly maxExclusive?: unknown }
  if (typeof raw.min !== 'string' || raw.min.trim() === '') return undefined
  if (typeof raw.maxExclusive !== 'string' || raw.maxExclusive.trim() === '') return undefined
  if (parseVersion(raw.min) === undefined || parseVersion(raw.maxExclusive) === undefined) return undefined
  return { min: raw.min.trim(), maxExclusive: raw.maxExclusive.trim() }
}

/**
 * 把支持范围转成展示用区间。
 * @param support - 运行时支持范围。
 * @returns 区间文本。
 */
export function formatDshRuntimeSupport(support: DshRuntimeSupport): string {
  return `>=${support.min} <${support.maxExclusive}`
}

/**
 * 判定一个 DSH 版本是否落在运行时支持范围内。
 * @param dshVersion - 探测到的 DSH 版本或 unknown。
 * @param support - 运行时支持范围。
 * @param pluginVersion - 当前插件版本。
 * @returns 兼容性状态。
 */
export function evaluateDshCompatibility(
  dshVersion: string,
  support: DshRuntimeSupport | undefined,
  pluginVersion: string,
): DshCompatibility {
  const range = support === undefined ? null : formatDshRuntimeSupport(support)
  const normalized = dshVersion.trim()
  const shownVersion = normalized === '' || normalized === 'unknown' ? null : normalized
  const unknown = (): DshCompatibility => ({
    schemaVersion: 1,
    compatible: false,
    reason: 'unknown',
    pluginVersion,
    dshVersion: shownVersion,
    supportedRange: range,
  })
  if (support === undefined || shownVersion === null) return unknown()
  const below = compareDshVersions(shownVersion, support.min)
  const above = compareDshVersions(shownVersion, support.maxExclusive)
  if (below === null || above === null) return unknown()
  if (below < 0) {
    return {
      schemaVersion: 1,
      compatible: false,
      reason: 'below-minimum',
      pluginVersion,
      dshVersion: shownVersion,
      supportedRange: range,
    }
  }
  if (above >= 0) {
    return {
      schemaVersion: 1,
      compatible: false,
      reason: 'above-maximum',
      pluginVersion,
      dshVersion: shownVersion,
      supportedRange: range,
    }
  }
  return {
    schemaVersion: 1,
    compatible: true,
    reason: 'ok',
    pluginVersion,
    dshVersion: shownVersion,
    supportedRange: range,
  }
}

/**
 * 读取插件自身 package.json 中的版本与运行时支持范围并判定当前环境。
 * @param argv - 进程参数。
 * @param env - 环境变量。
 * @returns 兼容性状态。
 */
export function readPluginCompatibility(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): DshCompatibility {
  const dshVersion = detectDshVersion(argv, env)
  let pluginVersion = 'unknown'
  let support: DshRuntimeSupport | undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    if (parsed !== null && typeof parsed === 'object') {
      const manifest = parsed as { readonly version?: unknown; readonly dshRuntimeSupport?: unknown }
      if (typeof manifest.version === 'string' && manifest.version.trim() !== '') pluginVersion = manifest.version.trim()
      support = parseDshRuntimeSupport(manifest.dshRuntimeSupport)
    }
  } catch {
    // 读取失败按 unknown 处理，不能静默放行。
  }
  return evaluateDshCompatibility(dshVersion, support, pluginVersion)
}

/**
 * 创建只读兼容性路由。
 * @param info - 当前进程的兼容性状态。
 * @returns 宿主可注册的路由。
 */
export function createCompatibilityRoute(info: DshCompatibility): DshCompatibilityRoute {
  return {
    path: '/api/session-cloudsync/compatibility',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => new Response(JSON.stringify({ ok: true, value: info }), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    }),
  }
}
