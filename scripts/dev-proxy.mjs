#!/usr/bin/env node
/**
 * 轻量 HTTP 反向代理，用来观察 DSH Session CloudSync 的同步流量。
 *
 * 只统计请求/响应 body 字节数，不保存或打印请求体、响应体、Authorization 等敏感内容。
 *
 * 用法：
 *   node scripts/dev-proxy.mjs --target http://127.0.0.1:8787 --listen 127.0.0.1:8788 \
 *     --log .tmp/dev-proxy/requests.jsonl --stats .tmp/dev-proxy/stats.json
 *
 * 默认值即上面这组本地开发地址和 `.tmp/dev-proxy/` 下的日志文件。
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 解析参数。
 * @param {readonly string[]} argv - 命令行参数。
 * @returns {{ target: URL, listenHost: string, listenPort: number, logPath: string, statsPath: string }}
 */
function parseArgs(argv) {
  let target = 'http://127.0.0.1:8787'
  let listen = '127.0.0.1:8788'
  let logPath = join(repoRoot, '.tmp', 'dev-proxy', 'requests.jsonl')
  let statsPath = join(repoRoot, '.tmp', 'dev-proxy', 'stats.json')
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--target') target = argv[++index] ?? ''
    else if (argument === '--listen') listen = argv[++index] ?? ''
    else if (argument === '--log') logPath = resolve(argv[++index] ?? '')
    else if (argument === '--stats') statsPath = resolve(argv[++index] ?? '')
    else throw new Error(`未知参数：${String(argument)}`)
  }
  const targetUrl = new URL(target)
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    throw new Error(`target 必须是 http(s) URL：${target}`)
  }
  const match = /^\[?([^\]]+?)\]?:(\d+)$/u.exec(listen)
  if (match === null) throw new Error(`listen 必须是 host:port：${listen}`)
  const listenPort = Number(match[2])
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
    throw new Error(`listen 端口非法：${listen}`)
  }
  return { target: targetUrl, listenHost: match[1], listenPort, logPath, statsPath }
}

/**
 * 把实际请求路径归并为稳定的路由模板。
 * @param {string} method - HTTP 方法。
 * @param {string} rawUrl - 请求路径和查询串。
 * @returns {string} 路由模板。
 */
function routeOf(method, rawUrl) {
  const pathname = rawUrl.split('?', 1)[0]
  let route = pathname
  if (pathname !== '/v2/sessions/manifests') {
    route = route.replace(/^\/v2\/sessions\/[^/]+/u, '/v2/sessions/:id')
  }
  route = route.replace(/^\/v2\/blobs\/[0-9a-f]{64}(?=\/|$)/u, '/v2/blobs/:sha')
  route = route.replace(/^\/v2\/devices\/[^/]+/u, '/v2/devices/:id')
  return `${method} ${route}`
}

/**
 * 输出方便人阅读的字节数。
 * @param {number} bytes - 字节数。
 * @returns {string} 格式化文本。
 */
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MiB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`
}

const { target, listenHost, listenPort, logPath, statsPath } = parseArgs(process.argv.slice(2))
mkdirSync(dirname(logPath), { recursive: true })
mkdirSync(dirname(statsPath), { recursive: true })
writeFileSync(logPath, '')

const startedAt = new Date().toISOString()
const stats = {
  startedAt,
  updatedAt: startedAt,
  target: target.href,
  listen: `http://${listenHost === '::1' || listenHost.includes(':') ? `[${listenHost}]` : listenHost}:${listenPort}`,
  totals: { requests: 0, requestBytes: 0, responseBytes: 0, errors: 0, durationMs: 0 },
  statuses: {},
  routes: {},
  recent: [],
}
let sequence = 0

/**
 * 写入一条请求统计并更新实时 stats 文件。
 * @param {{ method: string, url: string, route: string, status: number, requestBytes: number, responseBytes: number, durationMs: number, error?: string }} input - 请求信息。
 */
function record(input) {
  sequence += 1
  const entry = {
    sequence,
    at: new Date().toISOString(),
    method: input.method,
    url: input.url,
    route: input.route,
    status: input.status,
    requestBytes: input.requestBytes,
    responseBytes: input.responseBytes,
    durationMs: Number(input.durationMs.toFixed(1)),
    ...input.error === undefined ? {} : { error: input.error },
  }
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
  const totals = stats.totals
  totals.requests += 1
  totals.requestBytes += entry.requestBytes
  totals.responseBytes += entry.responseBytes
  totals.durationMs += entry.durationMs
  if (input.error !== undefined) totals.errors += 1
  stats.updatedAt = entry.at
  stats.statuses[String(entry.status)] = (stats.statuses[String(entry.status)] ?? 0) + 1
  const routeKey = entry.route
  const routeStat = stats.routes[routeKey] ?? {
    count: 0,
    requestBytes: 0,
    responseBytes: 0,
    durationMs: 0,
    maxMs: 0,
    statuses: {},
  }
  routeStat.count += 1
  routeStat.requestBytes += entry.requestBytes
  routeStat.responseBytes += entry.responseBytes
  routeStat.durationMs += entry.durationMs
  routeStat.maxMs = Math.max(routeStat.maxMs, entry.durationMs)
  routeStat.statuses[String(entry.status)] = (routeStat.statuses[String(entry.status)] ?? 0) + 1
  stats.routes[routeKey] = routeStat
  stats.recent.push(entry)
  if (stats.recent.length > 60) stats.recent.shift()
  writeFileSync(statsPath, `${JSON.stringify(stats, null, 2)}\n`)
  console.log(
    `#${String(sequence).padStart(4, '0')} ${entry.status} ${entry.method} ${entry.url} `
    + `↓${formatBytes(entry.requestBytes)} ↑${formatBytes(entry.responseBytes)} ${entry.durationMs}ms`
    + ` | 累计 ↓${formatBytes(totals.requestBytes)} ↑${formatBytes(totals.responseBytes)}`
    + `${entry.error === undefined ? '' : ` (${entry.error})`}`,
  )
}

const server = (target.protocol === 'https:' ? httpsRequest : httpRequest)
const proxy = createServer(async (req, res) => {
  const started = performance.now()
  const method = req.method ?? 'GET'
  const url = req.url ?? '/'
  const route = routeOf(method, url)
  let requestBytes = 0
  let responseBytes = 0
  let logged = false
  req.on('data', (chunk) => { requestBytes += chunk.length })

  /**
   * 只记录一次请求结果。
   * @param {number} status - 返回给客户端的 HTTP 状态。
   * @param {string=} error - 代理或上游错误。
   */
  const finish = (status, error) => {
    if (logged) return
    logged = true
    record({
      method,
      url,
      route,
      status,
      requestBytes,
      responseBytes,
      durationMs: performance.now() - started,
      ...error === undefined ? {} : { error },
    })
  }

  const headers = { ...req.headers, host: target.host }
  const upstream = server({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    method,
    path: url,
    headers,
  }, (upstreamRes) => {
    const status = upstreamRes.statusCode ?? 502
    res.writeHead(status, upstreamRes.headers)
    upstreamRes.on('data', (chunk) => { responseBytes += chunk.length })
    upstreamRes.on('end', () => finish(status))
    upstreamRes.on('error', (error) => {
      res.destroy()
      finish(status, error.message)
    })
    upstreamRes.pipe(res)
  })
  upstream.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`dsh-session-cloudsync dev proxy: upstream error: ${error.message}\n`)
    } else {
      res.destroy()
    }
    finish(502, error.message)
  })
  res.on('close', () => {
    if (!logged) finish(res.statusCode || 499, 'client-closed')
  })
  req.on('aborted', () => { upstream.destroy() })
  req.pipe(upstream)
})

/**
 * 在退出前把分组汇总写到 stderr，便于保留最终统计。
 */
function printSummary() {
  console.error('\n--- summary ---')
  console.error(JSON.stringify(stats.totals))
  for (const [route, data] of Object.entries(stats.routes)) {
    console.error(`${route}\tcount=${data.count}\treq=${formatBytes(data.requestBytes)}\tres=${formatBytes(data.responseBytes)}\tmax=${data.maxMs.toFixed(1)}ms`)
  }
}

proxy.on('error', (error) => {
  console.error(`dsh-session-cloudsync dev proxy listen failed: ${error.message}`)
  process.exitCode = 1
})
proxy.listen(listenPort, listenHost, () => {
  console.log(`dsh-session-cloudsync dev proxy listening on http://${listenHost}:${listenPort} -> ${target.href}`)
  console.log(`log: ${logPath}`)
  console.log(`stats: ${statsPath}`)
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    printSummary()
    proxy.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 1000).unref()
  })
}
