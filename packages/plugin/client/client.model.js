// dsh-session-cloudsync 浏览器分块：共享模型、轮询/SSE 与 React 订阅 hooks。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.model.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var useEffect = _runtime.useEffect
        var useState = _runtime.useState
        var _helpers = imports.helpers
        var API = _helpers.API
        var errorText = _helpers.errorText
        var fetchJson = _helpers.fetchJson
        var monotonicNow = _helpers.monotonicNow
        var _sessionState = imports.sessionState
        var invalidateLocalAttachment = _sessionState.invalidateLocalAttachment

        /* ---------- 共享模型 ---------- */

        function createModel() {
          var snapshot = {
            loading: true, setup: null, status: null, workspaces: null, config: null,
            error: null, toast: null, replacePlan: null, detailSessionId: null, detailMode: 'overview',
            detailClosing: false,
          }
          var listeners = new Set()
          var pollTimer = null
          var streamAbort = null
          var streamFailedUntil = 0
          var streamLastAt = 0
          var watchdogTimer = null
          var lastVersion = -1
          var hidden = false
          var toastTimer = null
          var detailCloseTimer = null
          var streamConnectStartedAt = 0
          var streamEverConnected = false
          var lastStreamFrameAt = 0
          var longTaskObserver = null
          var clientPerf = {
            sse: { connects: 0, reconnects: 0, connectMs: 0, frames: 0, maxGapMs: 0 },
            run: { runId: null, frames: 0, maxGapMs: 0 },
            longTasks: { count: 0, maxMs: 0 },
          }
          if (typeof PerformanceObserver === 'function') {
            try {
              longTaskObserver = new PerformanceObserver(function (list) {
                list.getEntries().forEach(function (entry) {
                  clientPerf.longTasks.count += 1
                  clientPerf.longTasks.maxMs = Math.max(clientPerf.longTasks.maxMs, Math.round(entry.duration))
                })
              })
              longTaskObserver.observe({ entryTypes: ['longtask'] })
            } catch {
              longTaskObserver = null
            }
          }
          var inflight = null
          var disposed = false

          function getSnapshot() { return snapshot }

          function subscribe(listener) {
            listeners.add(listener)
            return function () { listeners.delete(listener) }
          }

          function patch(next) {
            if (disposed) return
            snapshot = Object.assign({}, snapshot, next)
            listeners.forEach(function (listener) {
              try { listener() } catch (error) { console.error(error) }
            })
          }

          function statusActive(status) {
            return status !== null && (status.running === true || status.pending !== null)
          }

          function acceptStatus(status) {
            if (status === null || typeof status !== 'object') return false
            if (typeof status.statusVersion === 'number' && status.statusVersion < lastVersion) return false
            if (typeof status.statusVersion === 'number') lastVersion = status.statusVersion
            patch({ status: status, loading: false })
            return true
          }

          function consumeSse(text) {
            var index = text.indexOf('\n\n')
            while (index !== -1) {
              var frame = text.slice(0, index)
              text = text.slice(index + 2)
              var data = []
              frame.split('\n').forEach(function (line) {
                if (line.indexOf('data:') === 0) data.push(line.slice(5).trimStart())
              })
              if (data.length > 0) {
                try { handleStreamStatus(JSON.parse(data.join('\n'))) } catch (error) { /* 忽略坏帧 */ }
              }
              index = text.indexOf('\n\n')
            }
            return text
          }

          function clearWatchdog() {
            if (watchdogTimer !== null) {
              clearInterval(watchdogTimer)
              watchdogTimer = null
            }
          }

          function handleStreamStatus(status) {
            if (disposed) return
            var now = monotonicNow()
            var runChanged = status && status.run && status.run.id !== clientPerf.run.runId
            if (runChanged) {
              clientPerf.run = { runId: status.run.id, frames: 0, maxGapMs: 0 }
              // 跨 run 的空闲/隐藏时间不算进本轮首帧间隔。
              lastStreamFrameAt = 0
            }
            clientPerf.sse.frames += 1
            clientPerf.run.frames += 1
            if (!runChanged && lastStreamFrameAt > 0 && !hidden) {
              var gap = Math.round(now - lastStreamFrameAt)
              clientPerf.sse.maxGapMs = Math.max(clientPerf.sse.maxGapMs, gap)
              clientPerf.run.maxGapMs = Math.max(clientPerf.run.maxGapMs, gap)
            }
            lastStreamFrameAt = now
            streamLastAt = Date.now()
            acceptStatus(status)
          }

          function closeStream() {
            clearWatchdog()
            if (streamAbort !== null) {
              var controller = streamAbort
              streamAbort = null
              controller.abort()
            }
            schedule()
          }

          function openStream() {
            if (disposed || streamAbort !== null) return
            var controller = new AbortController()
            streamAbort = controller
            streamLastAt = Date.now()
            streamConnectStartedAt = monotonicNow()
            function fail(error) {
              if (streamAbort !== controller) return
              clearWatchdog()
              streamAbort = null
              streamFailedUntil = Date.now() + 3000
              schedule()
            }
            // 不使用 until=idle：空闲时也保持一条长连接。后台自动同步可能在任何
            // 时刻启动，客户端不能等到“发现 running”才去连接 SSE，否则会错过
            // 前几秒甚至大半进度。连接建立时服务端会立即发一帧全量快照。
            fetch(API + '/events', {
              credentials: 'same-origin',
              headers: { accept: 'text/event-stream' },
              signal: controller.signal,
            }).then(function (response) {
              if (!response.ok) throw new Error('HTTP ' + response.status)
              if (response.body === null || typeof response.body.getReader !== 'function') {
                throw new Error('SSE 不可用')
              }
              streamFailedUntil = 0
              streamLastAt = Date.now()
              clientPerf.sse.connects += 1
              if (streamEverConnected) clientPerf.sse.reconnects += 1
              streamEverConnected = true
              clientPerf.sse.connectMs = Math.round(monotonicNow() - streamConnectStartedAt)
              clearWatchdog()
              watchdogTimer = setInterval(function () {
                if (streamAbort !== controller) return
                if (Date.now() - streamLastAt <= 40_000) return
                clearWatchdog()
                streamAbort = null
                controller.abort()
                streamFailedUntil = Date.now() + 1000
                schedule()
              }, 10_000)
              var reader = response.body.getReader()
              var decoder = new TextDecoder()
              var buffer = ''
              function pump() {
                return reader.read().then(function (result) {
                  if (streamAbort !== controller) return
                  if (result.done) {
                    clearWatchdog()
                    streamAbort = null
                    streamFailedUntil = Date.now() + 1000
                    schedule()
                    return
                  }
                  buffer += decoder.decode(result.value, { stream: true })
                  streamLastAt = Date.now()
                  buffer = consumeSse(buffer)
                  return pump()
                }, function (error) {
                  fail(error)
                })
              }
              return pump()
            }).catch(function (error) {
              if (controller.signal.aborted) return
              fail(error)
            })
          }

          function schedule() {
            if (pollTimer !== null) clearTimeout(pollTimer)
            pollTimer = null
            if (disposed || hidden) return
            if (streamAbort !== null) return
            if (Date.now() < streamFailedUntil) {
              // SSE 短暂失败时用 /status 兜底，恢复后重新挂长连接。
              pollTimer = setTimeout(function () { refreshStatus() }, 1000)
              return
            }
            openStream()
          }

          async function refreshStatus() {
            try {
              var status = await fetchJson('/status')
              acceptStatus(status)
              return status
            } catch (error) {
              patch({ loading: false, error: errorText(error) })
              return null
            } finally {
              schedule()
            }
          }

          function onVisibilityChange() {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
              hidden = true
              closeStream()
              if (pollTimer !== null) {
                clearTimeout(pollTimer)
                pollTimer = null
              }
              return
            }
            hidden = false
            lastStreamFrameAt = 0
            refreshStatus()
          }

          async function refreshConfig() {
            try {
              var config = await fetchJson('/config')
              if (config && config.status) acceptStatus(config.status)
              patch({
                config: config,
                setup: config ? config.setup : snapshot.setup,
                workspaces: config ? config.workspaces : snapshot.workspaces,
                loading: false,
              })
              return config
            } catch (error) {
              // 旧版 host 还没有 /config：退回旧端点，避免升级期间整页失效。
              try {
                var values = await Promise.all([fetchJson('/setup'), fetchJson('/status')])
                var fallback = { setup: values[0], status: values[1], workspaces: null }
                acceptStatus(values[1])
                try { fallback.workspaces = await fetchJson('/workspaces') } catch (_) { /* 允许暂不可用 */ }
                patch({
                  config: null,
                  setup: fallback.setup,
                  workspaces: fallback.workspaces,
                  loading: false,
                })
                return fallback
              } catch (fallbackError) {
                patch({ loading: false, error: errorText(fallbackError) })
                return null
              }
            } finally {
              // refreshAll 以前会顺带调用 refreshStatus；改成 /config 后必须显式
              // 重新排期，否则初始状态不会再打开 SSE / 轮询。
              schedule()
            }
          }

          async function refreshSetup() {
            var config = await refreshConfig()
            return config ? config.setup : null
          }

          async function refreshWorkspaces() {
            var config = await refreshConfig()
            return config ? config.workspaces : null
          }

          function refreshAll() {
            if (inflight !== null) return inflight
            // /config 可能包含远端清单，不能让它挡住第一帧状态；先拿便宜的
            // /status 打开 SSE/轮询，再等聚合快照。
            if (snapshot.status === null) void refreshStatus()
            inflight = refreshConfig().then(function (config) {
              inflight = null
              return config
            }, function (error) {
              inflight = null
              patch({ error: errorText(error) })
              return null
            })
            return inflight
          }

          async function syncNow() {
            openStream()
            var result = await fetchJson('/sync', { method: 'POST', body: '{}' })
            if (result && result.status) acceptStatus(result.status)
            else await refreshStatus()
            return result
          }

          async function testConnection(serverUrl) {
            return fetchJson('/test', { method: 'POST', body: JSON.stringify({ serverUrl: serverUrl }) })
          }

          async function agreement() {
            return fetchJson('/agreement')
          }

          /** 用给定地址与 token 探测服务端（不落盘）。 */
          async function probe(serverUrl, token) {
            return fetchJson('/probe', {
              method: 'POST',
              body: JSON.stringify({ serverUrl: serverUrl, token: token }),
            })
          }

          /** 用给定口令验证能否解开云端数据。 */
          async function verifyPassphrase(serverUrl, token, passphrase) {
            return fetchJson('/verify-passphrase', {
              method: 'POST',
              body: JSON.stringify({ serverUrl: serverUrl, token: token, passphrase: passphrase }),
            })
          }

          /** 判断目标路径能直接绑定、需要建目录还是只能另选。 */
          async function resolveWorkspacePath(path) {
            return fetchJson('/workspaces/resolve', {
              method: 'POST',
              body: JSON.stringify({ path: path }),
            })
          }

          /** 必要时建目录并注册为 DSH 工作区。 */
          async function createWorkspace(path, title) {
            var result = await fetchJson('/workspaces/create', {
              method: 'POST',
              body: JSON.stringify({ path: path, title: title }),
            })
            await refreshWorkspaces()
            return result
          }

          /** 打开宿主目录选择器。 */
          async function pickDirectory() {
            return fetchJson('/directory/pick', { method: 'POST', body: '{}' })
          }

          async function correctCwd(sessionId, action) {
            var result = await fetchJson('/cwd', {
              method: 'POST',
              body: JSON.stringify({ sessionId: sessionId, action: action || 'fix' }),
            })
            await refreshStatus()
            return result
          }

          async function resolveBlocked(sessionId, action, createdAt, formatVersion) {
            var result = await fetchJson('/blocked', {
              method: 'POST',
              body: JSON.stringify({
                sessionId: sessionId,
                action: action,
                ...createdAt === undefined ? {} : { createdAt: createdAt },
                ...formatVersion === undefined ? {} : { formatVersion: formatVersion },
              }),
            })
            await refreshStatus()
            return result
          }

          async function prepareReplace(sessionId) {
            var plan = await fetchJson('/replace', {
              method: 'POST',
              body: JSON.stringify({ sessionId: sessionId }),
            })
            patch({ replacePlan: plan })
            return { ok: true, value: plan }
          }

          function dismissReplace() {
            patch({ replacePlan: null })
          }

          /** 打开统一会话详情卡片；气泡、底栏和列表保护共用。 */
          function openDetail(sessionId, mode) {
            var id = sessionId === null || sessionId === undefined ? '' : String(sessionId)
            if (id !== '') {
              if (detailCloseTimer !== null) {
                clearTimeout(detailCloseTimer)
                detailCloseTimer = null
              }
              patch({
                detailSessionId: id,
                detailMode: mode === 'diagnosis' ? 'diagnosis' : 'overview',
                detailClosing: false,
              })
            }
          }

          /** 关闭统一会话详情卡片。 */
          function closeDetail() {
            if (snapshot.detailSessionId === null || snapshot.detailClosing === true) return
            patch({ detailClosing: true })
            detailCloseTimer = setTimeout(function () {
              detailCloseTimer = null
              patch({ detailSessionId: null, detailClosing: false })
            }, 180)
          }

          /** 读取单会话的规划状态；详情卡片按需取一次。 */
          async function sessionStatus(sessionId) {
            return fetchJson('/session-status?id=' + encodeURIComponent(String(sessionId)))
          }

          /** 从服务器补齐当前会话缺失的附件。 */
          async function repairAttachments(sessionId) {
            var result = await fetchJson('/attachments/repair', {
              method: 'POST',
              body: JSON.stringify({ sessionId: String(sessionId) }),
            })
            invalidateLocalAttachment(String(sessionId))
            await refreshStatus()
            return result
          }

          async function bindWorkspace(workspaceKey, localPath) {
            var value = await fetchJson('/workspaces/bind', {
              method: 'POST',
              body: JSON.stringify({ workspaceKey: workspaceKey, localPath: localPath }),
            })
            await refreshWorkspaces()
            await refreshStatus()
            return { ok: true, value: value }
          }

          function toast(text, bad) {
            if (toastTimer !== null) clearTimeout(toastTimer)
            patch({ toast: { text: text, bad: bad === true, at: Date.now() } })
            toastTimer = setTimeout(function () { patch({ toast: null }) }, 4200)
          }

          function perfSnapshot() {
            return JSON.parse(JSON.stringify(clientPerf))
          }

          function dispose() {
            disposed = true
            if (pollTimer !== null) clearTimeout(pollTimer)
            clearWatchdog()
            if (streamAbort !== null) {
              var controller = streamAbort
              streamAbort = null
              controller.abort()
            }
            if (toastTimer !== null) clearTimeout(toastTimer)
            if (detailCloseTimer !== null) clearTimeout(detailCloseTimer)
            if (longTaskObserver !== null) {
              try { longTaskObserver.disconnect() } catch (ignored) { /* 已断开 */ }
              longTaskObserver = null
            }
            listeners.clear()
          }

          return {
            getSnapshot: getSnapshot,
            subscribe: subscribe,
            refreshAll: refreshAll,
            refreshConfig: refreshConfig,
            refreshStatus: refreshStatus,
            onVisibilityChange: onVisibilityChange,
            refreshSetup: refreshSetup,
            refreshWorkspaces: refreshWorkspaces,
            syncNow: syncNow,
            testConnection: testConnection,
            probe: probe,
            verifyPassphrase: verifyPassphrase,
            resolveWorkspacePath: resolveWorkspacePath,
            createWorkspace: createWorkspace,
            pickDirectory: pickDirectory,
            agreement: agreement,
            correctCwd: correctCwd,
            resolveBlocked: resolveBlocked,
            prepareReplace: prepareReplace,
            dismissReplace: dismissReplace,
            openDetail: openDetail,
            closeDetail: closeDetail,
            sessionStatus: sessionStatus,
            repairAttachments: repairAttachments,
            bindWorkspace: bindWorkspace,
            toast: toast,
            perfSnapshot: perfSnapshot,
            dispose: dispose,
          }
        }

        function useModel(model) {
          var pair = useState(function () { return model.getSnapshot() })
          useEffect(function () {
            return model.subscribe(function () { pair[1](model.getSnapshot()) })
          }, [model])
          return pair[0]
        }

        function useToast(model) {
          var state = useModel(model)
          return state.toast
        }

        return {
          createModel: createModel,
          useModel: useModel,
          useToast: useToast,
        }
      },
    }
  },
})
