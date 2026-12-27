// dsh-session-cloudsync 浏览器分块：会话当前选中态、本机附件状态缓存与发布器。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.session-state.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var React = _runtime.React
        var _helpers = imports.helpers
        var fetchJson = _helpers.fetchJson

        // —— 会话同步状态条（shell.bottom）——
        // 底栏是 root 作用域拿不到会话，所以由 dock（会话作用域）发布当前会话 id。
        var activeSessionId = ''
        var activeSessionListeners = []
        var activeSessionLocal = { sessionId: '', localLastSeq: null, tailOpen: false, live: false, revision: 0 }
        var activeSessionLocalListeners = []

        /** 发布当前会话 id，通知所有订阅者。 */
        function publishActiveSession(next) {
          var value = typeof next === 'string' ? next : ''
          if (value === activeSessionId) return
          activeSessionId = value
          activeSessionListeners.forEach(function (listener) { listener(value) })
        }

        /** 发布当前会话的官方本地事件状态（seq/tail/live）。 */
        function publishActiveSessionLocal(next) {
          if (next === null || typeof next !== 'object') return
          if (next.sessionId === activeSessionLocal.sessionId
            && next.localLastSeq === activeSessionLocal.localLastSeq
            && next.tailOpen === activeSessionLocal.tailOpen
            && next.live === activeSessionLocal.live
            && next.revision === activeSessionLocal.revision) return
          activeSessionLocal = next
          activeSessionLocalListeners.forEach(function (listener) { listener(next) })
        }

        /** 订阅当前会话 id。 */
        function useActiveSession() {
          var pair = React.useState(activeSessionId)
          React.useEffect(function () {
            function listener(value) { pair[1](value) }
            activeSessionListeners.push(listener)
            listener(activeSessionId)
            return function () {
              var at = activeSessionListeners.indexOf(listener)
              if (at >= 0) activeSessionListeners.splice(at, 1)
            }
          }, [])
          return pair[0]
        }

        /** 订阅官方本地事件状态。 */
        function useActiveSessionLocal() {
          var pair = React.useState(activeSessionLocal)
          React.useEffect(function () {
            function listener(value) { pair[1](value) }
            activeSessionLocalListeners.push(listener)
            listener(activeSessionLocal)
            return function () {
              var at = activeSessionLocalListeners.indexOf(listener)
              if (at >= 0) activeSessionLocalListeners.splice(at, 1)
            }
          }, [])
          return pair[0]
        }

        /**
         * 切换会话时的本机附件预检。只访问一次 /attachments/local-status，
         * 结果按 sessionId 缓存；修复成功后显式失效，不设 TTL、不做周期扫描。
         */
        var localAttachmentCache = new Map()
        var localAttachmentInflight = new Map()
        var localAttachmentListeners = new Set()

        function notifyLocalAttachment(sessionId) {
          localAttachmentListeners.forEach(function (listener) {
            if (listener.sessionId === sessionId) listener.notify()
          })
        }

        function invalidateLocalAttachment(sessionId) {
          if (localAttachmentCache.delete(sessionId)) {
            notifyLocalAttachment(sessionId)
            ensureLocalAttachmentStatus(sessionId)
          }
        }

        function ensureLocalAttachmentStatus(sessionId) {
          if (sessionId === '' || localAttachmentCache.has(sessionId) || localAttachmentInflight.has(sessionId)) return
          var request = fetchJson('/attachments/local-status?sessionId=' + encodeURIComponent(sessionId)).then(function (value) {
            localAttachmentInflight.delete(sessionId)
            localAttachmentCache.set(sessionId, { data: value || null, error: null })
            notifyLocalAttachment(sessionId)
            return value
          }, function (error) {
            localAttachmentInflight.delete(sessionId)
            localAttachmentCache.set(sessionId, {
              data: null,
              error: error && error.message ? String(error.message) : '附件状态读取失败',
            })
            notifyLocalAttachment(sessionId)
            return null
          })
          localAttachmentInflight.set(sessionId, request)
        }

        /** 订阅某个会话的本机附件预检结果。 */
        function useLocalAttachmentStatus(sessionId) {
          var pair = React.useState(function () { return localAttachmentCache.get(sessionId) || null })
          React.useEffect(function () {
            var listener = {
              sessionId: sessionId,
              notify: function () { pair[1](localAttachmentCache.get(sessionId) || null) },
            }
            localAttachmentListeners.add(listener)
            ensureLocalAttachmentStatus(sessionId)
            return function () { localAttachmentListeners.delete(listener) }
          }, [sessionId])
          return pair[0]
        }

        /** 不可见组件：把当前会话 id 和本地事件状态发布给底栏。 */
        function SessionSyncTracker(props) {
          var session = props.session
          var sessionId = session && session.sessionId ? String(session.sessionId) : ''
          React.useEffect(function () {
            ensureLocalAttachmentStatus(sessionId)
            publishActiveSession(sessionId)
            var stop = typeof props.observe === 'function' ? props.observe(sessionId, publishActiveSessionLocal) : undefined
            return function () {
              if (typeof stop === 'function') stop()
              publishActiveSession('')
              publishActiveSessionLocal({ sessionId: '', localLastSeq: null, tailOpen: false, live: false, revision: 0 })
            }
          }, [sessionId])
          return null
        }

        return {
          useActiveSession: useActiveSession,
          useActiveSessionLocal: useActiveSessionLocal,
          invalidateLocalAttachment: invalidateLocalAttachment,
          ensureLocalAttachmentStatus: ensureLocalAttachmentStatus,
          useLocalAttachmentStatus: useLocalAttachmentStatus,
          SessionSyncTracker: SessionSyncTracker,
        }
      },
    }
  },
})
