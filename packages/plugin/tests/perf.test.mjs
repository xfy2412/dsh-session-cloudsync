import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PerfCollector } from '../src/perf.ts'

/** 造最小状态。 */
function status(runId = 7) {
  return {
    schemaVersion: 3,
    statusVersion: 1,
    configured: true,
    reason: null,
    running: false,
    run: { id: runId, trigger: 'manual', state: 'finished', startedAt: 1, finishedAt: 2 },
    scheduler: { autoSync: true, intervalMs: 60_000, nextRunAt: null, backoffUntil: null },
    lastAttempt: 1,
    lastSuccess: 2,
    lastError: null,
    retryCount: 0,
    nextRetryAt: null,
    pending: null,
    revision: 0,
    sessions: [
      {
        sessionId: 's1', relation: 'plan.in-sync', resolution: null,
        execution: { phase: 'exec.finished', outcome: 'exec.succeeded', direction: 'push', totalEvents: 2, doneEvents: 2 },
      },
      {
        sessionId: 's2', relation: 'plan.remote-ahead', resolution: null,
        execution: { phase: 'exec.finished', outcome: 'exec.failed', direction: 'pull', totalEvents: 1, doneEvents: 1 },
      },
    ],
  }
}

test('性能采集：阶段、字节和会话摘要', () => {
  const collector = new PerfCollector()
  collector.begin('manual')
  collector.progress({ sessionId: 's1', direction: 'push', phase: 'start', stage: 'reading', progress: 0 })
  collector.progress({ sessionId: 's1', direction: 'push', phase: 'progress', stage: 'planning', progress: 0, totalEvents: 2 })
  collector.progress({ sessionId: 's1', direction: 'push', phase: 'progress', stage: 'uploading', progress: 0.5, totalEvents: 2, doneEvents: 1, doneBytes: 12 })
  collector.beginOperation({ direction: 'push', sessionId: 's1', stage: 'seal' })
  collector.metric({ direction: 'push', sessionId: 's1', stage: 'seal', ms: 3.2, bytes: 12, blocking: true })
  collector.beginOperation({ direction: 'push', sessionId: 's1', stage: 'upload' })
  collector.metric({ direction: 'push', sessionId: 's1', stage: 'upload', ms: 4.5, bytes: 12 })
  collector.progress({ sessionId: 's1', direction: 'push', phase: 'done', stage: 'done', progress: 1, totalEvents: 2, doneEvents: 2, doneBytes: 24 })
  collector.finish(status())

  const snapshot = collector.snapshot()
  assert.equal(snapshot.active, false)
  assert.equal(snapshot.latest.runId, 7)
  assert.equal(snapshot.latest.trigger, 'manual')
  assert.equal(snapshot.latest.sessions.total, 2)
  assert.equal(snapshot.latest.sessions.failed, 1)
  assert.equal(snapshot.latest.bytes.uploaded, 24)
  assert.ok(snapshot.latest.stageMs.reading >= 0)
  assert.ok(snapshot.latest.stageMs.planning >= 0)
  assert.equal(snapshot.latest.operations.seal, 3.2)
  assert.equal(snapshot.latest.operations.upload, 4.5)
  assert.equal(typeof snapshot.latest.eventLoopByStage.seal, 'number')
  assert.ok(snapshot.latest.eventLoopByStage.seal >= 3.2)
  assert.equal(typeof snapshot.latest.eventLoopByStage.upload, 'number')
  assert.ok(snapshot.latest.eventLoop.p99Ms >= 0)
  assert.equal(snapshot.environment.plugin, 'dsh-session-cloudsync')
})

test('性能采集：只保留最近 30 次 run', () => {
  const collector = new PerfCollector()
  for (let index = 0; index < 31; index += 1) {
    collector.begin('auto')
    collector.progress({ sessionId: `s${index}`, direction: 'pull', phase: 'start', stage: 'reading', progress: 0 })
    collector.finish(status(index))
  }
  const snapshot = collector.snapshot()
  assert.equal(snapshot.recent.length, 30)
  assert.equal(snapshot.latest.runId, 30)
  assert.equal(snapshot.recent.at(-1).runId, 1)
})

test('性能采集：请求按端点/状态聚合，run 与进程累计分开', () => {
  const collector = new PerfCollector()
  collector.begin('manual')
  collector.recordRequest({
    source: 'sync-plan',
    at: 1000,
    method: 'GET',
    route: '/v2/sessions/:id/manifest',
    status: 200,
    durationMs: 10,
    responseBytes: 100,
  })
  collector.recordRequest({
    source: 'sync-plan',
    at: 2000,
    method: 'GET',
    route: '/v2/sessions/:id/manifest',
    status: 200,
    durationMs: 20,
    responseBytes: 50,
  })
  collector.recordRequest({
    source: 'engine',
    at: 3000,
    method: 'GET',
    route: '/v2/sessions/:id/manifest',
    status: 404,
    durationMs: 5,
  })
  collector.finish(status())

  const first = collector.snapshot()
  assert.equal(first.latest.requests.length, 2)
  const ok = first.latest.requests.find((item) => item.status === 200)
  assert.equal(ok.count, 2)
  assert.equal(ok.responseBytes, 150)
  assert.equal(ok.durationMs, 30)
  assert.equal(ok.maxMs, 20)
  assert.equal(ok.source, 'sync-plan')
  assert.equal(ok.firstAt, 1000)
  assert.equal(ok.lastAt, 2000)
  assert.equal(first.latest.requests.find((item) => item.status === 404).count, 1)
  assert.equal(first.requests.length, 2)

  collector.recordRequest({
    source: 'engine',
    at: 4000,
    method: 'GET',
    route: '/v2/sessions',
    status: 200,
    durationMs: 1,
  })
  const after = collector.snapshot()
  assert.equal(after.latest.requests.length, 2, 'run 结束后不追加速度到旧 run')
  assert.equal(after.requests.length, 3, '进程累计继续记录')
})
