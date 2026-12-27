/**
 * 在 Node `vm` 里模拟浏览器模块加载器，用于执行 `client/index.js` 及其分块。
 *
 * - 默认按新宿主行为：入口 `deps` 列出的分块先登记，`require.async` 直接物化已登记分块。
 * - `legacy: true` 模拟 0.2.1/0.2.2：入口 `deps` 被忽略，分块只能由 `require.async` 懒加载；
 *   同步的相对分块 `require` 会抛错（当时没有包内分块依赖）。
 *
 * @module dsh-session-cloudsync/tests/helpers/client-loader
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const CLIENT_DIR = fileURLToPath(new URL('../../client/', import.meta.url))

/**
 * 安装模块加载器并执行入口，返回加载后的插件对象。
 * @param {object} sandbox - 已创建的 DOM/全局替身对象，会被 `vm.createContext` 包装。
 * @param {{ legacy?: boolean, react: object }} options - 加载器模式与 React 替身。
 * @returns {{ plugin: object, entryConfig: object, chunkConfigs: Map<string, object>, evaluatedChunks: Set<string>, requests: Array<{spec: string, async: boolean}>, loadChunk: (file: string) => object, apply: (ctx: object) => Promise<void> }} 加载结果。
 */
export function installClientLoader(sandbox, options) {
  const { legacy = false, react } = options
  if (!react) throw new Error('installClientLoader requires a React stub')
  let entryConfig
  const chunkConfigs = new Map()
  const chunkExports = new Map()
  const evaluatedChunks = new Set()
  const requests = []

  sandbox.window = sandbox.window || {}
  sandbox.window.__ModuleLoader__ = {
    load(config) {
      if (config.chunk !== undefined) chunkConfigs.set(config.chunk, config)
      else entryConfig = config
    },
  }

  function runScript(fileName) {
    const file = `${CLIENT_DIR}${fileName}`
    vm.runInContext(readFileSync(file, 'utf8'), sandbox, { filename: file })
  }

  function ensureChunkRegistered(fileName) {
    if (!chunkConfigs.has(fileName)) {
      runScript(fileName)
      evaluatedChunks.add(fileName)
    }
    const config = chunkConfigs.get(fileName)
    if (!config) throw new Error(`chunk ${fileName} loaded without registering`)
    return config
  }

  function loadChunk(fileName) {
    if (chunkExports.has(fileName)) return chunkExports.get(fileName)
    const config = ensureChunkRegistered(fileName)
    const exports = config.factory(makeRequire())
    chunkExports.set(fileName, exports)
    return exports
  }

  function makeRequire() {
    function request(specifier) {
      requests.push({ spec: specifier, async: false })
      if (specifier === 'react') return react
      if (specifier.startsWith('./client.')) {
        if (legacy) throw new Error('legacy loader: synchronous sibling chunk require is unavailable')
        return loadChunk(specifier.slice(2))
      }
      throw new Error(`unexpected client require ${specifier}`)
    }
    request.async = function requestAsync(specifier) {
      requests.push({ spec: specifier, async: true })
      if (!specifier.startsWith('./')) return Promise.reject(new Error(`unexpected require.async ${specifier}`))
      return Promise.resolve().then(() => loadChunk(specifier.slice(2)))
    }
    return request
  }

  runScript('index.js')
  if (!entryConfig) throw new Error('client/index.js loaded without registering the entry')
  if (!legacy) {
    for (const specifier of entryConfig.deps || []) {
      if (!specifier.startsWith('./')) throw new Error(`invalid entry chunk dependency ${specifier}`)
      ensureChunkRegistered(specifier.slice(2))
    }
  }
  const plugin = entryConfig.factory(makeRequire())
  return {
    plugin,
    entryConfig,
    chunkConfigs,
    evaluatedChunks,
    requests,
    loadChunk,
    async apply(ctx) {
      await plugin.apply(ctx)
    },
  }
}
