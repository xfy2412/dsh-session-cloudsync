import assert from 'node:assert/strict'
import vm from 'node:vm'
import { test } from 'node:test'
import { installClientLoader } from './helpers/client-loader.mjs'

const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (value) => [value, () => {}],
}

function makeContext() {
  const registered = []
  const ctx = {
    slots: {
      inject(_name, fn) {
        const result = fn()
        if (result && typeof result[Symbol.iterator] === 'function') {
          for (const _entry of result) { /* consume registration */ }
        }
      },
      register(config, component) {
        registered.push({ config, component })
        return () => {}
      },
    },
  }
  return { ctx, registered }
}

async function runClient(fetchImpl) {
  const sandbox = { console, fetch: fetchImpl }
  vm.createContext(sandbox)
  const loader = installClientLoader(sandbox, { react: React })
  const { ctx, registered } = makeContext()
  await loader.apply(ctx)
  return { loader, registered }
}

test('客户端闸门：不兼容时只加载说明分块，不加载任何业务分块', async () => {
  const fetchCalls = []
  const { loader, registered } = await runClient(async (url) => {
    fetchCalls.push(String(url))
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        value: {
          schemaVersion: 1, compatible: false, reason: 'below-minimum',
          pluginVersion: '0.2.0', dshVersion: '0.3.0-rc.5',
          supportedRange: '>=0.4.0-alpha.1 <0.5.0-0',
        },
      }),
    }
  })

  assert.deepEqual(fetchCalls, ['/api/session-cloudsync/compatibility'])
  assert.deepEqual(loader.requests.map((item) => item.spec), ['./client.gate.js', 'react'])
  assert.deepEqual([...loader.evaluatedChunks], ['client.gate.js'])
  assert.equal(registered.length, 2)
  const overlay = registered.find((entry) => entry.config.name === 'shell.overlay')
  const settings = registered.find((entry) => entry.config.name === 'plugins.bundle.config')
  assert.equal(overlay.config.id, 'session-cloudsync-compatibility-gate')
  assert.match(overlay.component.name, /GateOverlay/u)
  assert.equal(settings.config.key, 'dsh-session-cloudsync')
  assert.match(settings.component.name, /GateSettings/u)
})

test('客户端闸门：兼容性接口失败时按未知处理并停用业务分块', async () => {
  const { loader, registered } = await runClient(async () => { throw new Error('offline') })
  assert.deepEqual(loader.requests.map((item) => item.spec), ['./client.gate.js', 'react'])
  assert.deepEqual([...loader.evaluatedChunks], ['client.gate.js'])
  assert.equal(registered.length, 2)
})
