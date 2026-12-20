import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observeFetch, requestRoute } from '../src/request-observer.ts'

test('请求观测：端点模板折叠真实 id、query 和 blob hash', () => {
  assert.equal(requestRoute('http://example.test/v2/sessions/session-abc/manifest?x=1'), '/v2/sessions/:id/manifest')
  assert.equal(requestRoute('http://example.test/v2/sessions?limit=200'), '/v2/sessions')
  assert.equal(requestRoute(`http://example.test/v2/blobs/${'a'.repeat(64)}`), '/v2/blobs/:sha256')
  assert.equal(requestRoute('http://example.test/v2/blobs/batch/read'), '/v2/blobs/batch/read')
  assert.equal(requestRoute('http://example.test/v2/vault/stream/device-1'), '/v2/vault/stream/:writer')
  assert.equal(requestRoute('not a url'), '(invalid-url)')
})

test('请求观测：透传 fetch 参数和响应，记录状态、字节与耗时', async () => {
  const calls = []
  const response = new Response('ok', {
    status: 200,
    headers: { 'content-length': '2' },
  })
  const baseFetch = async (input, init) => {
    calls.push({ input, init })
    return response
  }
  const observed = []
  const wrapped = observeFetch(baseFetch, (sample) => observed.push(sample))
  const init = { method: 'POST', body: 'hello' }
  const result = await wrapped('http://example.test/v2/sessions/s1/append', init)

  assert.equal(result, response, '返回原始响应对象')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input, 'http://example.test/v2/sessions/s1/append')
  assert.equal(calls[0].init, init)
  assert.equal(observed.length, 1)
  assert.equal(observed[0].method, 'POST')
  assert.equal(observed[0].route, '/v2/sessions/:id/append')
  assert.equal(observed[0].status, 200)
  assert.equal(observed[0].source, 'other')
  assert.ok(Number.isSafeInteger(observed[0].at))
  assert.equal(observed[0].requestBytes, 5)
  assert.equal(observed[0].responseBytes, 2)
  assert.ok(observed[0].durationMs >= 0)
})

test('请求观测：失败仍原样抛出，并记一次 error', async () => {
  const error = new Error('offline')
  const observed = []
  const wrapped = observeFetch(async () => { throw error }, (sample) => observed.push(sample))
  await assert.rejects(wrapped('http://example.test/health'), (caught) => caught === error)
  assert.equal(observed.length, 1)
  assert.equal(observed[0].route, '/health')
  assert.equal(observed[0].status, 'error')
})

test('请求观测：来源标签透传到观测值', async () => {
  const observed = []
  const wrapped = observeFetch(async () => new Response('ok', { status: 200 }), (sample) => observed.push(sample), 'status-plan')
  await wrapped('http://example.test/v2/sessions/s1/manifest')
  assert.equal(observed[0].source, 'status-plan')
})

test('请求观测：观测回调抛错不影响原请求', async () => {
  const response = new Response('ok', { status: 200 })
  const wrapped = observeFetch(async () => response, () => { throw new Error('observer failed') })
  assert.equal(await wrapped('http://example.test/health'), response)
})
