import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'

const CLIENT_DIR = fileURLToPath(new URL('../client/', import.meta.url))

/** 读取并解析一个客户端脚本在模拟加载器里的登记。 */
function registrations() {
  const found = { entry: null, chunks: new Map() }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(config) {
          if (config.chunk !== undefined) found.chunks.set(config.chunk, config)
          else found.entry = config
        },
      },
    },
  }
  vm.createContext(sandbox)
  const files = readdirSync(CLIENT_DIR).filter(name => name.endsWith('.js')).sort()
  for (const file of files) {
    vm.runInContext(readFileSync(`${CLIENT_DIR}${file}`, 'utf8'), sandbox, { filename: file })
  }
  return { ...found, files }
}

test('客户端分块：入口 deps 覆盖全部同目录分块，每个分块单独登记且不依赖旧宿主没有的同步 require', () => {
  const { entry, chunks, files } = registrations()
  assert.ok(entry)
  const chunkFiles = files.filter(name => name !== 'index.js')
  assert.deepEqual([...entry.deps].sort(), chunkFiles.map(name => `./${name}`).sort())
  assert.deepEqual([...chunks.keys()].sort(), chunkFiles)
  for (const [file, config] of chunks) {
    assert.equal(config.id, 'dsh-session-cloudsync')
    assert.equal(config.chunk, file)
    assert.equal(typeof config.factory, 'function')
    assert.equal('deps' in config, false, `${file} should not require sibling deps before factory runs`)
    const exports = config.factory(() => { throw new Error('factory must not require siblings directly') })
    assert.equal(typeof exports.create, 'function')
    const source = readFileSync(`${CLIENT_DIR}${file}`, 'utf8')
    assert.equal(/require\(\s*['"]\.\/client\./.test(source), false, `${file} must not synchronously require a sibling chunk`)
    assert.ok(source.split('\n').length < 1500, `${file} exceeds the 1500-line target`)
  }
  assert.ok(readFileSync(`${CLIENT_DIR}index.js`, 'utf8').split('\n').length < 1500)
})
