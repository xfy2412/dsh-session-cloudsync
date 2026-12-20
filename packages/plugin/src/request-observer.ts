/**
 * fetch 观测：只记录请求次数、状态、字节和耗时，不消费响应体，
 * 不改动请求参数、超时或返回对象。
 *
 * @module dsh-session-cloudsync/request-observer
 */
import { performance } from 'node:perf_hooks'

/** 一次请求的观测值。 */
export interface RequestObservation {
  readonly method: string
  /** 归一化后的端点模板，不含真实 session id / blob hash。 */
  readonly route: string
  readonly status: number | 'error'
  /** 请求开始时的 epoch 毫秒，用来对照 run 的开始/结束边界。 */
  readonly at: number
  /** 发起请求的插件路径，例如 sync-plan/status-plan/engine/vault/lease/identity。 */
  readonly source: string
  readonly durationMs: number
  readonly requestBytes?: number
  readonly responseBytes?: number
}

/**
 * 把 URL 归一化成端点模板，避免把每个 session id / blob hash 当成不同端点。
 * @param url - 请求 URL。
 * @returns 端点模板；URL 无法解析时返回占位符。
 */
export function requestRoute(url: string): string {
  let path: string
  try {
    path = new URL(url).pathname
  } catch {
    return '(invalid-url)'
  }
  return path
    .replace(/^\/v2\/sessions\/[^/]+(?=\/|$)/u, '/v2/sessions/:id')
    .replace(/^\/v2\/blobs\/[0-9a-f]{64}$/iu, '/v2/blobs/:sha256')
    .replace(/^\/v2\/vault\/stream\/[^/]+$/u, '/v2/vault/stream/:writer')
    .replace(/^\/v2\/devices\/[^/]+$/u, '/v2/devices/:id')
}

/**
 * 包装 fetch，仅在请求前后采样；原样透传参数、响应和错误。
 * @param fetchImpl - 原始 fetch。
 * @param observe - 观测回调；异常不会影响请求本身。
 * @param source - 发起请求的插件路径标签。
 * @returns 语义相同的 fetch。
 */
export function observeFetch(
  fetchImpl: typeof fetch,
  observe: (request: RequestObservation) => void,
  source = 'other',
): typeof fetch {
  return async (input, init) => {
    const started = performance.now()
    const at = Date.now()
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const route = requestRoute(requestUrl(input))
    const requestBytes = bodyByteLength(init?.body)
    let status: number | 'error' = 'error'
    let responseBytes: number | undefined
    try {
      const response = await fetchImpl(input, init)
      status = response.status
      responseBytes = contentLength(response.headers.get('content-length'))
      return response
    } finally {
      try {
        observe({
          method,
          route,
          status,
          at,
          source,
          durationMs: performance.now() - started,
          ...requestBytes === undefined ? {} : { requestBytes },
          ...responseBytes === undefined ? {} : { responseBytes },
        })
      } catch {
        // 观测失败不能影响真实请求。
      }
    }
  }
}

/**
 * 取 fetch 输入的 URL 文本。
 * @param input - fetch 输入。
 * @returns URL 文本。
 */
function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

/**
 * 取请求体字节数；不读取流、不改变请求体。
 * @param body - 请求体。
 * @returns 可计算时返回字节数。
 */
function bodyByteLength(body: RequestInit['body']): number | undefined {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return new TextEncoder().encode(body).byteLength
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString()).byteLength
  if (body instanceof ArrayBuffer) return body.byteLength
  if (ArrayBuffer.isView(body)) return body.byteLength
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size
  return undefined
}

/**
 * 解析 Content-Length；缺失或非数字时省略。
 * @param value - 响应头。
 * @returns 字节数或 undefined。
 */
function contentLength(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const length = Number(value)
  return Number.isSafeInteger(length) && length >= 0 ? length : undefined
}
