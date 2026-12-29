/**
 * dsh-session-cloudsync 极简 Host 入口。
 *
 * 先判定 DSH 运行时兼容性，只有通过后才加载完整实现与业务 API。旧 DSH
 * 只需能执行这个入口和最小兼容性路由，不需要加载后续会依赖新宿主行为的模块。
 *
 * @module dsh-session-cloudsync
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from './config.ts'
import { createCompatibilityRoute, readPluginCompatibility, type DshCompatibility, type DshCompatibilityRoute } from './compat.ts'

export { Config } from './config.ts'

/** 插件在加载器里的名字。 */
export const name = 'dsh-session-cloudsync'

/** 与完整实现保持相同的服务注入；这些服务在可加载的旧 DSH 上都存在。 */
export const inject = ['sessions', 'sessionPersistence', 'sessionProjections', 'workspaceRegistry', 'credentials']

interface ConnectionLike {
  readonly fetch: {
    register(route: DshCompatibilityRoute): () => Promise<void>
  }
}

function readConfigValue(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get: () => unknown }).get()
  }
  return value
}

function registerCompatibilityRoute(ctx: Context, info: DshCompatibility): void {
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = connectionCtx.get('connection') as ConnectionLike | undefined
    if (connection === undefined) {
      ctx.logger.warn('dsh-session-cloudsync: connection 服务不可用，兼容性接口未注册')
      return
    }
    connectionCtx.effect(
      () => connection.fetch.register(createCompatibilityRoute(info)),
      'dsh-session-cloudsync: compatibility',
    )
  })
}

/**
 * 注册插件。
 *
 * @param ctx - 插件上下文；所有注册都随该 fiber 销毁。
 * @param config - 插件配置。
 * @returns 初始化完成或被兼容性闸门阻止的 Promise。
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const compatibility = readPluginCompatibility()
  if (readConfigValue(config.enabled) === false) {
    ctx.logger.info('dsh-session-cloudsync: 已禁用')
    return
  }

  registerCompatibilityRoute(ctx, compatibility)
  if (!compatibility.compatible) {
    ctx.logger.warn(
      `dsh-session-cloudsync: 当前 DSH 版本不受支持（插件 ${compatibility.pluginVersion}，DSH ${compatibility.dshVersion ?? 'unknown'}，`
      + `支持范围 ${compatibility.supportedRange ?? '未知'}）；只提供兼容性说明`,
    )
    return
  }

  const loaded = await import('./plugin.ts')
  loaded.apply(ctx, config)
}
