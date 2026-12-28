#!/usr/bin/env node
/**
 * 起一个隔离的 DSH 开发实例（web profile）。
 *
 * 所有实例目录都关在 <仓库>/.tmp/ 里：
 *   1. DSH_HOME 指向临时 home（默认 .tmp/dev-dsh/home，可用 --home 覆盖）；
 *   2. 默认工作区（Documents/deepseek-harness/default-workspace）指到临时目录，
 *      通过 --patch 覆盖 workspace-controller 的 documentsDirectory；
 *   3. 清掉从当前会话继承的 DSH_* 环境变量，避免新实例以为自己在嵌套运行。
 *
 * 用法：
 *   node scripts/dev-dsh.mjs [--port 3090] [--clean] [--credentials <path>]
 *     [--home <tmp-home>] [--documents <tmp-documents>] [--patch <path>]
 *
 * `--clean` 会在启动前删除上次的临时 home 与 documents（只限 .tmp/ 内）。
 *
 * `--credentials` 用于把已有 home 的 `.credentials.yaml` 拷进新 home（保留登录态）。
 * `--home` / `--documents` 供 dev/console 同时起 A/B 两套实例；overlay 写在
 * home 的父目录，避免两边互相覆盖。
 */
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClientChunkWatcher } from './client-hmr.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = join(repoRoot, '.tmp')
const base = join(tmpRoot, 'dev-dsh')

/**
 * 解析 `--key value` 参数。
 * @param {readonly string[]} argv - 参数列表。
 * @returns {{ port: number, credentials?: string, patches: string[], home?: string, documents?: string }}
 */
function parseArgs(argv) {
  let port = 3090
  let credentials
  let home
  let documents
  let clean = false
  const patches = []
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--port') {
      port = Number(argv[index + 1])
      index += 1
    } else if (argument === '--clean') {
      clean = true
    } else if (argument === '--credentials') {
      credentials = argv[index + 1]
      index += 1
    } else if (argument === '--home') {
      home = argv[index + 1]
      index += 1
    } else if (argument === '--documents') {
      documents = argv[index + 1]
      index += 1
    } else if (argument === '--patch') {
      patches.push(argv[index + 1])
      index += 1
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`端口非法：${String(port)}`)
  return {
    port,
    clean,
    patches,
    ...credentials === undefined ? {} : { credentials },
    ...home === undefined ? {} : { home },
    ...documents === undefined ? {} : { documents },
  }
}

/**
 * 断言路径在临时目录内。
 * @param {string} path - 待检查路径。
 */
function assertInsideTmp(path) {
  const resolved = resolve(path)
  const baseResolved = resolve(tmpRoot)
  if (resolved !== baseResolved && !resolved.startsWith(baseResolved + sep)) {
    throw new Error(`拒绝在 .tmp/ 之外创建实例目录：${resolved}`)
  }
}

const { port, clean, credentials, patches, home: homeOption, documents: documentsOption } = parseArgs(process.argv.slice(2))
const home = resolve(homeOption ?? join(base, 'home'))
const documents = resolve(documentsOption ?? join(base, 'documents'))
const overlay = join(dirname(home), 'overlay.yml')

assertInsideTmp(base)
assertInsideTmp(home)
assertInsideTmp(documents)
if (clean) {
  rmSync(home, { recursive: true, force: true })
  rmSync(documents, { recursive: true, force: true })
  rmSync(overlay, { force: true })
  console.log(`已清理上次数据：${home}`)
}
mkdirSync(home, { recursive: true })
mkdirSync(documents, { recursive: true })

if (credentials !== undefined) {
  if (!existsSync(credentials)) throw new Error(`找不到凭据文件：${credentials}`)
  copyFileSync(credentials, join(home, '.credentials.yaml'))
  console.log(`已把登录态复制进临时 home：${join(home, '.credentials.yaml')}`)
}

// 默认工作区由 documentsDirectory + 'deepseek-harness/default-workspace' 组成。
writeFileSync(
  overlay,
  [
    '# 由 scripts/dev-dsh.mjs 生成：把首次使用的工作区限制在 .tmp 内。',
    '- id: workspace-controller',
    '  config:',
    `    documentsDirectory: '${documents.replace(/\\/g, '/')}'`,
    '',
  ].join('\n'),
)

const env = { ...process.env, DSH_HOME: home }
for (const key of ['DSH_SESSION_ID', 'DSH_SHELL', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_WEB_URL']) delete env[key]

/** 给 cmd.exe 拼参数时最少的引号处理。 */
function quoteArg(value) {
  return /[\s"]/u.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value
}

/**
 * 用子进程跑 dsh，跨平台处理 cmd.exe 的 .cmd 入口。
 * @param args - dsh 参数。
 */
function runDshSync(args) {
  return process.platform === 'win32'
    ? spawnSync(
        process.env.ComSpec ?? 'cmd.exe',
        ['/d', '/c', ['dsh', ...args.map(quoteArg)].join(' ')],
        { stdio: 'inherit', env, cwd: repoRoot },
      )
    : spawnSync('dsh', args, { stdio: 'inherit', env, cwd: repoRoot })
}

// 总是把仓库里的插件装进这个临时 home 的 web profile，dev 起来就是本地代码。
const pluginDir = join(repoRoot, 'packages', 'plugin')
const pluginSpec = `file:${pluginDir.replace(/\\/g, '/')}`
const build = spawnSync(process.execPath, [join(pluginDir, 'scripts', 'build.mjs')], {
  stdio: 'inherit', cwd: repoRoot, env,
})
if (build.status !== 0) throw new Error('插件构建失败')
const installed = runDshSync(['plugin', '--profile', 'web', 'add', pluginSpec])
if (installed.status !== 0) throw new Error('插件安装失败')
console.log(`已安装本地插件：${pluginSpec}`)

const clientChunkWatcher = createClientChunkWatcher({
  dir: join(pluginDir, 'client'),
  onChange: function () { console.log('client 分块已变化，已 stamp 入口触发 DSH HMR') },
})

const extraPatches = patches.map((path) => {
  assertInsideTmp(path)
  if (!existsSync(path)) throw new Error(`附加 patch 不存在：${path}`)
  return resolve(path)
})

const args = [
  '--profile', 'web',
  '--patch', overlay,
  ...extraPatches.flatMap((path) => ['--patch', path]),
  '--no-open',
  '--port', String(port),
]
console.log(`DSH_HOME=${home}`)
console.log(`默认工作区：${join(documents, 'deepseek-harness', 'default-workspace')}`)
console.log(`启动：dsh ${args.join(' ')}`)

const child = process.platform === 'win32'
  ? spawn(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/c', ['dsh', ...args.map(quoteArg)].join(' ')],
      { stdio: 'inherit', env, cwd: repoRoot },
    )
  : spawn('dsh', args, { stdio: 'inherit', env, cwd: repoRoot })
child.on('exit', (code) => {
  clientChunkWatcher.close()
  process.exit(code ?? 0)
})
child.on('error', (error) => {
  console.error(`启动失败：${error.message}`)
  process.exit(1)
})

// 让子进程的 Ctrl+C 走正常关闭。
process.once('SIGINT', () => {
  clientChunkWatcher.close()
  child.kill('SIGINT')
})
