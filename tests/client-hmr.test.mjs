import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createClientChunkWatcher, stampClientEntry } from '../scripts/client-hmr.mjs'

test('客户端分块变化会 stamp 入口，供 DSH HMR 重算 immutable revision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-client-hmr-'))
  try {
    const entry = join(dir, 'index.js')
    const chunk = join(dir, 'client.bubble.js')
    writeFileSync(entry, '// entry\n')
    writeFileSync(chunk, '// chunk\n')
    const before = statSync(entry).mtimeMs
    const watcher = createClientChunkWatcher({ dir, intervalMs: 10_000 })
    assert.equal(watcher.poll(), false)
    writeFileSync(chunk, '// chunk changed\n')
    assert.equal(watcher.poll(), true)
    assert.ok(statSync(entry).mtimeMs > before)
    watcher.close()
    assert.equal(watcher.poll(), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('入口自身变化不重复 stamp；stamp 会向后推进 mtime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-client-hmr-'))
  try {
    const entry = join(dir, 'index.js')
    const chunk = join(dir, 'client.detail.js')
    writeFileSync(entry, '// entry\n')
    writeFileSync(chunk, '// detail\n')
    const watcher = createClientChunkWatcher({ dir, intervalMs: 10_000 })
    writeFileSync(entry, '// entry changed\n')
    assert.equal(watcher.poll(), false)
    const before = statSync(entry).mtimeMs
    const old = new Date(before - 50)
    utimesSync(entry, old, old)
    const after = stampClientEntry(entry)
    assert.ok(typeof after === 'number')
    assert.ok(after > old.getTime())
    watcher.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
