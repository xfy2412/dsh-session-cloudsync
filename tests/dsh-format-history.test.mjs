import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const script = fileURLToPath(new URL('../scripts/dsh-format-history.mjs', import.meta.url))

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
}

function write(repo, path, content) {
  const full = join(repo, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

function events(repo, names) {
  write(repo, 'packages/core/session/src/known-event-types.ts', [
    'export const KNOWN_SESSION_EVENT_TYPES = new Set([',
    ...names.map((name) => `  '${name}',`),
    '])',
    '',
  ].join('\n'))
}

function schema(repo, roots) {
  write(repo, 'docs/persistence-schema.json', JSON.stringify({ formatVersion: 2, roots }))
}

function commit(repo, message) {
  git(repo, 'add', '-A')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', message)
}

function run(args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
}

test('dsh-format-history: 比较事件词汇、schema roots、新增文档与兼容说明', () => {
  const repo = mkdtempSync(join(tmpdir(), 'dsh-format-history-'))
  try {
    git(repo, 'init')
    git(repo, 'config', 'tag.gpgSign', 'false')
    git(repo, 'config', 'commit.gpgsign', 'false')
    events(repo, ['alpha/event', 'beta/event'])
    schema(repo, [
      { key: 'SessionHeader', kind: 'header', digest: 'h1' },
      { key: 'event:alpha/event', kind: 'event', digest: 'a1' },
    ])
    commit(repo, 'v1')
    git(repo, 'tag', 'dsh-v0.1.0-rc.1')

    events(repo, ['alpha/event', 'beta/event', 'gamma/event'])
    schema(repo, [
      { key: 'SessionHeader', kind: 'header', digest: 'h2' },
      { key: 'event:alpha/event', kind: 'event', digest: 'a2' },
      { key: 'event:gamma/event', kind: 'event', digest: 'g1' },
    ])
    write(repo, 'docs/persistence-changes/2026-01-01-new-event.zh.md', [
      '# new event',
      '',
      '<a id="compatibility"></a>',
      '## 兼容性',
      '',
      '旧读取器拒绝未知的必需事件。',
      '',
    ].join('\n'))
    commit(repo, 'v2')
    git(repo, 'tag', 'dsh-v0.2.0-alpha.1')

    write(repo, 'docs/persistence-changes/2026-01-02-compatible.zh.md', [
      '# compatible',
      '',
      '<a id="compatibility"></a>',
      '## 兼容性',
      '',
      '旧读取器忽略新增的可选字段。',
      '',
    ].join('\n'))
    commit(repo, 'v3')
    git(repo, 'tag', 'dsh-v0.2.0')

    const result = run([
      'scan', '--dsh-repo', repo, '--json', '--compat',
    ])
    assert.equal(result.status, 0, result.stderr)
    const parsed = JSON.parse(result.stdout)
    assert.deepEqual(parsed.inspected, ['dsh-v0.1.0-rc.1', 'dsh-v0.2.0-alpha.1', 'dsh-v0.2.0'])
    assert.equal(parsed.transitions.length, 2)

    const first = parsed.transitions[0]
    assert.equal(first.from, 'dsh-v0.1.0-rc.1')
    assert.equal(first.to, 'dsh-v0.2.0-alpha.1')
    assert.deepEqual(first.events, { added: ['gamma/event'], removed: [] })
    assert.deepEqual(first.roots, {
      added: ['event:gamma/event'],
      removed: [],
      changed: ['SessionHeader', 'event:alpha/event'],
    })
    assert.deepEqual(first.docs.map((doc) => doc.file), ['docs/persistence-changes/2026-01-01-new-event.zh.md'])
    assert.match(first.docs[0].compatibility, /旧读取器拒绝未知的必需事件/u)

    const second = parsed.transitions[1]
    assert.deepEqual(second.events, { added: [], removed: [] })
    assert.deepEqual(second.roots, { added: [], removed: [], changed: [] })
    assert.equal(second.docs[0].compatibility, '旧读取器忽略新增的可选字段。')

    const rulesPath = join(repo, 'rules.json')
    writeFileSync(rulesPath, JSON.stringify({
      title: 'synthetic table',
      entries: [{
        epoch: 2,
        firstTag: 'dsh-v0.2.0-alpha.1',
        kind: 'new required event',
        marker: "event.type === 'gamma/event'",
        impact: '旧读取器拒绝',
        evidence: ['docs/persistence-changes/2026-01-01-new-event.zh.md'],
        eventType: 'gamma/event',
        root: 'event:gamma/event',
      }],
    }))
    const reportPath = join(repo, 'report.md')
    const report = run([
      'report', '--dsh-repo', repo, '--rules', rulesPath, '--output', reportPath,
    ])
    assert.equal(report.status, 0, report.stderr)
    const markdown = readFileSync(reportPath, 'utf8')
    assert.match(markdown, /# synthetic table/u)
    assert.match(markdown, /\| 2 \| `dsh-v0\.2\.0-alpha\.1` \| new required event/u)
    assert.match(markdown, /\| `dsh-v0\.2\.0-alpha\.1` \| `gamma\/event` \|/u)
    assert.match(markdown, /2026-01-02-compatible\.zh\.md/u)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('dsh-format-history: find-event 返回最早包含事件的标签，缺失事件失败', () => {
  const repo = mkdtempSync(join(tmpdir(), 'dsh-format-history-find-'))
  try {
    git(repo, 'init')
    git(repo, 'config', 'tag.gpgSign', 'false')
    git(repo, 'config', 'commit.gpgsign', 'false')
    events(repo, ['alpha/event'])
    commit(repo, 'v1')
    git(repo, 'tag', 'dsh-v0.1.0')
    events(repo, ['alpha/event', 'beta/event'])
    commit(repo, 'v2')
    git(repo, 'tag', 'dsh-v0.2.0')

    const found = run(['find-event', 'beta/event', '--dsh-repo', repo, '--json'])
    assert.equal(found.status, 0, found.stderr)
    const parsed = JSON.parse(found.stdout)
    assert.equal(parsed.events['beta/event'].first, 'dsh-v0.2.0')
    assert.deepEqual(parsed.events['beta/event'].matches, ['dsh-v0.2.0'])

    const missing = run(['find-event', 'gamma/event', '--dsh-repo', repo])
    assert.notEqual(missing.status, 0)
    assert.match(missing.stdout, /gamma\/event -> \(not found in range\)/u)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('dsh-format-history: check 有变更时生成候选并推进状态，无变更时只更新时间与标签', () => {
  const repo = mkdtempSync(join(tmpdir(), 'dsh-format-history-check-'))
  try {
    git(repo, 'init')
    git(repo, 'config', 'tag.gpgSign', 'false')
    git(repo, 'config', 'commit.gpgsign', 'false')
    events(repo, ['base/event'])
    schema(repo, [{ key: 'event:base/event', kind: 'event', digest: 'b1' }])
    commit(repo, 'base')
    git(repo, 'tag', 'dsh-v0.2.1-rc.1')

    events(repo, ['base/event', 'team/mode'])
    schema(repo, [
      { key: 'event:base/event', kind: 'event', digest: 'b1' },
      { key: 'event:team/mode', kind: 'event', digest: 't1' },
    ])
    write(repo, 'docs/persistence-changes/2026-01-01-team-mode.zh.md', [
      '# team mode',
      '',
      '```yaml persistence-change',
      'schemaVersion: 1',
      'changes:',
      '  - root: "event:team/mode"',
      '    decision: same-version',
      '```',
      '',
      '<a id="compatibility"></a>',
      '## 兼容性',
      '',
      '旧读取器拒绝 team/mode 必需事件。',
      '',
    ].join('\n'))
    commit(repo, 'new event')
    git(repo, 'tag', 'dsh-v0.2.2-rc.2')

    const statePath = join(repo, 'state.json')
    const reportPath = join(repo, 'report.md')
    const candidatesPath = join(repo, 'candidates.json')
    const resultPath = join(repo, 'result.json')
    const rulesPath = join(repo, 'rules.json')
    writeFileSync(statePath, JSON.stringify({
      schemaVersion: 1,
      reportFromTag: 'dsh-v0.2.1-rc.1',
      lastScannedTag: 'dsh-v0.2.1-rc.1',
      lastCheckedAt: '2026-01-01T00:00:00.000Z',
    }))
    writeFileSync(rulesPath, JSON.stringify({
      schemaVersion: 1,
      title: 'test rules',
      baseline: { epoch: 1 },
      entries: [],
    }))

    const args = [
      'check', '--dsh-repo', repo, '--state', statePath, '--report', reportPath,
      '--candidates', candidatesPath, '--result', resultPath, '--rules', rulesPath,
    ]
    const first = run([...args, '--now', '2026-01-02T00:00:00.000Z'])
    assert.equal(first.status, 0, first.stderr)
    const firstResult = JSON.parse(readFileSync(resultPath, 'utf8'))
    assert.equal(firstResult.hasChanges, true)
    const candidates = JSON.parse(readFileSync(candidatesPath, 'utf8'))
    assert.equal(candidates.candidates.length, 1)
    assert.equal(candidates.candidates[0].eventType, 'team/mode')
    assert.equal(candidates.candidates[0].suggestedEpoch, 2)
    assert.equal(candidates.candidates[0].marker, "event.type === 'team/mode'")
    assert.deepEqual(candidates.candidates[0].evidence, ['docs/persistence-changes/2026-01-01-team-mode.zh.md'])
    assert.match(readFileSync(reportPath, 'utf8'), /team\/mode/u)
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).lastScannedTag, 'dsh-v0.2.2-rc.2')
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).lastCheckedAt, '2026-01-02T00:00:00.000Z')
    const firstReport = readFileSync(reportPath, 'utf8')
    const firstCandidates = readFileSync(candidatesPath, 'utf8')

    const second = run([...args, '--now', '2026-01-03T00:00:00.000Z'])
    assert.equal(second.status, 0, second.stderr)
    const secondResult = JSON.parse(readFileSync(resultPath, 'utf8'))
    assert.equal(secondResult.hasChanges, false)
    assert.deepEqual(secondResult.candidates, [])
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).lastCheckedAt, '2026-01-03T00:00:00.000Z')
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).lastScannedTag, 'dsh-v0.2.2-rc.2')
    assert.equal(readFileSync(reportPath, 'utf8'), firstReport)
    assert.equal(readFileSync(candidatesPath, 'utf8'), firstCandidates)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
