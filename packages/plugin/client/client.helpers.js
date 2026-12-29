// dsh-session-cloudsync 浏览器分块：常量、无状态辅助、API 请求与状态派生。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.helpers.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h

        var API = '/api/session-cloudsync'
        var SETTINGS_NS = 'session-cloudsync'
        /** 与宿主 src/index.ts 的 CREDENTIAL_REFS 保持一致。 */
        var CREDENTIAL_REFS = {
          token: 'DSH_SESSION_CLOUDSYNC_TOKEN',
          passphrase: 'DSH_SESSION_CLOUDSYNC_PASSPHRASE',
        }
        var INTERVALS = [
          { ms: 15000, label: '15 秒' },
          { ms: 30000, label: '30 秒' },
          { ms: 60000, label: '1 分钟' },
          { ms: 300000, label: '5 分钟' },
        ]
        var DEFAULT_TOOLCHAIN_COMMANDS = ['node', 'npm', 'pnpm', 'git', 'python', 'uv', 'dotnet', 'java', 'javac', 'mvn', 'go', 'rustc', 'cargo', 'gcc', 'g++', 'cmake']
        var LEGACY_DEFAULT_TOOLCHAIN_COMMANDS = ['node', 'npm', 'pnpm', 'git', 'python', 'uv']
        var TOOLCHAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/

        /** 与宿主 sanitizeAuthoredToolchain 保持同一套约束；错误抛给设置页显示。 */
        function normalizeAuthoredToolchain(value) {
          if (!Array.isArray(value)) return []
          var seen = Object.create(null)
          var out = []
          value.forEach(function (item, index) {
            if (item === null || typeof item !== 'object') return
            var name = typeof item.name === 'string' ? item.name.trim() : ''
            var path = typeof item.path === 'string' ? item.path.trim() : ''
            if (name === '' && path === '') return
            if (!TOOLCHAIN_NAME_RE.test(name)) throw new Error('第 ' + (index + 1) + ' 个自定义工具名称不合法')
            if (path === '' || path.length > 1024) throw new Error('第 ' + (index + 1) + ' 个自定义工具路径为空或过长')
            var key = name.toLowerCase()
            if (seen[key] === true) return
            seen[key] = true
            var version = typeof item.version === 'string' ? item.version.trim().slice(0, 120) : ''
            out.push({ name: name, path: path, ...version === '' ? {} : { version: version } })
          })
          if (out.length > 32) throw new Error('自定义工具最多 32 个')
          return out
        }

        function normalizeToolchainList(value) {
          if (!Array.isArray(value)) return []
          var seen = Object.create(null)
          var out = []
          value.forEach(function (item) {
            var name = typeof item === 'string' ? item.trim() : ''
            if (!TOOLCHAIN_NAME_RE.test(name) || seen[name] === true) return
            seen[name] = true
            out.push(name)
          })
          return out
        }

        function cleanToolchainOverrides(addedValue, removedValue) {
          var removed = normalizeToolchainList(removedValue).filter(function (name) {
            return DEFAULT_TOOLCHAIN_COMMANDS.indexOf(name) >= 0
          })
          var removedSet = Object.create(null)
          removed.forEach(function (name) { removedSet[name] = true })
          var added = normalizeToolchainList(addedValue).filter(function (name) {
            return DEFAULT_TOOLCHAIN_COMMANDS.indexOf(name) < 0 && removedSet[name] !== true
          })
          return { added: added, removed: removed }
        }

        function toolchainOverridesFromLegacy(value) {
          var legacy = normalizeToolchainList(value)
          if (legacy.length === 0) return { added: [], removed: [] }
          var legacySet = Object.create(null)
          legacy.forEach(function (name) { legacySet[name] = true })
          var defaults = Object.create(null)
          DEFAULT_TOOLCHAIN_COMMANDS.forEach(function (name) { defaults[name] = true })
          var oldDefaults = Object.create(null)
          LEGACY_DEFAULT_TOOLCHAIN_COMMANDS.forEach(function (name) { oldDefaults[name] = true })
          return cleanToolchainOverrides(
            legacy.filter(function (name) { return defaults[name] !== true }),
            LEGACY_DEFAULT_TOOLCHAIN_COMMANDS.filter(function (name) { return legacySet[name] !== true && oldDefaults[name] === true }),
          )
        }

        function toolchainOverridesFromFields(source, fallback) {
          var added = source && Array.isArray(source.toolchainAddedCommands) ? source.toolchainAddedCommands : undefined
          var removed = source && Array.isArray(source.toolchainRemovedCommands) ? source.toolchainRemovedCommands : undefined
          if (added === undefined && removed === undefined) {
            added = fallback && Array.isArray(fallback.toolchainAddedCommands) ? fallback.toolchainAddedCommands : undefined
            removed = fallback && Array.isArray(fallback.toolchainRemovedCommands) ? fallback.toolchainRemovedCommands : undefined
          }
          if (added !== undefined || removed !== undefined) return cleanToolchainOverrides(added, removed)
          var legacy = source && Array.isArray(source.toolchainCommands)
            ? source.toolchainCommands
            : (fallback && Array.isArray(fallback.toolchainCommands) ? fallback.toolchainCommands : undefined)
          return toolchainOverridesFromLegacy(legacy)
        }

        function effectiveToolchainCommands(overrides) {
          var removed = Object.create(null)
          overrides.removed.forEach(function (name) { removed[name] = true })
          var out = DEFAULT_TOOLCHAIN_COMMANDS.filter(function (name) { return removed[name] !== true })
          overrides.added.forEach(function (name) { out.push(name) })
          return out
        }
        var ONBOARD_DISMISSED = 'dsh-session-cloudsync.onboarding.dismissed'
        var AGREEMENT_ACCEPTED_KEY = 'dsh-session-cloudsync.agreement.accepted'
        var ONBOARD_FORCE_KEY = 'dsh-session-cloudsync.onboarding.force'
        var AGREEMENT_DOC_BASE = 'https://github.com/xfy2412/dsh-session-cloudsync/blob/main/docs/guides/'
        var OPEN_GUARD_MARK = '__dshSessionCloudsyncOpenGuard'

        /* ---------- 小工具 ---------- */

        function formatAgo(ms) {
          if (ms === null || ms === undefined) return '从未'
          var delta = Date.now() - ms
          if (delta < 60000) return '刚刚'
          if (delta < 3600000) return Math.floor(delta / 60000) + ' 分钟前'
          if (delta < 86400000) return Math.floor(delta / 3600000) + ' 小时前'
          return Math.floor(delta / 86400000) + ' 天前'
        }

        function formatInterval(ms) {
          if (ms < 60000) return Math.round(ms / 1000) + ' 秒'
          if (ms < 3600000) return Math.round(ms / 60000) + ' 分钟'
          return Math.round(ms / 3600000) + ' 小时'
        }

        function errorText(error) {
          if (error === null || error === undefined) return ''
          if (typeof error === 'string') return error
          return error.message || String(error)
        }

        function computerIcon() {
          return h('svg', {
            width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
          },
          h('rect', { x: 3, y: 4, width: 18, height: 12, rx: 2 }),
          h('path', { d: 'M8 20h8M12 16v4' }))
        }

        function serverIcon() {
          return h('svg', {
            width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
          },
          h('rect', { x: 3, y: 4, width: 18, height: 6, rx: 1.5 }),
          h('rect', { x: 3, y: 14, width: 18, height: 6, rx: 1.5 }),
          h('path', { d: 'M7 7h.01M7 17h.01' }))
        }

        function cloudIcon() {
          return h('svg', {
            viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
            strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
          },
          h('path', { d: 'M7 18h10a4 4 0 0 0 .8-7.92A6 6 0 0 0 6.2 8.6 4.5 4.5 0 0 0 7 18Z' }),
          h('path', { d: 'M12 13v5m0-5 2 2m-2-2-2 2' }))
        }

        function chevronIcon() {
          return h('svg', {
            width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
          }, h('path', { d: 'm6 9 6 6 6-6' }))
        }

        function shieldIcon() {
          return h('svg', {
            width: 24, height: 24, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
          }, h('path', { d: 'M12 3 5 6v5c0 4.6 2.9 8.2 7 10 4.1-1.8 7-5.4 7-10V6l-7-3Z' }), h('path', { d: 'm9 12 2 2 4-4' }))
        }

        /** 单调时钟；测试环境的假 DOM 没有 performance 时退回 Date.now。 */
        function monotonicNow() {
          return typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now()
        }

        /** 复制文本；Clipboard API 被权限/焦点拒绝时退回隐藏 textarea。 */
        function writeClipboard(text) {
          return new Promise(function (resolve, reject) {
            function legacy() {
              try {
                var area = document.createElement('textarea')
                area.value = text
                area.setAttribute('readonly', '')
                area.style.position = 'fixed'
                area.style.top = '-1000px'
                area.style.opacity = '0'
                document.body.appendChild(area)
                area.select()
                var copied = typeof document.execCommand === 'function' && document.execCommand('copy')
                document.body.removeChild(area)
                if (copied) resolve()
                else reject(new Error('浏览器拒绝了复制'))
              } catch (error) {
                reject(error)
              }
            }
            if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
              navigator.clipboard.writeText(text).then(resolve, legacy)
            } else {
              legacy()
            }
          })
        }

        function fetchJson(path, options) {
          var init = Object.assign({ credentials: 'same-origin' }, options || {})
          if (init.body !== undefined && init.headers === undefined) init.headers = { 'content-type': 'application/json' }
          return fetch(API + path, init).then(function (response) {
            return response.json().then(function (body) {
              if (!response.ok || !body || body.ok !== true) {
                var message = body && body.error ? body.error.message : 'HTTP ' + response.status
                var code = body && body.error ? body.error.code : 'http'
                var failure = new Error(message)
                failure.code = code
                throw failure
              }
              return body.value
            }, function () {
              throw new Error('HTTP ' + response.status + ' 响应不是 JSON')
            })
          })
        }

        var STAGE_LABELS = {
          reading: '读取中',
          planning: '计算中',
          sealing: '加密中',
          verifying: '校验中',
          uploading: '上传中',
          committing: '提交中',
          downloading: '下载中',
          verifying: '校验中',
          applying: '写入中',
          flushing: '落盘中',
          projecting: '预热标题',
          attaching: '挂载中',
          'waiting-write': '写入被占用',
          'waiting-live': '会话已打开',
          'waiting-cwd': '等待 cwd 处理',
          'waiting-retry': '等待重试',
          done: '已完成',
          failed: '失败',
        }

        function isWaitingStage(stage) {
          return stage === 'waiting-write' || stage === 'waiting-live'
            || stage === 'waiting-cwd' || stage === 'waiting-retry'
        }

        function isActiveStage(stage) {
          return stage !== undefined && stage !== null && !isWaitingStage(stage)
            && stage !== 'done' && stage !== 'failed'
        }

        function sessionStage(session) {
          if (session && session.execution && session.execution.stage) return session.execution.stage
          return undefined
        }

        function stageLabel(stage) {
          return STAGE_LABELS[stage] || ''
        }

        function sessionOngoing(session) {
          if (!session) return false
          var execution = executionOfSession(session)
          if (execution.phase === 'exec.running' || execution.phase === 'exec.holding') return true
          var stage = sessionStage(session)
          return isActiveStage(stage) || isWaitingStage(stage)
        }

        var CONDITION_TITLES = {
          diverged: '历史分叉',
          attachment: '附件缺失',
          'lease-held': '等待同步租约',
          auth: '设备认证失败',
          forbidden: '没有同步权限',
          'not-found': '远端会话不存在',
          gone: '远端会话已删除',
          quota: '服务端空间不足',
          'rate-limited': '服务端限流',
          network: '网络不可用',
          server: '服务端错误',
          format: '同步格式不兼容',
          crypto: '同步内容无法解密',
          config: '同步配置不完整',
          unmapped: '工作区未映射',
          cwd: 'cwd 在工作区外',
          'write-owned': '会话已被 DSH 打开',
          'local-only': '仅本地继续',
          partial: '部分同步',
          unknown: '同步需要处理',
        }

        /* 文案只按分类给出；原始 message 只进 tooltip 和技术细节。 */
        var CONDITION_EXPLAINS = {
          diverged: '本机和远端都改过同一段历史，系统不能自动合并。接受远端会备份本机并生成替换脚本；仅本地继续会保留本机版本，但远端事件不会并入。',
          'write-owned': '写句柄被 DSH 官方占用，本机暂时无法拉取。关闭或切换当前会话不会释放写句柄；请完全退出并重启 DSH，重启后等待同步拉取完成，期间不要打开这个会话。',
          'lease-held': '另一台设备持有全局单写者租约，本机当前只拉取；等租约释放后会自动重试。',
          attachment: '本机缺少会话引用的附件；回到持有原件的设备推送，或从服务器补齐后再发送。',
          auth: '设备 token 无效或已被吊销，请到设置页重新填写有效 token 后重试。',
          forbidden: '当前 token 没有同步权限，请检查设备权限或联系服务端管理员。',
          'not-found': '远端找不到这个会话；确认服务端地址与同步记录，或检查会话是否已被删除。',
          gone: '远端会话已删除，本机保留的副本不会再同步。',
          quota: '服务端存储空间不足，清理远端空间或扩容后再同步。',
          'rate-limited': '服务端暂时限流，稍后会自动重试；也可以稍后再手动同步。',
          network: '无法连接服务端，请检查网络、服务端地址与反向代理；恢复后会自动重试。',
          server: '服务端返回错误，稍后会重试；如果持续出现，请查看服务端日志。',
          format: '同步数据格式不兼容，请确认本机与远端使用兼容的插件和服务端版本。',
          crypto: '同步内容无法用当前口令解密，请确认各设备使用同一同步口令、盐与服务端地址。',
          config: '服务端地址、token 或同步口令配置不完整，请到设置页补全。',
          unmapped: '远端会话所属工作区尚未映射到本机，请到设置页完成一次性工作区映射。',
          cwd: '会话最后的 cwd 在工作区外，可能无法正确恢复。可以选择修正 cwd（追加修正并推送）或仍然导入（保留原 cwd）。',
          'local-only': '已选择仅本地继续：远端事件不会并入，本机新增事件也不会再上传。恢复同步后会重新检查分叉。',
          partial: '已拉取到安全边界，尾部事件仍待继续同步；稍后会自动补齐。',
          unknown: '同步遇到未分类的问题，稍后会自动重试；如果持续出现，请查看技术细节并复制诊断信息。',
        }

        function conditionTitleOf(kind) {
          return CONDITION_TITLES[kind] || CONDITION_TITLES.unknown
        }

        function conditionExplainOf(kind) {
          return CONDITION_EXPLAINS[kind] || CONDITION_EXPLAINS.unknown
        }

        /**
         * 底栏状态：配置/连接态只读统一快照，会话差异只读既有 session-status 结果。
         * @param state - 共享模型快照。
         * @param sessionId - 当前会话 id。
         * @param viewState - 当前会话 /session-status 请求状态。
         * @returns 底栏阶段、文案、tooltip 与建议动作。
         */
        function sessionBarStateOf(state, sessionId, viewState) {
          var setup = state && state.setup ? state.setup : null
          if (setup === null) {
            return { mode: 'loading', label: '同步状态读取中…', title: '正在读取同步状态', action: null }
          }
          if (setup.configured !== true) {
            return {
              mode: 'unconfigured',
              label: '同步未配置',
              title: setup.reason ? String(setup.reason) : '服务端地址、设备 token 或同步口令未配置完整',
              action: 'settings',
            }
          }
          var current = viewState && viewState.sessionId === sessionId
            ? viewState
            : { sessionId: sessionId, loading: true, value: null, error: null }
          if (current.error !== null && current.error !== undefined) {
            var error = current.error
            var lastError = state && state.status && state.status.lastError ? state.status.lastError : null
            var kind = typeof error.code === 'string' && error.code !== ''
              ? error.code
              : lastError && typeof lastError.kind === 'string' ? lastError.kind : 'unknown'
            var title = typeof error.message === 'string' && error.message !== ''
              ? error.message
              : lastError && typeof lastError.message === 'string' ? lastError.message : conditionTitleOf(kind)
            var opensSettings = kind === 'config' || kind === 'auth' || kind === 'forbidden'
            return {
              mode: 'error',
              label: conditionTitleOf(kind),
              title: title,
              action: opensSettings ? 'settings' : 'retry',
              errorKind: kind,
            }
          }
          if (current.loading === true && (current.value === null || current.value === undefined)) {
            return { mode: 'loading', label: '同步状态读取中…', title: '正在读取当前会话的同步状态', action: null }
          }
          if (current.value === null || current.value === undefined) {
            var session = findSession(state && state.status ? state.status : null, sessionId)
            if (session && session.resolution === 'resolution.local-only') {
              return {
                mode: 'local-only',
                label: '仅本地',
                title: '该会话已选择仅本地继续；可在详情中恢复同步',
                action: 'detail',
              }
            }
            return { mode: 'not-in-scope', label: '未纳入上传', title: '会话未纳入上传范围', action: 'scope' }
          }
          return { mode: 'ready', label: '', title: '', action: null }
        }

        /**
         * 乐观开关是否已被刷新到的会话视图确认。
         * 关闭上传后会话会从规划里消失（view 为空），这同样算确认成功；
         * 打开上传后必须等到明确 upload=true 的视图。
         * @param previous - 当前乐观目标 {sessionId, upload}。
         * @param sessionId - 正在刷新的会话 id。
         * @param value - /session-status 返回的视图或 undefined。
         * @returns 是否可以清除乐观目标。
         */
        function scopeOptimisticSettled(previous, sessionId, value) {
          if (previous === null || previous === undefined || previous.sessionId !== sessionId) return false
          if (previous.upload === false) return value === null || value === undefined || value.upload !== true
          return value !== null && value !== undefined && value.upload === true
        }

        /**
         * 从三层状态与会话条件推导诊断；分类只读结构化字段，不匹配 message。
         * @returns 条件对象，或 null。
         */
        function conditionOf(session, task, localMissing) {
          var execution = executionOfSession(session)
          var error = execution.error || {}
          var relation = session && typeof session.relation === 'string'
            ? session.relation
            : (task && typeof task.relation === 'string' ? task.relation : '')
          var taskRelation = task && typeof task.relation === 'string' ? task.relation : ''
          var resolution = session && typeof session.resolution === 'string' ? session.resolution : null
          var taskState = task && task.state ? task.state : ''
          var kind = typeof error.kind === 'string' && error.kind !== ''
            ? error.kind
            : (task && typeof task.kind === 'string' && task.kind !== '' ? task.kind : '')
          var message = typeof error.message === 'string' && error.message !== ''
            ? error.message
            : (task && typeof task.error === 'string' ? task.error : '')
          var outcome = execution.outcome || (task && task.outcome) || ''
          var effectiveRelation = relation || taskRelation
          var blocked = blockedEntryOf(session)

          if (resolution === 'resolution.local-only') {
            return { kind: 'local-only', message: message || '已选择仅本地继续；远端事件不会并入' }
          }
          if (effectiveRelation === 'plan.history-diverged' || blocked !== null
            || kind === 'diverged'
            || (taskState === 'blocked' && (kind === '' || kind === 'unknown'))) {
            return { kind: 'diverged', message: message || (blocked && blocked.message) || '会话历史已分叉' }
          }
          if (outcome === 'exec.write-owned' || kind === 'write-owned') {
            return { kind: 'write-owned', message: message || '会话已被 DSH 打开，无法占用写句柄' }
          }
          if (localMissing !== null && localMissing !== undefined && localMissing > 0) {
            return { kind: 'attachment', message: '本机缺少 ' + localMissing + ' 个附件' }
          }
          if (outcome === 'exec.partial') {
            return { kind: 'partial', message: message || '已拉取到安全边界，尾部待继续' }
          }
          if (kind !== '' && kind !== 'unknown' && outcome !== 'exec.succeeded') {
            return { kind: kind, message: message }
          }
          if (effectiveRelation === 'plan.workspace-unmapped') {
            return { kind: 'unmapped', message: message || '远端会话的工作区尚未映射到本机' }
          }
          if ((session && session.cwdPending === true) || (task && task.stage === 'waiting-cwd')) {
            return { kind: 'cwd', message: message || '会话最后 cwd 在工作区外' }
          }
          if (kind === 'unknown' || outcome === 'exec.failed' || taskState === 'failed') {
            return { kind: 'unknown', message: message }
          }
          return null
        }

        function statusDot(status) {
          if (status === null) return 'warn'
          var sessions = Array.isArray(status.sessions) ? status.sessions : []
          var tasks = status && status.run && Array.isArray(status.run.tasks) ? status.run.tasks : []
          if (tasks.some(function (task) { return task.state === 'running' || task.state === 'checking' })) return 'syncing'
          if (tasks.some(function (task) { return task.state === 'failed' || task.state === 'blocked' })) return 'bad'
          if (tasks.some(function (task) { return task.state === 'deferred' })) return 'warn'
          if (sessions.some(function (session) {
            var execution = executionOfSession(session)
            return execution.phase === 'exec.running' || execution.phase === 'exec.holding'
          })) return 'syncing'
          if (status.running) return 'syncing'
          if (status.lastError !== null) return 'bad'
          var lease = status.deviceLease
          if (lease && (lease.state === 'foreign' || lease.state === 'lost')) return 'warn'
          if (sessions.some(function (session) {
            var execution = executionOfSession(session)
            return execution.outcome === 'exec.failed'
          })) return 'bad'
          if (sessions.some(function (session) {
            var execution = executionOfSession(session)
            var relation = relationOfSession(session)
            return execution.outcome === 'exec.blocked'
              || execution.outcome === 'exec.partial'
              || execution.outcome === 'exec.write-owned'
              || execution.phase === 'exec.queued'
              || session.cwdPending === true
              || session.resolution === 'resolution.local-only'
              || relation === 'plan.workspace-unmapped'
              || relation === 'plan.history-diverged'
          })) return 'warn'
          if (sessions.some(function (session) {
            return isActiveStage(sessionStage(session)) || isWaitingStage(sessionStage(session))
          })) return 'warn'
          if (status.configured) return 'ok'
          return 'warn'
        }

        /** 全局单写者租约的展示文案：lost 必须按原因区分，不能一律说"租约丢失"。 */
        function leaseErrorText(lease) {
          if (!lease) return null
          if (lease.state === 'foreign') return '另一台设备持有全局同步锁；本机当前只拉取'
          if (lease.state !== 'lost') return null
          var kind = lease.errorKind
          if (kind === 'network') return '无法连接服务端；本机暂停上传并重试'
          if (kind === 'auth') return '设备 token 无效或已吊销；本机暂停上传'
          if (kind === 'forbidden') return '当前 token 无权同步；本机暂停上传'
          if (kind === 'server') return '服务端错误；本机暂停上传并重试'
          if (kind === 'config') return '服务端地址或 token 未配置全'
          return '全局同步租约丢失；本机暂停上传并重试'
        }

        /** 全局单写者租约是否阻止本机上传。 */
        function deviceLeaseBlockReason(status) {
          var lease = status && status.deviceLease
          if (!lease || lease.state === 'held' || lease.state === 'unconfigured') return null
          return leaseErrorText(lease)
        }

        /** 取短会话 id，和同步气泡保持一致。 */
        function shortDisplaySessionId(sessionId) {
          var value = String(sessionId || '')
          if (value.indexOf('session-') === 0) value = value.slice('session-'.length)
          return value.length > 12 ? value.slice(0, 12) + '…' : value
        }

        /** 与同步气泡相同：从 DSH 客户端会话列表取标题，取不到时显示未命名。 */
        function displaySessionTitle(titleOf, sessionId) {
          try {
            var title = titleOf ? String(titleOf(sessionId) || '') : ''
            return title.trim() === '' ? '未命名会话' : title
          } catch (error) {
            return '未命名会话'
          }
        }

        /** 拒绝把 https;//host 这类地址写进配置，避免同步阶段才出现 fetch 解析错误。 */
        function assertServerUrl(value) {
          var url = String(value || '').trim()
          if (url === '') return
          var parsed
          try {
            parsed = new URL(url)
          } catch (error) {
            throw new Error('服务端地址不合法，应形如 https://host:port')
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('服务端地址必须以 http:// 或 https:// 开头')
          }
        }

        /** 首启与设置页共用的连接探测；只测当前输入，不落盘、不带 token。 */
        async function probeServer(model, serverUrl) {
          assertServerUrl(serverUrl)
          return await model.testConnection(String(serverUrl || '').trim())
        }

        /** 取一个会话的聚合视图。 */
        function findSession(status, sessionId) {
          if (status === null || !Array.isArray(status.sessions)) return null
          return status.sessions.find(function (session) { return session && session.sessionId === sessionId }) || null
        }

        function executionOfSession(session) {
          return session && session.execution ? session.execution : {}
        }

        function relationOfSession(session) {
          return session && session.relation ? session.relation : 'plan.in-sync'
        }

        function blockedEntryOf(session) {
          if (!session || relationOfSession(session) !== 'plan.history-diverged'
            || session.resolution === 'resolution.local-only') return null
          var execution = executionOfSession(session)
          var error = execution.error || {}
          var lifecycle = session.lifecycle || {}
          return {
            sessionId: session.sessionId,
            kind: error.kind || 'diverged',
            message: error.message || '会话历史已分叉',
            createdAt: lifecycle.createdAt,
            formatVersion: lifecycle.formatVersion,
          }
        }

        function decisionEntryOf(session) {
          if (!session || session.resolution !== 'resolution.local-only') return null
          var execution = executionOfSession(session)
          var error = execution.error || {}
          var lifecycle = session.lifecycle || {}
          return {
            sessionId: session.sessionId,
            action: 'ignore',
            message: error.message || '会话历史已分叉',
            createdAt: lifecycle.createdAt,
            formatVersion: lifecycle.formatVersion,
          }
        }

        /** SessionTarget 可以是字符串 id，也可以是 subagent 的 parent/child 地址。 */
        function sessionTargetId(target) {
          if (typeof target === 'string') return target === '' ? null : target
          if (target !== null && typeof target === 'object') {
            if (typeof target.sessionId === 'string' && target.sessionId !== '') return target.sessionId
            if (typeof target.childSessionId === 'string' && target.childSessionId !== '') return target.childSessionId
          }
          return null
        }

        function taskOf(status, sessionId) {
          var tasks = status && status.run && Array.isArray(status.run.tasks) ? status.run.tasks : []
          for (var index = 0; index < tasks.length; index += 1) {
            if (tasks[index].sessionId === sessionId) return tasks[index]
          }
          return null
        }

        function sessionState(status, sessionId) {
          if (status === null) return {
            pending: false, tail: false, lag: false, cwd: false, blocked: false,
            blockedReason: '', unmapped: false, live: false, compression: undefined, task: null,
          }
          var session = findSession(status, sessionId)
          var pending = status.pending !== null && status.pending !== undefined && status.pending.sessionId === sessionId
          var relation = relationOfSession(session)
          var execution = executionOfSession(session)
          var blocked = session ? blockedEntryOf(session) : null
          return {
            pending: pending,
            tail: session ? session.tailOpen === true : false,
            lag: relation === 'plan.remote-ahead',
            cwd: session ? session.cwdPending === true : false,
            blocked: blocked !== null,
            blockedReason: blocked && blocked.message ? blocked.message : '',
            unmapped: relation === 'plan.workspace-unmapped',
            live: session ? session.live === true : false,
            compression: session ? session.compression : undefined,
            task: taskOf(status, sessionId),
            relation: relation,
            execution: execution,
          }
        }

        /**
         * 会话为什么不能继续操作；row=true 时用于列表行（live 会话允许打开/切换，
         * 只由 composer 拦输入），否则用于输入框。
         */
        function sessionBlockReason(status, sessionId, row) {
          var state = sessionState(status, sessionId)
          if (row === true && state.live) return null
          // 全局租约只表示“本机暂不上传”，不是会话级写锁；打开/继续本地
          // 会话必须照常允许，等拿到租约后再补推即可。
          if (state.blocked) return '这个会话的本地与远端历史已分叉，已阻止继续写入；请先人工处理'
          if (state.task && state.task.state === 'blocked') {
            return state.task.error || '这个会话的本地与远端历史已分叉，已阻止继续写入；请先人工处理'
          }
          if (state.unmapped) return '这个远端会话的工作区尚未映射到本机，请先在设置里建立一次性映射'
          if (state.pending) return '正在应用云端写入，暂不能继续这个会话'
          if (state.tail) return '这个会话有未闭合的同步尾巴，先完成当前轮次再打开'
          if (state.lag) return '这个会话的安全边界还落后于远端，暂不能继续'
          if (state.cwd) return '这个会话最后 cwd 在工作区外，请先在同步气泡中修正或选择仍然导入'
          return null
        }

        /* ---------- 首启向导 ---------- */

        function dismissed() {
          try { return sessionStorage.getItem(ONBOARD_DISMISSED) === '1' } catch (ignored) { return false }
        }

        function setDismissed() {
          try { sessionStorage.setItem(ONBOARD_DISMISSED, '1') } catch (ignored) { /* 隐私模式 */ }
        }

        function forceOnboarding() {
          try { localStorage.setItem(ONBOARD_FORCE_KEY, '1') } catch (ignored) { /* 隐私模式 */ }
        }

        function onboardingForced() {
          try { return localStorage.getItem(ONBOARD_FORCE_KEY) === '1' } catch (ignored) { return false }
        }

        function clearOnboardingForce() {
          try { localStorage.removeItem(ONBOARD_FORCE_KEY) } catch (ignored) { /* 隐私模式 */ }
        }

        function readAcceptedAgreement() {
          try { return String(localStorage.getItem(AGREEMENT_ACCEPTED_KEY) || '') } catch (ignored) { return '' }
        }

        function saveAcceptedAgreement(hash) {
          try { if (hash) localStorage.setItem(AGREEMENT_ACCEPTED_KEY, String(hash)) } catch (ignored) { /* 隐私模式 */ }
        }

        /* ---------- 首启向导（重做：场景 → 连接 → 确认 → 口令 → 场景专属 → 须知） ---------- */


        /** 人类可读的字节数。 */
        function fmtBytes(bytes) {
          var value = Number(bytes) || 0
          if (value < 1024) return value + ' B'
          if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
          if (value < 1024 * 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + ' MB'
          return (value / 1024 / 1024 / 1024).toFixed(2) + ' GB'
        }


        var ONBOARD_PROGRESS_KEY = 'dsh-session-cloudsync.onboarding.progress'

        function readOnboardProgress() {
          try {
            var raw = sessionStorage.getItem(ONBOARD_PROGRESS_KEY)
            return raw ? JSON.parse(raw) : null
          } catch (ignored) { return null }
        }

        function saveOnboardProgress(value) {
          try { sessionStorage.setItem(ONBOARD_PROGRESS_KEY, JSON.stringify(value)) } catch (ignored) { /* 隐私模式 */ }
        }

        function clearOnboardProgress() {
          try { sessionStorage.removeItem(ONBOARD_PROGRESS_KEY) } catch (ignored) { /* 隐私模式 */ }
        }

        return {
          API: API,
          SETTINGS_NS: SETTINGS_NS,
          CREDENTIAL_REFS: CREDENTIAL_REFS,
          DEFAULT_TOOLCHAIN_COMMANDS: DEFAULT_TOOLCHAIN_COMMANDS,
          TOOLCHAIN_NAME_RE: TOOLCHAIN_NAME_RE,
          normalizeAuthoredToolchain: normalizeAuthoredToolchain,
          cleanToolchainOverrides: cleanToolchainOverrides,
          toolchainOverridesFromLegacy: toolchainOverridesFromLegacy,
          toolchainOverridesFromFields: toolchainOverridesFromFields,
          effectiveToolchainCommands: effectiveToolchainCommands,
          AGREEMENT_DOC_BASE: AGREEMENT_DOC_BASE,
          OPEN_GUARD_MARK: OPEN_GUARD_MARK,
          formatAgo: formatAgo,
          errorText: errorText,
          computerIcon: computerIcon,
          serverIcon: serverIcon,
          cloudIcon: cloudIcon,
          chevronIcon: chevronIcon,
          shieldIcon: shieldIcon,
          monotonicNow: monotonicNow,
          writeClipboard: writeClipboard,
          fetchJson: fetchJson,
          isWaitingStage: isWaitingStage,
          isActiveStage: isActiveStage,
          sessionStage: sessionStage,
          stageLabel: stageLabel,
          sessionOngoing: sessionOngoing,
          statusDot: statusDot,
          conditionTitleOf: conditionTitleOf,
          conditionExplainOf: conditionExplainOf,
          conditionOf: conditionOf,
          sessionBarStateOf: sessionBarStateOf,
          scopeOptimisticSettled: scopeOptimisticSettled,
          leaseErrorText: leaseErrorText,
          shortDisplaySessionId: shortDisplaySessionId,
          displaySessionTitle: displaySessionTitle,
          assertServerUrl: assertServerUrl,
          findSession: findSession,
          executionOfSession: executionOfSession,
          relationOfSession: relationOfSession,
          blockedEntryOf: blockedEntryOf,
          decisionEntryOf: decisionEntryOf,
          sessionTargetId: sessionTargetId,
          taskOf: taskOf,
          sessionState: sessionState,
          sessionBlockReason: sessionBlockReason,
          dismissed: dismissed,
          setDismissed: setDismissed,
          forceOnboarding: forceOnboarding,
          onboardingForced: onboardingForced,
          clearOnboardingForce: clearOnboardingForce,
          readAcceptedAgreement: readAcceptedAgreement,
          saveAcceptedAgreement: saveAcceptedAgreement,
          fmtBytes: fmtBytes,
          readOnboardProgress: readOnboardProgress,
          saveOnboardProgress: saveOnboardProgress,
          clearOnboardProgress: clearOnboardProgress,
        }
      },
    }
  },
})
