import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  compareDshVersions,
  createCompatibilityRoute,
  evaluateDshCompatibility,
  formatDshRuntimeSupport,
  parseDshRuntimeSupport,
} from '../src/compat.ts'
import { Config } from '../src/index.ts'

const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
const current = parseDshRuntimeSupport(manifest.dshRuntimeSupport)
const future = { min: '0.4.0-alpha.1', maxExclusive: '0.5.0-0' }

test('DSH 版本比较：预发布、正式版与带 -0 的上界', () => {
  const ordered = [
    '0.2.1-rc.1',
    '0.2.2-rc.1',
    '0.3.0-rc.5',
    '0.4.0-alpha.1',
    '0.4.0-rc.1',
    '0.4.0',
    '0.5.0-0',
    '0.5.0-alpha.1',
    '0.5.0',
  ]
  for (let index = 0; index < ordered.length - 1; index += 1) {
    assert.ok(compareDshVersions(ordered[index], ordered[index + 1]) < 0, `${ordered[index]} < ${ordered[index + 1]}`)
    assert.ok(compareDshVersions(ordered[index + 1], ordered[index]) > 0)
  }
  assert.equal(compareDshVersions('0.4.0-rc.1', '0.4.0-rc.1'), 0)
  assert.equal(compareDshVersions('0.4.0-rc.1', 'not-a-version'), null)
})

test('极简入口仍导出插件 Config schema，供 DSH 校验与设置页接管', () => {
  assert.ok(Config)
})

test('0.1.9 当前策略：0.2.1 至 0.3.x 通过，0.4 落在上界之外', () => {
  assert.ok(current)
  assert.equal(formatDshRuntimeSupport(current), '>=0.2.1-rc.1 <0.4.0-0')
  for (const version of ['0.2.1-rc.1', '0.2.2-rc.1', '0.3.0-rc.5']) {
    assert.equal(evaluateDshCompatibility(version, current, '0.1.9').reason, 'ok', version)
  }
  assert.equal(evaluateDshCompatibility('0.1.0', current, '0.1.9').reason, 'below-minimum')
  assert.equal(evaluateDshCompatibility('0.4.0-alpha.1', current, '0.1.9').reason, 'above-maximum')
})

test('0.2.0 目标策略：从首个包含 environment/change 的 0.4.0-alpha.1 起', () => {
  assert.equal(evaluateDshCompatibility('0.3.0-rc.5', future, '0.2.0').reason, 'below-minimum')
  for (const version of ['0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0']) {
    assert.equal(evaluateDshCompatibility(version, future, '0.2.0').reason, 'ok', version)
  }
  assert.equal(evaluateDshCompatibility('0.5.0-alpha.1', future, '0.2.0').reason, 'above-maximum')
  assert.equal(evaluateDshCompatibility('unknown', future, '0.2.0').reason, 'unknown')
  assert.equal(evaluateDshCompatibility('garbage', future, '0.2.0').reason, 'unknown')
  assert.equal(evaluateDshCompatibility('0.4.0', undefined, '0.2.0').reason, 'unknown')
})

test('策略与兼容性接口字段：package.json 私有字段可解析且缺少字段时失败关闭', () => {
  assert.ok(current)
  assert.equal(parseDshRuntimeSupport(null), undefined)
  assert.equal(parseDshRuntimeSupport({ min: '0.4.0', maxExclusive: 'broken' }), undefined)
  const info = evaluateDshCompatibility('0.3.0-rc.5', future, '0.2.0')
  assert.deepEqual(info, {
    schemaVersion: 1,
    compatible: false,
    reason: 'below-minimum',
    pluginVersion: '0.2.0',
    dshVersion: '0.3.0-rc.5',
    supportedRange: '>=0.4.0-alpha.1 <0.5.0-0',
  })
})

test('兼容性路由：返回 no-store 的最小状态', async () => {
  const info = evaluateDshCompatibility('0.4.0-alpha.1', future, '0.2.0')
  const response = await createCompatibilityRoute(info).fetch(new Request('http://host/api/session-cloudsync/compatibility'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { ok: true, value: info })
})
