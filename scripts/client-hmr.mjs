/**
 * 手写浏览器分块的热重载桥接。
 *
 * DSH 的 client HMR 只 stat-poll 插件入口 `client/index.js`，再用入口的
 * mtime/ctime/size 生成 immutable 分块 URL 的 revision。打包器会在写完
 * sibling chunks 后 stamp 入口；本插件的手写分块没有打包器，所以由开发
 * 启动脚本监听分块文件，在变更稳定后 stamp 入口，复用 DSH 的 HMR 链。
 */
import { readdirSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 把入口的 mtime 向后 stamp，使 DSH 重算 artifact revision。
 * @param entryPath - `client/index.js` 的绝对路径。
 * @returns stamp 后的 mtimeMs；入口不存在时返回 undefined。
 */
export function stampClientEntry(entryPath) {
  let current
  try {
    current = statSync(entryPath)
  } catch (error) {
    if (error && error.code === 'ENOENT') return undefined
    throw error
  }
  const completedAt = new Date(Math.max(Date.now(), current.mtimeMs + 1))
  utimesSync(entryPath, current.atime, completedAt)
  return completedAt.getTime()
}

/**
 * 监听 client 目录下的 sibling chunks；入口自身的变化直接交给 DSH HMR。
 * @param options - dir、entry、intervalMs、onChange。
 * @returns 带 poll() 和 close() 的 watcher。
 */
export function createClientChunkWatcher(options) {
  const dir = options.dir
  const entry = options.entry ?? join(dir, 'index.js')
  const intervalMs = typeof options.intervalMs === 'number' && options.intervalMs > 0 ? options.intervalMs : 250
  const onChange = typeof options.onChange === 'function' ? options.onChange : function () {}

  function snapshot() {
    const result = new Map()
    let names
    try {
      names = readdirSync(dir)
    } catch (error) {
      if (error && error.code === 'ENOENT') return result
      throw error
    }
    for (const name of names) {
      if (name === 'index.js' || !/^client\.[A-Za-z0-9._-]+\.js$/u.test(name)) continue
      try {
        const stat = statSync(join(dir, name))
        if (stat.isFile()) result.set(name, stat.mtimeMs + ':' + stat.size)
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error
      }
    }
    return result
  }

  function changed(previous, current) {
    if (previous.size !== current.size) return true
    for (const [name, value] of current) {
      if (previous.get(name) !== value) return true
    }
    return false
  }

  let previous = snapshot()
  let closed = false

  function poll() {
    if (closed) return false
    const current = snapshot()
    if (!changed(previous, current)) return false
    previous = current
    try {
      const stamped = stampClientEntry(entry)
      onChange({ stampedAt: stamped })
    } catch (error) {
      console.warn('client-hmr: stamp client entry failed:', error instanceof Error ? error.message : error)
    }
    return true
  }

  const timer = setInterval(poll, intervalMs)
  timer.unref?.()

  return {
    poll: poll,
    close: function () {
      closed = true
      clearInterval(timer)
    },
  }
}
