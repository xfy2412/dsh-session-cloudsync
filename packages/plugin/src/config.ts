/**
 * 插件配置类型与 DSH 配置 schema。
 *
 * 单独成模块，让极简入口始终能导出 `Config`，而不必在兼容性检查前加载
 * 完整 Host 实现。
 */
import z from '@deepseek-ai/schemastery'

/** 插件配置。 */
export interface Config {
  /** 总开关。默认 true。 */
  enabled?: boolean
  /** 自部署服务端地址；空表示未配置。 */
  serverUrl?: string
  /** 设备 token；仅作 bootstrap fallback，推荐用 DSH credentials。 */
  token?: string
  /** 同步口令；仅作 bootstrap fallback，推荐用 DSH credentials。 */
  passphrase?: string
  /** 可选：base64 的 16 字节 KDF 盐；缺省由服务端地址派生。 */
  salt?: string
  /** 本设备短标签；空表示未使用。 */
  deviceName?: string
  /** 显式选中的根会话 id；空数组表示不选任何会话。 */
  syncSessionIds?: string[]
  /** 是否自动按间隔推送，默认 true；关闭后只做一次启动推送。 */
  autoSync?: boolean
  /** 自动推送间隔（毫秒），默认 60000，最小 1000。 */
  intervalMs?: number
  /** 是否同步子代理会话，默认 true。 */
  includeSubagents?: boolean
  /** 单批最多事件数，默认 50。 */
  batchEvents?: number
  /** 单批最多规范 JSON 字节数，默认 256 KiB。 */
  batchBytes?: number
  /** 单次 HTTP 读取超时（毫秒），默认 10000。 */
  requestTimeoutMs?: number
  /** 是否注册本机环境事实工具（默认开）；关闭后设备切换提示也关闭。 */
  envTool?: boolean
  /** 旧版完整工具链白名单；仅用于读取旧配置迁移，新配置写 toolchainAddedCommands/toolchainRemovedCommands。 */
  toolchainCommands?: string[]
  /** 当前默认工具链之外新增探测的命令。 */
  toolchainAddedCommands?: string[]
  /** 从当前默认工具链中移除的命令。 */
  toolchainRemovedCommands?: string[]
  /** 手工维护的工具链（用于不在 PATH 里的工具）；同名时优先于自动探测。 */
  toolchainAuthored?: {
    name: string
    path: string
    /** 手填版本；不执行路径。 */
    version?: string
  }[]
  /** 开发模式：把插件日志同时发到本地 dev 控制台；默认关闭。 */
  debug?: boolean
  /** 开发控制台日志接收地址，例如 `http://127.0.0.1:3092/api/log/a`。 */
  devLogUrl?: string
  /** 是否启用 L3 笔记（工具、注入与右侧栏）；默认 true。 */
  notes?: boolean
}

/** 配置 schema；非敏感字段可被 DSH 设置页直接编辑并热更新。 */
export const Config = z.object({
  enabled: z.boolean().default(true),
  serverUrl: z.string().default('').volatile(),
  token: z.string().default(''),
  passphrase: z.string().default(''),
  salt: z.string().default(''),
  deviceName: z.string().default('').volatile(),
  syncSessionIds: z.array(z.string()).default([]).volatile(),
  autoSync: z.boolean().default(false).volatile(),
  intervalMs: z.number().min(1000).default(60000).volatile(),
  includeSubagents: z.boolean().default(true).volatile(),
  batchEvents: z.number().min(1).default(50).volatile(),
  batchBytes: z.number().min(1024).default(256 * 1024).volatile(),
  requestTimeoutMs: z.number().min(1000).default(10_000).volatile(),
  envTool: z.boolean().default(true).volatile(),
  // 这三个字段缺省时必须保持 undefined：旧配置没有 added/removed，
  // 才能和“用户已经把增删项清空”区分开。
  toolchainCommands: z.union([z.array(z.string()), z.const(undefined)]).volatile(),
  toolchainAddedCommands: z.union([z.array(z.string()), z.const(undefined)]).volatile(),
  toolchainRemovedCommands: z.union([z.array(z.string()), z.const(undefined)]).volatile(),
  toolchainAuthored: z.array(z.object({
    name: z.string(),
    path: z.string(),
    version: z.string().default(''),
  })).default([]).volatile(),
  debug: z.boolean().default(false).volatile(),
  devLogUrl: z.string().default('').volatile(),
  notes: z.boolean().default(true).volatile(),
})
