import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  DEFAULT_TOOLCHAIN_COMMANDS,
  DeviceIdentityCache,
  LocalEnvironment,
  detectDshVersion,
  sanitizeAuthoredToolchain,
  resolveToolchainCommands,
  toolchainOverridesForCommands,
  toolchainOverridesFromLegacy,
} from '../src/device-info.ts'

/** 造一个返回固定 JSON 的假 fetch。 */
function fakeFetch(payload, status = 200) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    }
  }
  impl.calls = calls
  return impl
}

/** 造一个按命令返回输出的假 shell。 */
function fakeShell(handler) {
  const commands = []
  const requests = []
  return {
    commands,
    requests,
    resolve(request) {
      commands.push(request.command)
      requests.push(request)
      return request
    },
    async execute(spec) {
      return { result: async () => handler(spec.command, spec) }
    },
  }
}

/** 造一份本地环境依赖。 */
function environmentOf(overrides = {}) {
  let clock = 1_000
  return {
    advance(ms) { clock += ms },
    options: {
      identity: () => ({ deviceId: 'device-1', name: 'workstation' }),
      shell: () => undefined,
      workspaces: () => [{ path: 'D:\\work\\app', label: 'app' }],
      commands: () => ['node', 'git'],
      dshVersion: () => '0.2.2-rc.1',
      dshProfile: () => 'web',
      now: () => clock,
      ...overrides,
    },
  }
}

test('工具链配置：旧默认白名单自动获得新增默认项', () => {
  const resolved = resolveToolchainCommands({
    legacy: ['node', 'npm', 'pnpm', 'git', 'python', 'uv'],
  })
  assert.deepEqual(resolved.commands, [...DEFAULT_TOOLCHAIN_COMMANDS])
  assert.deepEqual(resolved.added, [])
  assert.deepEqual(resolved.removed, [])
})

test('工具链配置：旧自定义列表保留新增和删除意图，并补入未来默认项', () => {
  const legacy = ['node', 'npm', 'git', 'python', 'dotnet', 'java', 'zig']
  const overrides = toolchainOverridesFromLegacy(legacy)
  assert.deepEqual(overrides.added, ['zig'])
  assert.deepEqual(overrides.removed, ['pnpm', 'uv'])
  const resolved = resolveToolchainCommands({ legacy })
  assert.ok(resolved.commands.includes('zig'))
  assert.ok(!resolved.commands.includes('pnpm'))
  assert.ok(!resolved.commands.includes('uv'))
  assert.ok(resolved.commands.includes('javac'))
  assert.ok(resolved.commands.includes('cmake'))
})

test('工具链配置：新覆盖字段优先并清理默认/移除冲突', () => {
  const resolved = resolveToolchainCommands({
    legacy: ['node'],
    added: ['zig', 'javac', 'zig'],
    removed: ['uv', 'not-a-default'],
  })
  assert.deepEqual(resolved.added, ['zig'])
  assert.deepEqual(resolved.removed, ['uv'])
  assert.ok(resolved.commands.includes('javac'))
  assert.ok(resolved.commands.includes('zig'))
  assert.ok(!resolved.commands.includes('uv'))
})

test('工具链配置：完整命令列表可换算成增删覆盖', () => {
  const overrides = toolchainOverridesForCommands(['node', 'zig'])
  assert.deepEqual(overrides.added, ['zig'])
  assert.ok(overrides.removed.includes('g++'))
  assert.ok(!overrides.removed.includes('node'))
  const resolved = resolveToolchainCommands({ added: overrides.added, removed: overrides.removed })
  assert.deepEqual(resolved.commands, ['node', 'zig'])
})

test('默认工具链：包含本机常见的其他语言工具链，并允许 g++ 这类命令名', () => {
  for (const name of ['dotnet', 'java', 'javac', 'mvn', 'go', 'rustc', 'cargo', 'gcc', 'g++', 'cmake']) {
    assert.ok(DEFAULT_TOOLCHAIN_COMMANDS.includes(name), `默认工具链包含 ${name}`)
  }
  assert.deepEqual(
    sanitizeAuthoredToolchain([{ name: 'g++', path: 'C:/mingw/bin/g++.exe' }]).map((entry) => entry.name),
    ['g++'],
  )
})

test('工具链：Go 使用 version 子命令，Java 使用 -version，g++ 名字可安全解析版本', async () => {
  const shell = fakeShell((command) => {
    if (command === 'go version') return { stdout: 'go version go1.27.1 windows/amd64\n' }
    if (command === 'java -version') return { exitCode: 0, stderr: 'openjdk version "25.0.3"\n' }
    if (command === 'g++ --version') return { stdout: 'g++ 15.2.0\n' }
    if (command.includes('Get-Command') || command.startsWith('command -v')) {
      return { stdout: '/usr/bin/tool\n' }
    }
    return { exitCode: 1, stderr: `unexpected command: ${command}` }
  })
  const { options } = environmentOf({ shell: () => shell, commands: () => ['go', 'java', 'g++'] })
  const facts = await new LocalEnvironment(options).facts()
  assert.ok(shell.commands.includes('go version'))
  assert.ok(shell.commands.includes('java -version'))
  assert.ok(shell.commands.includes('g++ --version'))
  assert.deepEqual(facts.toolchain.map((tool) => tool.name), ['go', 'java', 'g++'])
  assert.equal(facts.toolchain[0].version, 'go1.27.1 windows/amd64')
  assert.equal(facts.toolchain[1].version, 'openjdk version "25.0.3"')
  assert.equal(facts.toolchain[2].version, '15.2.0')
})

test('设备身份：配置名优先，服务端 label 兜底；无 TTL，只有 token 变化使缓存失效', async () => {
  let clock = 0
  let token = 'token-a'
  let deviceName = ''
  const fetchImpl = fakeFetch({ value: { role: 'device', device: { deviceId: 'device-1', label: 'server-name', color: '#5b88ff' } } })
  const cache = new DeviceIdentityCache(() => ({
    serverUrl: 'http://127.0.0.1:8787',
    token,
    deviceName,
    fetch: fetchImpl,
  }), { warn() {} }, () => clock)
  assert.equal(cache.snapshot(), undefined)
  assert.deepEqual(await cache.refresh(), { deviceId: 'device-1', name: 'server-name', color: '#5b88ff' })
  assert.deepEqual(cache.snapshot(), { deviceId: 'device-1', name: 'server-name', color: '#5b88ff' })
  assert.match(fetchImpl.calls[0].url, /\/v2\/me$/u)
  assert.equal(fetchImpl.calls[0].init.headers.authorization, 'Bearer token-a')

  clock = 11 * 60 * 1000
  assert.deepEqual(cache.snapshot(), { deviceId: 'device-1', name: 'server-name', color: '#5b88ff' }, '超过旧 TTL 仍有效')
  assert.deepEqual(await cache.refresh(), { deviceId: 'device-1', name: 'server-name', color: '#5b88ff' })
  assert.equal(fetchImpl.calls.length, 1, '有效缓存不会按时间重新请求')

  deviceName = 'custom-name'
  assert.deepEqual(await cache.refresh(), { deviceId: 'device-1', name: 'custom-name', color: '#5b88ff' })
  assert.equal(fetchImpl.calls.length, 1, '改名只改展示，不需要重新请求')

  token = 'token-b'
  assert.equal(cache.snapshot(), undefined, 'token 变了旧身份作废')
  await cache.refresh()
  assert.equal(fetchImpl.calls.length, 2, '首次与换 token 各请求一次；改名不需要重新请求')
  assert.equal(fetchImpl.calls[1].init.headers.authorization, 'Bearer token-b')
})

test('设备身份：失效后 refresh 失败不缓存，并遵守重试退避', async () => {
  let clock = 0
  let fail = false
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    if (fail) throw new Error('offline')
    return { ok: true, status: 200, json: async () => ({ value: { role: 'device', device: { deviceId: 'd', label: 'n' } } }) }
  }
  const cache = new DeviceIdentityCache(() => ({
    serverUrl: 'http://127.0.0.1:8787', token: 't', deviceName: '', fetch: fetchImpl,
  }), { warn() {} }, () => clock)
  await cache.refresh()
  assert.deepEqual(cache.snapshot(), { deviceId: 'd', name: 'n' })
  fail = true
  cache.invalidate()
  assert.equal(await cache.refresh(), undefined)
  assert.equal(cache.snapshot(), undefined, '失效后失败不能保留旧值')
  assert.equal(calls, 2)
  fail = false
  clock += 30_000
  assert.equal(await cache.refresh(), undefined)
  assert.equal(calls, 2, '失败后 60s 内不重试')
  clock += 31_000
  assert.deepEqual(await cache.refresh(), { deviceId: 'd', name: 'n' })
  assert.equal(calls, 3)
})

test('设备身份：并发 refresh 共用一次 /v2/me 请求', async () => {
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const fetchImpl = async () => {
    calls += 1
    await gate
    return { ok: true, status: 200, json: async () => ({ value: { role: 'device', device: { deviceId: 'd', label: 'n' } } }) }
  }
  const cache = new DeviceIdentityCache(() => ({
    serverUrl: 'http://127.0.0.1:8787', token: 't', deviceName: '', fetch: fetchImpl,
  }), { warn() {} })
  const first = cache.refresh()
  const second = cache.refresh()
  release()
  const [left, right] = await Promise.all([first, second])
  assert.deepEqual(left, { deviceId: 'd', name: 'n' })
  assert.deepEqual(right, left)
  assert.equal(calls, 1)
})

test('设备身份：未配置地址/token 或响应不是设备身份时刷新为 undefined', async () => {
  const empty = new DeviceIdentityCache(() => ({ serverUrl: '', token: '', deviceName: '' }))
  assert.equal(await empty.refresh(), undefined)

  const wrong = new DeviceIdentityCache(() => ({
    serverUrl: 'http://127.0.0.1:8787',
    token: 't',
    deviceName: '',
    fetch: fakeFetch({ value: { role: 'admin' } }),
  }), { warn() {} })
  assert.equal(await wrong.refresh(), undefined)
})

test('DSH 版本：环境变量优先，否则读运行包的 package.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-version-'))
  try {
    mkdirSync(join(root, 'lib'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9' }))
    const entry = join(root, 'lib', 'bin.js')
    writeFileSync(entry, '')
    assert.equal(detectDshVersion([process.execPath, entry], {}), '9.9.9')
    assert.equal(detectDshVersion([process.execPath, entry], { DSH_VERSION: '1.2.3' }), '1.2.3')
    assert.equal(detectDshVersion([process.execPath, join(root, 'lib', 'bin.js')], {}), '9.9.9')
    assert.equal(detectDshVersion([process.execPath], {}), 'unknown')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('authored 工具链：校验/去重，同名覆盖自动探测且不执行路径', async () => {
  assert.deepEqual(sanitizeAuthoredToolchain([
    { name: 'go', path: 'C:/Go/bin/go.exe', version: '1.22.3' },
    { name: 'GO', path: 'C:/other/go.exe', version: '9.9.9' },
    { name: 'bad name!', path: 'C:/bad.exe' },
    { name: 'rust', path: '  ' },
    { name: 'node', path: 'C:/node/node.exe' },
  ]), [
    { name: 'go', path: 'C:/Go/bin/go.exe', version: '1.22.3' },
    { name: 'node', path: 'C:/node/node.exe' },
  ])
  assert.deepEqual(sanitizeAuthoredToolchain('nope'), [])

  let authored = [{ name: 'go', path: 'C:/Go/bin/go.exe', version: '1.22.3' }]
  const shell = fakeShell((command) => command.includes('--version')
    ? { stdout: 'git version 2.55.0\n' }
    : { stdout: 'C:/Git/git.exe\n' })
  const { options } = environmentOf({
    shell: () => shell,
    commands: () => ['node', 'git'],
    authoredToolchain: () => authored,
  })
  const environment = new LocalEnvironment(options)
  const facts = await environment.facts()
  assert.deepEqual(facts.toolchain.map((tool) => [tool.name, tool.source]), [
    ['go', 'authored'],
    ['node', 'auto'],
    ['git', 'auto'],
  ])
  assert.equal(shell.commands.some((command) => command.startsWith('go')), false, 'authored 条目不执行')
  assert.equal(facts.toolchain[0].version, '1.22.3')

  authored = [{ name: 'go', path: 'C:/Go/bin/go.exe', version: '1.23.0' }]
  const refreshed = await environment.facts()
  assert.equal(refreshed.toolchain[0].version, '1.23.0', 'authored 配置变化会失效缓存')
})

test('authored 工具链在没有 shell 时仍可展示', async () => {
  const { options } = environmentOf({
    shell: () => undefined,
    authoredToolchain: () => [{ name: 'go', path: 'C:/Go/bin/go.exe' }],
  })
  const facts = await new LocalEnvironment(options).facts()
  assert.equal(facts.toolchain.length, 1)
  assert.equal(facts.toolchain[0].source, 'authored')
  assert.equal(facts.toolchainError, undefined)
})

test('环境事实：OS/DSH/工作区/工具链都来自本机，非法命令名被过滤', async () => {
  const shell = fakeShell((command) => command.includes('--version')
    ? { stdout: `${command.split(' ')[0]} 1.2.3\n` }
    : { stdout: '/usr/bin/tool\n' })
  const { options } = environmentOf({
    shell: () => shell,
    commands: () => ['node', 'bad name!', 'git'],
  })
  const policy = { mode: 'danger-full-access' }
  const facts = await new LocalEnvironment(options).facts({ workdir: 'D:/work/app', sandboxPolicy: policy })
  assert.deepEqual(facts.device, { deviceId: 'device-1', name: 'workstation' })
  assert.ok(shell.requests.every((request) => request.workdir === 'D:/work/app'), '探测命令带上会话 cwd')
  assert.ok(shell.requests.every((request) => request.sandboxPolicy === policy), '探测命令带上会话 sandbox 策略')
  assert.equal(facts.os.platform, process.platform)
  assert.equal(facts.dsh.version, '0.2.2-rc.1')
  assert.equal(facts.dsh.sessionFormatVersion, 4)
  assert.equal(facts.node, process.version)
  assert.deepEqual(facts.workspaces, [{ path: 'D:\\work\\app', label: 'app' }])
  assert.deepEqual(facts.toolchain.map((tool) => tool.name), ['node', 'git'])
  assert.equal(facts.toolchain[0].version, '1.2.3')
  assert.equal(facts.toolchain[0].path, '/usr/bin/tool')
  assert.equal(facts.toolchain[0].source, 'auto')
  assert.equal(facts.toolchainError, undefined)
})

test('shell 返回 CollectedOutput（{text}）时也能解析版本与路径', async () => {
  const shell = fakeShell((command) => command.includes('--version')
    ? { stdout: { text: `${command.split(' ')[0]} 9.9.9\n` } }
    : { stdout: { text: '/usr/bin/tool\n' } })
  const { options } = environmentOf({ shell: () => shell, commands: () => ['node'] })
  const facts = await new LocalEnvironment(options).facts()
  assert.equal(facts.toolchain[0].version, '9.9.9')
  assert.equal(facts.toolchain[0].path, '/usr/bin/tool')
})

test('工具链：探测失败/超时的命令被跳过，缓存 TTL 内不重复探测，refresh 强制重跑', async () => {
  let nodeCalls = 0
  const shell = fakeShell((command) => {
    if (command.startsWith('node --version')) {
      nodeCalls += 1
      return nodeCalls <= 2 ? { timedOut: true } : { stdout: 'v24.20.0\n' }
    }
    if (command.includes('--version')) return { stdout: 'git version 2.45.0\n' }
    return { stdout: '/usr/bin/tool\n' }
  })
  const { options, advance } = environmentOf({ shell: () => shell })
  const environment = new LocalEnvironment(options)
  const first = await environment.facts()
  assert.deepEqual(first.toolchain.map((tool) => tool.name), ['git'], 'node 两次超时后跳过')
  const before = shell.commands.length
  const second = await environment.facts()
  assert.deepEqual(second.toolchain.map((tool) => tool.name), ['git'], '缓存内不重试')
  assert.equal(shell.commands.length, before)
  advance(31_000)
  const retried = await environment.facts()
  assert.deepEqual(retried.toolchain.map((tool) => tool.name), ['node', 'git'], '超时失败 30 秒后自动重试')
  const third = await environment.facts({ refresh: true })
  assert.deepEqual(third.toolchain.map((tool) => tool.name), ['node', 'git'], 'refresh 后 node 恢复')
})

test('工具链：sandbox 后端不可用时对固定探测命令降级重试', async () => {
  const shell = fakeShell((command, spec) => {
    if (spec.sandboxPolicy && spec.sandboxPolicy.mode === 'workspace-write') {
      return {
        exitCode: 1,
        stderr: 'windows-acl-run: no sandbox backend is usable; refusing to run the command unconfined',
      }
    }
    return command.includes('--version') ? { stdout: 'node v24.20.0\n' } : { stdout: 'C:/node/node.exe\n' }
  })
  const { options } = environmentOf({
    shell: () => shell,
    commands: () => ['node'],
  })
  const facts = await new LocalEnvironment(options).facts({
    sandboxPolicy: { mode: 'workspace-write', workspaceRoot: 'C:/Users/Administrator' },
  })
  assert.equal(facts.toolchain[0].name, 'node')
  assert.equal(facts.toolchain[0].version, 'v24.20.0')
  assert.equal(
    shell.requests.some((request) => request.sandboxPolicy?.mode === 'danger-full-access'),
    true,
  )
})

test('工具链：宿主没有 shell 服务时给出明确原因', async () => {
  const { options } = environmentOf()
  const facts = await new LocalEnvironment(options).facts()
  assert.deepEqual(facts.toolchain, [])
  assert.match(facts.toolchainError, /没有 shell 服务/u)
})

test('环境事实：没有设备身份时省略 device 字段', async () => {
  const { options } = environmentOf({ identity: () => undefined })
  const facts = await new LocalEnvironment(options).facts()
  assert.equal('device' in facts, false)
})
