#!/usr/bin/env node
/**
 * Compare persisted Session compatibility data across a DSH git checkout.
 *
 * This is a read-only research tool. It reads files with `git show <ref>:<path>`
 * and never checks out refs or changes the DSH repository.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const DEFAULT_DSH_REPO = resolve(REPO_ROOT, '..', 'deepseek-harness')
const EVENT_TYPES_PATH = 'packages/core/session/src/known-event-types.ts'
const SCHEMA_PATH = 'docs/persistence-schema.json'
const PERSISTENCE_CHANGES_DIR = 'docs/persistence-changes'

function usage() {
  return [
    'Usage:',
    '  node scripts/dsh-format-history.mjs scan [options]',
    '  node scripts/dsh-format-history.mjs find-event <event-type>... [options]',
    '  node scripts/dsh-format-history.mjs report [options]',
    '  node scripts/dsh-format-history.mjs check [options]',
    '',
    'Options:',
    '  --dsh-repo <path>     DSH git checkout (default: ../deepseek-harness; env DSH_SOURCE_REPO)',
    '  --tag-pattern <glob>  DSH tags to inspect (default: dsh-v*)',
    '  --from <tag>          First tag in the inspected range (inclusive)',
    '  --to <tag>            Last tag in the inspected range (inclusive)',
    '  --docs                scan: include added persistence-change documents',
    '  --compat              scan: include compatibility excerpts for added documents',
    '  --rules <path>        report/check: breaking-change rules (default: scripts/dsh-breaking-rules.json)',
    '  --output <path>       report: write Markdown here instead of stdout',
    '  --state <path>        check: scan state file (default: scripts/dsh-upstream-state.json)',
    '  --report <path>       check: generated report path',
    '  --candidates <path>   check: generated candidate rules path',
    '  --result <path>       check: write JSON result here',
    '  --pr-body <path>      check: write PR/commit summary Markdown here',
    '  --now <iso-time>      check: override the scan time (tests/reproducibility)',
    '  --json                Machine-readable output',
    '  --help                Show this help',
    '',
    'scan compares consecutive tags for:',
    '  - event additions/removals in KNOWN_SESSION_EVENT_TYPES',
    '  - changed roots in docs/persistence-schema.json',
    '  - optionally added docs/persistence-changes/*.zh.md',
    '',
    'report writes the generated Markdown breaking-change table. It verifies every',
    'curated rule evidence document and event/root at its first tag.',
    '',
    'check compares the current DSH tags with the last scanned tag in the state',
    'file. With changes it regenerates the report and candidate rules; without',
    'changes it only advances the scan time/tag state. It never commits or opens',
    'a PR by itself.',
  ].join('\n')
}

function parseCli(argv) {
  const options = {
    dshRepo: process.env.DSH_SOURCE_REPO || DEFAULT_DSH_REPO,
    tagPattern: 'dsh-v*',
    json: false,
    docs: false,
    compat: false,
    help: false,
  }
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') {
      options.help = true
      continue
    }
    if (argument === '--json') {
      options.json = true
      continue
    }
    if (argument === '--docs') {
      options.docs = true
      continue
    }
    if (argument === '--compat') {
      options.compat = true
      options.docs = true
      continue
    }
    if (argument === '--dsh-repo' || argument === '--tag-pattern' || argument === '--from' || argument === '--to'
      || argument === '--rules' || argument === '--output' || argument === '--state' || argument === '--report'
      || argument === '--candidates' || argument === '--result' || argument === '--pr-body' || argument === '--now') {
      const value = argv[index + 1]
      if (value === undefined || value === '') throw new Error(`missing value for ${argument}`)
      index += 1
      if (argument === '--dsh-repo') options.dshRepo = resolve(value)
      else if (argument === '--tag-pattern') options.tagPattern = value
      else if (argument === '--rules') options.rules = resolve(value)
      else if (argument === '--output') options.output = resolve(value)
      else if (argument === '--state') options.state = resolve(value)
      else if (argument === '--report') options.report = resolve(value)
      else if (argument === '--candidates') options.candidates = resolve(value)
      else if (argument === '--result') options.result = resolve(value)
      else if (argument === '--pr-body') options.prBody = resolve(value)
      else if (argument === '--now') options.now = value
      else options[argument.slice(2)] = value
      continue
    }
    if (argument.startsWith('-')) throw new Error(`unknown option: ${argument}`)
    positionals.push(argument)
  }
  return { command: positionals.shift() || 'scan', args: positionals, options }
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function readAtRef(repo, ref, path) {
  try {
    return git(repo, ['show', `${ref}:${path}`])
  } catch {
    return undefined
  }
}

function ensureRepo(repo) {
  if (!existsSync(repo)) throw new Error(`DSH checkout not found: ${repo}`)
  const inside = git(repo, ['rev-parse', '--is-inside-work-tree']).trim()
  if (inside !== 'true') throw new Error(`not a git worktree: ${repo}`)
}

function listTags(repo, pattern) {
  return git(repo, ['tag', '--list', pattern, '--sort=version:refname'])
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort(compareTagNames)
}

function parseTagVersion(tag) {
  const match = /(?:^|[-_/])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(tag)
  if (match === null) return undefined
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function compareTagNames(a, b) {
  const left = parseTagVersion(a)
  const right = parseTagVersion(b)
  if (left === undefined || right === undefined) return a.localeCompare(b, undefined, { numeric: true })
  for (let index = 0; index < 3; index += 1) {
    if (left.core[index] !== right.core[index]) return left.core[index] - right.core[index]
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index += 1) {
    const x = left.prerelease[index]
    const y = right.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xn = /^\d+$/u.test(x)
    const yn = /^\d+$/u.test(y)
    if (xn && yn) return Number(x) - Number(y)
    if (xn) return -1
    if (yn) return 1
    const order = x.localeCompare(y, undefined, { numeric: true })
    if (order !== 0) return order
  }
  return 0
}

function selectTags(tags, options) {
  if (tags.length === 0) throw new Error(`no tags match ${options.tagPattern}`)
  const start = options.from === undefined ? 0 : tags.indexOf(options.from)
  if (start < 0) throw new Error(`--from tag not found in range: ${options.from}`)
  const end = options.to === undefined ? tags.length - 1 : tags.indexOf(options.to)
  if (end < 0) throw new Error(`--to tag not found in range: ${options.to}`)
  if (start > end) throw new Error(`--from is after --to: ${options.from} > ${options.to}`)
  return tags.slice(start, end + 1)
}

function parseEventTypes(repo, ref) {
  const text = readAtRef(repo, ref, EVENT_TYPES_PATH)
  if (text === undefined) return undefined
  const block = /KNOWN_SESSION_EVENT_TYPES[\s\S]*?new Set\(\[([\s\S]*?)\]\)/u.exec(text)
  if (block === null) return undefined
  return new Set(
    [...block[1].matchAll(/^\s*'([^']+)',?\s*$/gmu)].map((match) => match[1]),
  )
}

function parseRoots(repo, ref) {
  const text = readAtRef(repo, ref, SCHEMA_PATH)
  if (text === undefined) return undefined
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.roots)) return undefined
    const roots = new Map()
    for (const root of parsed.roots) {
      if (root === null || typeof root !== 'object') continue
      if (typeof root.key !== 'string' || typeof root.digest !== 'string') continue
      roots.set(root.key, { digest: root.digest, kind: typeof root.kind === 'string' ? root.kind : '' })
    }
    return roots.size === 0 ? undefined : roots
  } catch {
    return undefined
  }
}

function compareSets(before, after) {
  if (before === undefined || after === undefined) return undefined
  return {
    added: [...after].filter((item) => !before.has(item)).sort(),
    removed: [...before].filter((item) => !after.has(item)).sort(),
  }
}

function compareRoots(before, after) {
  if (before === undefined || after === undefined) return undefined
  const added = []
  const removed = []
  const changed = []
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(key)
    const b = after.get(key)
    if (a === undefined) added.push(key)
    else if (b === undefined) removed.push(key)
    else if (a.digest !== b.digest || a.kind !== b.kind) changed.push(key)
  }
  return { added, removed, changed }
}

function addedPersistenceDocs(repo, from, to) {
  const output = git(repo, ['diff', '--name-status', `${from}..${to}`, '--', PERSISTENCE_CHANGES_DIR])
  return output
    .split(/\r?\n/u)
    .map((line) => /^A\t(.+\.zh\.md)$/u.exec(line)?.[1])
    .filter(Boolean)
    .sort()
}

function compatibilityExcerpt(text) {
  if (text === undefined) return ''
  const section = /<a id="compatibility"><\/a>\s*## 兼容性\s*([\s\S]*?)(?=\n<a id=|\n## |$)/u.exec(text)
  const raw = section?.[1] ?? ''
  return raw.replace(/```[\s\S]*?```/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 500)
}

function scan(repo, options) {
  ensureRepo(repo)
  const allTags = listTags(repo, options.tagPattern)
  const tags = selectTags(allTags, options)
  if (tags.length < 2) throw new Error('scan needs at least two tags')
  const transitions = []
  let beforeEvents = parseEventTypes(repo, tags[0])
  let beforeRoots = parseRoots(repo, tags[0])
  for (let index = 1; index < tags.length; index += 1) {
    const from = tags[index - 1]
    const to = tags[index]
    const afterEvents = parseEventTypes(repo, to)
    const afterRoots = parseRoots(repo, to)
    const transition = {
      from,
      to,
      events: compareSets(beforeEvents, afterEvents),
      roots: compareRoots(beforeRoots, afterRoots),
      docs: undefined,
    }
    if (options.docs) {
      const docs = addedPersistenceDocs(repo, from, to)
      transition.docs = docs.map((file) => ({
        file,
        ...options.compat ? {
          compatibility: compatibilityExcerpt(readAtRef(repo, to, file)),
        } : {},
      }))
    }
    const changed = transition.events !== undefined
      && (transition.events.added.length > 0 || transition.events.removed.length > 0)
      || transition.roots !== undefined
      && (transition.roots.added.length > 0 || transition.roots.removed.length > 0 || transition.roots.changed.length > 0)
      || transition.docs !== undefined && transition.docs.length > 0
    if (changed) transitions.push(transition)
    beforeEvents = afterEvents
    beforeRoots = afterRoots
  }
  return { repo, tagPattern: options.tagPattern, inspected: tags, transitions }
}

function printScan(result, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }
  process.stdout.write(`inspected ${result.inspected.length} tags: ${result.inspected[0]} .. ${result.inspected.at(-1)}\n`)
  for (const transition of result.transitions) {
    process.stdout.write(`\n=== ${transition.from} -> ${transition.to} ===\n`)
    if (transition.events === undefined) {
      process.stdout.write('events: unavailable\n')
    } else {
      if (transition.events.added.length > 0) process.stdout.write(`events + ${transition.events.added.join(', ')}\n`)
      if (transition.events.removed.length > 0) process.stdout.write(`events - ${transition.events.removed.join(', ')}\n`)
    }
    if (transition.roots === undefined) {
      process.stdout.write('schema roots: unavailable\n')
    } else {
      if (transition.roots.added.length > 0) process.stdout.write(`schema roots + ${transition.roots.added.join(', ')}\n`)
      if (transition.roots.removed.length > 0) process.stdout.write(`schema roots - ${transition.roots.removed.join(', ')}\n`)
      if (transition.roots.changed.length > 0) process.stdout.write(`schema roots ~ ${transition.roots.changed.join(', ')}\n`)
    }
    if (transition.docs !== undefined && transition.docs.length > 0) {
      process.stdout.write('persistence-change docs added:\n')
      for (const doc of transition.docs) {
        process.stdout.write(`  - ${doc.file}\n`)
        if (doc.compatibility) process.stdout.write(`    ${doc.compatibility}\n`)
      }
    }
  }
  if (result.transitions.length === 0) process.stdout.write('\nno schema/event/document changes in range\n')
}

function findEvents(repo, options, events) {
  ensureRepo(repo)
  const tags = selectTags(listTags(repo, options.tagPattern), options)
  const results = {}
  for (const event of events) {
    const matches = tags.filter((tag) => parseEventTypes(repo, tag)?.has(event))
    results[event] = { first: matches[0] ?? null, matches }
  }
  return { repo, tagPattern: options.tagPattern, inspected: tags, events: results }
}

function printFind(result, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }
  for (const [event, found] of Object.entries(result.events)) {
    process.stdout.write(`${event} -> ${found.first ?? '(not found in range)'}\n`)
    if (found.matches.length > 0) {
      process.stdout.write(`  ${found.matches.length} tag(s): ${found.matches[0]} .. ${found.matches.at(-1)}\n`)
    }
  }
}

function parseSessionFormatVersion(repo, ref) {
  const text = readAtRef(repo, ref, 'packages/core/session/src/types.ts')
  if (text === undefined) return undefined
  return /SESSION_FORMAT_VERSION\s*=\s*(\d+)/u.exec(text)?.[1]
}

function markdownCell(value) {
  return String(value).replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ').trim()
}

function shortText(value, limit = 220) {
  const text = String(value ?? '').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function loadRules(options) {
  const rulesPath = options.rules ?? resolve(SCRIPT_DIR, 'dsh-breaking-rules.json')
  const parsed = JSON.parse(readFileSync(rulesPath, 'utf8'))
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
    throw new Error(`invalid breaking-change rules: ${rulesPath}`)
  }
  return { rulesPath, rules: parsed }
}

function verifyReportRules(repo, result, rules) {
  const evidence = new Set()
  for (const entry of rules.entries) {
    if (!Number.isSafeInteger(entry.epoch) || entry.epoch < 2) {
      throw new Error(`rule has invalid epoch: ${JSON.stringify(entry)}`)
    }
    if (!result.inspected.includes(entry.firstTag)) {
      throw new Error(`rule firstTag is outside inspected range: ${entry.firstTag}`)
    }
    if (!Array.isArray(entry.evidence) || entry.evidence.length === 0) {
      throw new Error(`rule needs evidence: ${entry.firstTag} ${entry.marker}`)
    }
    for (const file of entry.evidence) {
      if (readAtRef(repo, entry.firstTag, file) === undefined) {
        throw new Error(`rule evidence not found at ${entry.firstTag}: ${file}`)
      }
      evidence.add(file)
    }
    if (entry.eventType !== undefined && parseEventTypes(repo, entry.firstTag)?.has(entry.eventType) !== true) {
      throw new Error(`rule event not found at ${entry.firstTag}: ${entry.eventType}`)
    }
    if (entry.root !== undefined && parseRoots(repo, entry.firstTag)?.has(entry.root) !== true) {
      throw new Error(`rule root not found at ${entry.firstTag}: ${entry.root}`)
    }
  }
  return evidence
}

function buildMarkdownReport(result, rules, options = {}) {
  const evidence = new Set(rules.entries.flatMap((entry) => entry.evidence))
  const lines = [
    '<!-- 本文件由 scripts/dsh-format-history.mjs report 自动生成；请改规则/脚本后重新生成，勿手工编辑。 -->',
    `# ${rules.title ?? 'DSH 破坏性会话变更新增表'}`,
    '',
    `检查范围：\`${result.inspected[0]}\` → \`${result.inspected.at(-1)}\`（共 ${result.inspected.length} 个标签，按 SemVer 排序）。`,
    '',
    '说明：兼容代按**实际会话内容**判定，不按 DSH 版本号或插件版本号授予；下表的 DSH 标签只说明该标记最早在哪个发布中出现。没有命中标记的会话仍是最低兼容代；扫描器遇到未知且非 `ignorable` 的必需事件必须 fail-closed。',
    '',
    '## 需要提升兼容代的会话变更',
    '',
    '| 兼容代 | 最早出现标签 | 变更类型 | 会话扫描标记 | 对旧读取器的影响 | 证据 |',
    '|---:|---|---|---|---|---|',
  ]
  for (const entry of [...rules.entries].sort((a, b) => a.epoch - b.epoch
    || result.inspected.indexOf(a.firstTag) - result.inspected.indexOf(b.firstTag)
    || String(a.marker).localeCompare(String(b.marker)))) {
    const docs = entry.evidence.map((file) => `\`${file.split('/').at(-1)}\``).join('<br>')
    lines.push(`| ${entry.epoch} | \`${entry.firstTag}\` | ${markdownCell(entry.kind)} | ${markdownCell(entry.marker)} | ${markdownCell(entry.impact)} | ${docs} |`)
  }
  if (rules.notes !== undefined && rules.notes.length > 0) {
    lines.push('', '### 备注', '')
    for (const note of rules.notes) lines.push(`- ${note}`)
  }

  const addedEvents = result.transitions.filter((transition) => transition.events?.added.length > 0)
  lines.push('', '## 已知事件类型新增（自动检出）', '')
  if (addedEvents.length === 0) {
    lines.push('本范围内没有已知事件类型新增。')
  } else {
    lines.push('| 最早出现标签 | 新增事件类型 |', '|---|---|')
    for (const transition of addedEvents) {
      lines.push(`| \`${transition.to}\` | ${transition.events.added.map((event) => `\`${event}\``).join(', ')} |`)
    }
  }
  lines.push('', '> 注意：已知事件词汇表只覆盖顶层事件 type；事件载荷版本、字段语义、SessionHeader 值变化不会出现在此表，必须结合下方持久化变更文档与 `persistence-schema.json` 根差异核对。')

  const remainingDocs = result.transitions.flatMap((transition) => (transition.docs ?? [])
    .filter((doc) => !evidence.has(doc.file))
    .map((doc) => ({ ...doc, at: transition.to })))
  if (remainingDocs.length > 0) {
    lines.push('', '## 其他持久化变更文档（未列入上表的自动摘录）', '')
    lines.push('| 最早出现标签 | 文档 | 兼容性摘要（自动截取） |', '|---|---|---|')
    for (const doc of remainingDocs) {
      lines.push(`| \`${doc.at}\` | \`${doc.file.split('/').at(-1)}\` | ${markdownCell(shortText(doc.compatibility))} |`)
    }
    lines.push('', '> 摘录仅用于复核；上表未列入的文档不代表已自动判定为兼容，需阅读原文档。')
  }

  lines.push(
    '',
    '## 复核方式',
    '',
    '```powershell',
    `node scripts/dsh-format-history.mjs scan --dsh-repo ${options.repoArg ?? '../deepseek-harness'} --from ${result.inspected[0]} --to ${result.inspected.at(-1)} --docs --compat`,
    `node scripts/dsh-format-history.mjs find-event team/mode action-cards/decision workspace-root/change environment/change --dsh-repo ${options.repoArg ?? '../deepseek-harness'} --from ${result.inspected[0]} --to ${result.inspected.at(-1)}`,
    '```',
    '',
  )
  return lines.join('\n')
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${label} ${path}: ${error.message}`)
  }
}

function writeText(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

function writeJson(path, value) {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`)
}

function declaredEventRoots(repo, ref, file) {
  const text = readAtRef(repo, ref, file)
  if (text === undefined) return []
  const block = /```yaml persistence-change\s*\n([\s\S]*?)```/u.exec(text)
  const declaration = block?.[1] ?? text
  return [...declaration.matchAll(/root:\s*["']?event:([A-Za-z0-9/_-]+)["']?/gu)].map((match) => match[1])
}

function maxKnownEpoch(rules) {
  let max = Number.isSafeInteger(rules.baseline?.epoch) ? rules.baseline.epoch : 1
  for (const entry of rules.entries) {
    if (Number.isSafeInteger(entry.epoch)) max = Math.max(max, entry.epoch)
  }
  return max
}

function buildCandidates(repo, scanResult, newTransitions, rules, state, checkedAt, latestTag) {
  const coveredEvents = new Set(rules.entries.map((entry) => entry.eventType).filter(Boolean))
  const baseEpoch = maxKnownEpoch(rules)
  const candidates = []
  const reviewItems = []
  let offset = 0
  for (const transition of newTransitions) {
    offset += 1
    const suggestedEpoch = baseEpoch + offset
    const addedEvents = transition.events?.added ?? []
    const docs = (transition.docs ?? []).map((doc) => ({
      ...doc,
      declaredEvents: declaredEventRoots(repo, transition.to, doc.file),
    }))
    for (const eventType of addedEvents) {
      if (coveredEvents.has(eventType)) continue
      const declared = docs.filter((doc) => doc.declaredEvents.includes(eventType))
      const fallback = docs.filter((doc) => {
        if (declared.length > 0) return false
        const text = readAtRef(repo, transition.to, doc.file) ?? ''
        return text.includes(`event:${eventType}`)
      })
      const evidenceDocs = declared.length > 0 ? declared : fallback
      const evidence = evidenceDocs.map((doc) => doc.file)
      const excerpt = evidenceDocs.find((doc) => (doc.compatibility ?? '') !== '')?.compatibility ?? ''
      candidates.push({
        status: 'candidate',
        firstTag: transition.to,
        suggestedEpoch,
        kind: '必读事件新增（候选，待确认）',
        marker: `event.type === '${eventType}'`,
        impact: excerpt === ''
          ? '待确认：请阅读证据文档并填写旧读取器影响。'
          : `待确认。兼容性摘要：${shortText(excerpt, 240)}`,
        evidence,
        eventType,
        root: `event:${eventType}`,
      })
    }
    reviewItems.push({
      firstTag: transition.to,
      suggestedEpoch,
      eventsAdded: addedEvents,
      rootsAdded: transition.roots?.added ?? [],
      rootsRemoved: transition.roots?.removed ?? [],
      rootsChanged: transition.roots?.changed ?? [],
      documents: (transition.docs ?? []).map((doc) => ({
        file: doc.file,
        compatibility: doc.compatibility ?? '',
      })),
    })
  }
  return {
    schemaVersion: 1,
    status: 'candidate',
    generatedFor: {
      from: state.lastScannedTag,
      to: latestTag,
      checkedAt,
    },
    candidateEpochBase: baseEpoch + 1,
    candidates,
    reviewItems,
  }
}

function checkSummary(result, candidates) {
  const lines = [
    `## DSH 上游格式巡检`,
    '',
    `- 检查范围：\`${result.from}\` → \`${result.to}\``,
    `- 检查时间：\`${result.checkedAt}\``,
    `- 新规则候选：${candidates.candidates.length} 条；待审核变更组：${candidates.reviewItems.length} 组`,
    '',
  ]
  if (!result.hasChanges) {
    lines.push('没有检测到 DSH 会话格式/文档变化；无需更新报告或候选规则。', '')
    return lines.join('\n')
  }
  if (candidates.candidates.length > 0) {
    lines.push('### 自动候选', '')
    for (const candidate of candidates.candidates) {
      lines.push(`- \`${candidate.marker}\` → 建议 epoch ${candidate.suggestedEpoch}，证据：${candidate.evidence.map((file) => `\`${file.split('/').at(-1)}\``).join('、') || '待补'}`)
    }
    lines.push('')
  }
  lines.push(
    '### 请审核',
    '',
    '- 查看生成的 `docs/plans/DSH-BREAKING-SESSION-CHANGES.md` 和 `scripts/dsh-breaking-candidates.json`。',
    '- 将确认的规则合入 `scripts/dsh-breaking-rules.json`，修正 epoch/marker/impact 后重新生成报告。',
    '- 候选文件只用于审核，不是生效规则；确认完成后可删除或清空。',
    '',
    '> 本 PR 由 DSH 上游标签巡检自动生成；在合并前请确认兼容代影响。',
    '',
  )
  return lines.join('\n')
}

function checkUpstream(options) {
  const repo = options.dshRepo
  ensureRepo(repo)
  const statePath = options.state ?? resolve(SCRIPT_DIR, 'dsh-upstream-state.json')
  const reportPath = options.report ?? resolve(REPO_ROOT, 'docs/plans/DSH-BREAKING-SESSION-CHANGES.md')
  const candidatesPath = options.candidates ?? resolve(SCRIPT_DIR, 'dsh-breaking-candidates.json')
  const state = readJson(statePath, 'upstream state')
  if (state === null || typeof state !== 'object'
    || typeof state.reportFromTag !== 'string' || typeof state.lastScannedTag !== 'string') {
    throw new Error(`invalid upstream state: ${statePath}`)
  }
  const checkedAtRaw = options.now ?? new Date().toISOString()
  const checkedAtMs = Date.parse(checkedAtRaw)
  if (!Number.isFinite(checkedAtMs)) throw new Error(`invalid --now timestamp: ${checkedAtRaw}`)
  const checkedAt = new Date(checkedAtMs).toISOString()

  const allTags = listTags(repo, options.tagPattern)
  const latestTag = allTags.at(-1)
  if (!allTags.includes(state.reportFromTag)) throw new Error(`state.reportFromTag not found: ${state.reportFromTag}`)
  if (!allTags.includes(state.lastScannedTag)) throw new Error(`state.lastScannedTag not found: ${state.lastScannedTag}`)
  if (state.lastScannedTag === undefined || latestTag === undefined) throw new Error('no tags available')

  const { rules } = loadRules(options)
  const result = scan(repo, {
    ...options,
    from: state.reportFromTag,
    to: latestTag,
    docs: true,
    compat: true,
  })
  verifyReportRules(repo, result, rules)
  const baselineIndex = result.inspected.indexOf(state.lastScannedTag)
  const newTransitions = result.transitions.filter((transition) => result.inspected.indexOf(transition.to) > baselineIndex)
  const hasChanges = newTransitions.length > 0
  let candidates
  let reportMarkdown
  if (hasChanges) {
    candidates = buildCandidates(repo, result, newTransitions, rules, state, checkedAt, latestTag)
    const repoArg = (relative(process.cwd(), options.dshRepo) || '.').replace(/\\/gu, '/')
    reportMarkdown = buildMarkdownReport(result, rules, { repoArg })
    writeText(reportPath, reportMarkdown)
    writeJson(candidatesPath, candidates)
  } else {
    candidates = {
      schemaVersion: 1,
      status: 'candidate',
      generatedFor: { from: state.lastScannedTag, to: latestTag, checkedAt },
      candidateEpochBase: maxKnownEpoch(rules) + 1,
      candidates: [],
      reviewItems: [],
    }
  }
  const nextState = {
    schemaVersion: 1,
    reportFromTag: state.reportFromTag,
    lastScannedTag: latestTag,
    lastCheckedAt: checkedAt,
  }
  writeJson(statePath, nextState)
  const output = {
    hasChanges,
    from: state.lastScannedTag,
    to: latestTag,
    checkedAt,
    reportPath,
    candidatesPath,
    statePath,
    newTransitions,
    candidates: candidates.candidates,
    reviewItems: candidates.reviewItems,
  }
  output.summaryMarkdown = checkSummary(output, candidates)
  if (options.result !== undefined) writeJson(options.result, output)
  if (options.prBody !== undefined) writeText(options.prBody, output.summaryMarkdown)
  return output
}

async function main() {
  const { command, args, options } = parseCli(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }
  if (command === 'scan') {
    if (args.length > 0) throw new Error(`unexpected scan arguments: ${args.join(' ')}`)
    const result = scan(options.dshRepo, options)
    printScan(result, options.json)
    return
  }
  if (command === 'find-event') {
    if (args.length === 0) throw new Error('find-event needs at least one event type')
    const result = findEvents(options.dshRepo, options, args)
    printFind(result, options.json)
    if (Object.values(result.events).some((entry) => entry.first === null)) process.exitCode = 1
    return
  }
  if (command === 'report') {
    if (args.length > 0) throw new Error(`unexpected report arguments: ${args.join(' ')}`)
    const result = scan(options.dshRepo, { ...options, docs: true, compat: true })
    const { rules } = loadRules(options)
    verifyReportRules(options.dshRepo, result, rules)
    const repoArg = (relative(process.cwd(), options.dshRepo) || '.').replace(/\\/gu, '/')
    const markdown = buildMarkdownReport(result, rules, { repoArg })
    if (options.output === undefined) process.stdout.write(markdown)
    else {
      mkdirSync(dirname(options.output), { recursive: true })
      writeFileSync(options.output, markdown, 'utf8')
    }
    return
  }
  if (command === 'check') {
    if (args.length > 0) throw new Error(`unexpected check arguments: ${args.join(' ')}`)
    const result = checkUpstream(options)
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    else process.stdout.write(result.summaryMarkdown ?? '')
    return
  }
  throw new Error(`unknown command: ${command}\n\n${usage()}`)
}

await main().catch((error) => {
  process.stderr.write(`dsh-format-history: ${error.message}\n`)
  process.exitCode = 1
})
