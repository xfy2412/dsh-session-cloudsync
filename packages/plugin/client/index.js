// dsh-session-cloudsync 浏览器半边。
//
// - `plugins.bundle.config`：Plugins 页里的自定义设置页（连接、凭据、工作区、同步行为）。
// - `shell.overlay`：首启向导 + 顶部同步气泡。
// - 非敏感字段写 settings；token/passphrase 只写 `ctx.remote.credentials`。
//
// 本文件是手写 JS，不参与 `scripts/build.mjs` 的 TypeScript 转换；加载形态与
// dsh-time-reminder 一致。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  deps: [
    './client.gate.js',
  ],
  factory: function (require) {
    // 分块按拓扑序组装；新宿主由 deps 预登记，旧宿主由 require.async 按需下载。
    var CHUNKS = {
      runtime: './client.runtime.js',
      helpers: './client.helpers.js',
      styles: './client.styles.js',
      sessionState: './client.session-state.js',
      model: './client.model.js',
      ui: './client.ui.js',
      workspace: './client.workspace.js',
      settingsPanels: './client.settings-panels.js',
      settings: './client.settings.js',
      onboarding: './client.onboarding.js',
      detail: './client.detail.js',
      bubbleView: './client.bubble-view.js',
      bubble: './client.bubble.js',
      bar: './client.bar.js',
      notes: './client.notes.js',
    }
    var ORDER = ['runtime', 'helpers', 'styles', 'sessionState', 'model', 'ui', 'workspace', 'settingsPanels', 'settings', 'onboarding', 'detail', 'bubbleView', 'bubble', 'bar', 'notes']

    function compose(loaded) {
      var modules = {}
      ORDER.forEach(function (name) {
        modules[name] = loaded[name].create(modules)
      })
      return modules
    }

    function run(ctx, modules) {
      var _helpers = modules.helpers
      var errorText = _helpers.errorText
      var executionOfSession = _helpers.executionOfSession
      var OPEN_GUARD_MARK = _helpers.OPEN_GUARD_MARK
      var relationOfSession = _helpers.relationOfSession
      var sessionBlockReason = _helpers.sessionBlockReason
      var sessionState = _helpers.sessionState
      var sessionTargetId = _helpers.sessionTargetId
      var SETTINGS_NS = _helpers.SETTINGS_NS
      var _styles = modules.styles
      var CSS = _styles.CSS
      var _sessionState = modules.sessionState
      var SessionSyncTracker = _sessionState.SessionSyncTracker
      var _model = modules.model
      var createModel = _model.createModel
      var _settings = modules.settings
      var SyncSettingsPage = _settings.SyncSettingsPage
      var _onboarding = modules.onboarding
      var Onboarding = _onboarding.Onboarding
      var _detail = modules.detail
      var ReplaceDialog = _detail.ReplaceDialog
      var SessionDetailCard = _detail.SessionDetailCard
      var _bubble = modules.bubble
      var Bubble = _bubble.Bubble
      var SyncComposerGuard = _bubble.SyncComposerGuard
      var _bar = modules.bar
      var SessionSyncBar = _bar.SessionSyncBar
      var SyncRowHover = _bar.SyncRowHover
      var SyncRowMark = _bar.SyncRowMark
      var _notes = modules.notes
      var NOTES_TAB_ID = _notes.NOTES_TAB_ID
      var NotesGuideIcon = _notes.NotesGuideIcon
      var NotesPane = _notes.NotesPane
      var NotesTitle = _notes.NotesTitle


      var model = createModel()
      /** 会话标题来自客户端 session list；取不到时气泡退回短 ID。 */
      function sessionTitleOf(sessionId) {
        try {
          if (!ctx.sessions || !ctx.sessions.list || typeof ctx.sessions.list.getSnapshot !== 'function') return ''
          var summary = ctx.sessions.list.getSnapshot().byId[String(sessionId)]
          if (summary === undefined || summary === null) return ''
          return String(summary.title || '')
        } catch (error) {
          return ''
        }
      }
      var style = document.createElement('style')
      style.dataset.plugin = 'dsh-session-cloudsync'
      style.textContent = CSS
      document.head.appendChild(style)
      ctx.effect(function () { return function () { style.remove() } }, 'dsh-session-cloudsync: styles')
      ctx.effect(function () { return function () { model.dispose() } }, 'dsh-session-cloudsync: model')
      model.refreshAll()

      // 同步完成后让 DSH 客户端重新拉一次 session/list：拉取 attach 的会话、
      // 投影缓存里的标题和工作区分组才会进入已有窗口，而不需要用户手动刷新。
      var lastFinishedRunId = -1
      var lastSessionRefreshKey = ''
      function refreshSessionList() {
        try {
          if (!ctx.sessions || typeof ctx.sessions.refresh !== 'function') return
          var result = ctx.sessions.refresh()
          if (result && typeof result.catch === 'function') result.catch(function () {})
        } catch (error) {
          // 列表刷新失败不能影响同步状态界面。
        }
      }
      model.subscribe(function () {
        var status = model.getSnapshot().status
        if (!status || !status.run || status.run.state !== 'finished') return
        var sessions = Array.isArray(status.sessions) ? status.sessions : []
        var key = sessions.map(function (session) {
          var execution = executionOfSession(session)
          return [session.sessionId, relationOfSession(session), execution.phase || '',
            execution.outcome || '', execution.stage || '', execution.applied || ''].join(':')
        }).join('|')
        if (status.run.id !== lastFinishedRunId || key !== lastSessionRefreshKey) {
          lastFinishedRunId = status.run.id
          lastSessionRefreshKey = key
          refreshSessionList()
        }
      })

      var credentials = ctx.get('remote.credentials')
      var settings = ctx.get('remote.settings')
      var layout = ctx.get('layout')
      var conversation = ctx.get('conversation')
      var configForms = ctx.get('configForms')
      var configForm = configForms && typeof configForms.get === 'function'
        ? configForms.get(SETTINGS_NS)
        : null

      function setCredential(ref, value) {
        if (!credentials || typeof credentials.set !== 'function') {
          return Promise.resolve({ ok: false, message: '凭据服务不可用' })
        }
        return credentials.set(ref, value).then(function (result) {
          if (result && result.ok) return { ok: true }
          return { ok: false, message: result && result.error ? result.error.message : '凭据写入失败' }
        }, function (error) { return { ok: false, message: errorText(error) } })
      }

      function writeSettings(ops) {
        if (!settings || typeof settings.mutate !== 'function') {
          return Promise.resolve({ ok: false, message: '设置服务不可用' })
        }
        return settings.mutate(SETTINGS_NS, ops, undefined).then(function (result) {
          if (result && result.ok) return { ok: true }
          return { ok: false, message: result && result.error ? result.error.message : '设置写入失败' }
        }, function (error) { return { ok: false, message: errorText(error) } })
      }

      function openSettings() {
        // 优先打开本插件的 bundle 设置详情页；旧宿主没有 pluginNavigation 时退回插件列表。
        // pluginNavigation 由 ui-plugin-manager 在本页面有权限时提供，这里按可选服务读取。
        var navigation = ctx.get('pluginNavigation')
        if (navigation && typeof navigation.openBundle === 'function') {
          navigation.openBundle('dsh-session-cloudsync')
          return
        }
        if (layout && typeof layout.selectPanel === 'function') layout.selectPanel('plugins')
        else model.toast('请在 Plugins 页打开会话同步设置')
      }

      function setBlock(sessionId, reason) {
        if (!conversation || !conversation.blocks || typeof conversation.blocks.set !== 'function') return
        conversation.blocks.set(sessionId, reason === null ? undefined : { reason: reason })
      }

      function rowBlockReason(target) {
        if (!target || typeof target.closest !== 'function') return null
        if (target.closest('button, [role="button"], [role="menu"], [role="menuitem"], [data-seat]')) return null
        var row = target.closest('[data-row-key^="session:"]')
        if (row === null) return null
        var key = row.getAttribute('data-row-key') || ''
        var sessionId = key.slice('session:'.length)
        if (sessionId === '') return null
        return sessionBlockReason(model.getSnapshot().status, sessionId, true)
      }

      /**
       * 分叉拦截优先打开统一详情卡片；其他拦截仍用 toast。
       * @param sessionId - 目标会话。
       * @returns 是否打开了详情卡片。
       */
      function openBlockedDetail(sessionId) {
        var state = sessionState(model.getSnapshot().status, sessionId)
        if (!state.blocked && !(state.task && state.task.state === 'blocked')) return false
        model.openDetail(sessionId, 'diagnosis')
        return true
      }

      function interceptRow(event) {
        var reason = rowBlockReason(event.target)
        if (reason === null) return
        event.preventDefault()
        event.stopImmediatePropagation()
        var row = event.target.closest && event.target.closest('[data-row-key^="session:"]')
        var sessionId = row === null || row === undefined ? '' : String(row.getAttribute('data-row-key') || '').slice('session:'.length)
        if (sessionId === '' || !openBlockedDetail(sessionId)) model.toast(reason, true)
      }

      function interceptKeydown(event) {
        if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return
        interceptRow(event)
      }

      ctx.effect(function () {
        document.addEventListener('click', interceptRow, true)
        document.addEventListener('pointerdown', interceptRow, true)
        document.addEventListener('keydown', interceptKeydown, true)
        return function () {
          document.removeEventListener('click', interceptRow, true)
          document.removeEventListener('pointerdown', interceptRow, true)
          document.removeEventListener('keydown', interceptKeydown, true)
        }
      }, 'dsh-session-cloudsync: row interception')

      /**
       * 包一层 uiWorkspace.openSession，覆盖搜索结果/schedule/feedback 等没有
       * data-row-key 的入口。只做同步拦/放，不 await；探测/安装失败一律放行。
       */
      function installOpenGuard(workspace) {
        if (workspace === null || typeof workspace !== 'object'
          || typeof workspace.openSession !== 'function') return undefined
        var previous = workspace[OPEN_GUARD_MARK]
        if (previous && typeof previous.restore === 'function' && previous.wrapper === workspace.openSession) {
          try { previous.restore() } catch (error) { /* 旧 guard 清理失败不应阻塞新 guard */ }
        }
        var original = workspace.openSession
        var own = Object.prototype.hasOwnProperty.call(workspace, 'openSession')
        function uninstall() {
          try {
            if (workspace.openSession === wrapper) {
              if (own) workspace.openSession = original
              else delete workspace.openSession
            }
          } catch (error) { /* 恢复失败只影响 HMR，保持 fail-open */ }
          try {
            if (workspace[OPEN_GUARD_MARK] === guard) delete workspace[OPEN_GUARD_MARK]
          } catch (error) { /* 标记清理失败不影响运行 */ }
        }
        function wrapper(target) {
          var sessionId = sessionTargetId(target)
          if (sessionId !== null) {
            var reason = sessionBlockReason(model.getSnapshot().status, sessionId, true)
            if (reason !== null) {
              if (!openBlockedDetail(sessionId)) model.toast(reason, true)
              return undefined
            }
          }
          return original.apply(this, arguments)
        }
        var guard = { wrapper: wrapper, restore: uninstall }
        try {
          workspace.openSession = wrapper
          if (workspace.openSession !== wrapper) throw new Error('openSession 不可写')
          workspace[OPEN_GUARD_MARK] = guard
        } catch (error) {
          uninstall()
          console.warn('dsh-session-cloudsync: uiWorkspace.openSession guard 不可用，回退 DOM 拦截', error)
          return undefined
        }
        return function () {
          if (workspace[OPEN_GUARD_MARK] === guard) uninstall()
        }
      }

      function installOpenGuardFrom(scope) {
        var workspace = null
        try {
          workspace = typeof scope.get === 'function' ? scope.get('uiWorkspace') : scope.uiWorkspace
        } catch (error) {
          workspace = null
        }
        if (workspace === null || workspace === undefined) return
        var restore = installOpenGuard(workspace)
        if (restore === undefined) return
        if (typeof scope.effect === 'function') {
          scope.effect(function () { return restore }, 'dsh-session-cloudsync: openSession guard')
        }
      }

      if (typeof ctx.inject === 'function') {
        try { ctx.inject(['uiWorkspace'], installOpenGuardFrom) } catch (error) {
          console.warn('dsh-session-cloudsync: 无法探测 uiWorkspace，回退 DOM 拦截', error)
        }
      } else {
        installOpenGuardFrom(ctx)
      }

      /**
       * 订阅官方 Session 的本地事件窗口和 openTurn，发布 localLastSeq/tailOpen。
       * 这是底栏替代 /session-status 轮询的本地数据源。
       */
      function observeLocalSession(sessionId, publish) {
        if (sessionId === '') return undefined
        var binding
        try {
          binding = ctx.sessions && typeof ctx.sessions.binding === 'function'
            ? ctx.sessions.binding(sessionId)
            : undefined
        } catch (error) {
          binding = undefined
        }
        if (!binding || !binding.eventSource) {
          publish({ sessionId: sessionId, localLastSeq: null, tailOpen: false, live: false, revision: 0 })
          return undefined
        }
        var eventSource = binding.eventSource
        var lastSeq = null
        var tailOpen = false
        var revision = 0
        function conversationOf() {
          try {
            var service = ctx.get('uiConversation')
            return service && typeof service.binding === 'function' ? service.binding(binding) : undefined
          } catch (error) {
            return undefined
          }
        }
        function publishState() {
          publish({
            sessionId: sessionId,
            localLastSeq: lastSeq,
            tailOpen: tailOpen,
            live: true,
            revision: revision,
          })
        }
        function readTail() {
          var conversation = conversationOf()
          try {
            var open = conversation && conversation.openTurn
              ? conversation.openTurn.getSnapshot()
              : undefined
            tailOpen = open !== undefined && open !== null
          } catch (error) {
            tailOpen = false
          }
        }
        function readAll() {
          var snapshot = eventSource.getSnapshot()
          revision = typeof snapshot.revision === 'number' ? snapshot.revision : 0
          lastSeq = null
          var entries = Array.isArray(snapshot.entries) ? snapshot.entries : []
          for (var index = entries.length - 1; index >= 0; index -= 1) {
            var entry = entries[index]
            if (entry && entry.type === 'event' && entry.event && typeof entry.event.seq === 'number') {
              lastSeq = entry.event.seq
              break
            }
          }
          readTail()
          publishState()
        }
        function onEvents() {
          var snapshot = eventSource.getSnapshot()
          revision = typeof snapshot.revision === 'number' ? snapshot.revision : revision
          var change = snapshot.change
          if (change && change.kind === 'append' && Array.isArray(change.entries)) {
            for (var index = change.entries.length - 1; index >= 0; index -= 1) {
              var entry = change.entries[index]
              if (entry && entry.type === 'event' && entry.event && typeof entry.event.seq === 'number') {
                lastSeq = entry.event.seq
                break
              }
            }
          } else {
            readAll()
            return
          }
          readTail()
          publishState()
        }
        var stopEvents = eventSource.subscribe(onEvents)
        var stopOpen
        var conversation = conversationOf()
        if (conversation && conversation.openTurn && typeof conversation.openTurn.subscribe === 'function') {
          stopOpen = conversation.openTurn.subscribe(function () { readTail(); publishState() })
        }
        readAll()
        return function () {
          if (typeof stopOpen === 'function') stopOpen()
          stopEvents()
        }
      }

      ctx.slots.inject('conversation.input.dock', function* () {
        yield ctx.slots.register({
          name: 'conversation.input.dock', id: 'session-cloudsync-guard', order: 90,
          inject: function () { return { model: model, setBlock: setBlock } },
        }, SyncComposerGuard)
        // 会话作用域的发布器：底栏靠它知道当前会话。
        yield ctx.slots.register({
          name: 'conversation.input.dock', id: 'session-cloudsync-active-session', order: 95,
          inject: function () { return { observe: observeLocalSession } },
        }, SessionSyncTracker)
      })

      // 会话同步状态条：老版本 DSH 没有 shell.bottom 槽位时静默降级。
      try {
        ctx.slots.inject('shell.bottom', function* () {
          yield ctx.slots.register({
            name: 'shell.bottom', id: 'session-cloudsync-bar', order: 40,
            inject: function () { return { model: model, openSettings: openSettings } },
          }, SessionSyncBar)
        })
      } catch (error) {
        // 没有该槽位：不显示状态条，其余功能不受影响。
      }

      ctx.slots.inject('sidebar.session.row.leading', function () {
        return ctx.slots.register({
          name: 'sidebar.session.row.leading', id: 'session-cloudsync-mark', order: 50,
          inject: function () { return { model: model } },
        }, SyncRowMark)
      })

      ctx.slots.inject('sidebar.session.row.hover', function () {
        return ctx.slots.register({
          name: 'sidebar.session.row.hover', id: 'session-cloudsync-hover', order: 50,
          inject: function () { return { model: model } },
        }, SyncRowHover)
      })

      ctx.slots.inject('plugins.bundle.config', function () {
        return ctx.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-session-cloudsync',
          inject: function () {
            return {
              model: model,
              form: configForm,
              setCredential: setCredential,
              writeSettings: writeSettings,
              openSettings: openSettings,
              titleOf: sessionTitleOf,
            }
          },
        }, SyncSettingsPage)
      })

      ctx.slots.inject('shell.overlay', function* () {
        yield ctx.slots.register({
          name: 'shell.overlay', id: 'dsh-session-cloudsync-onboarding', order: 20,
          inject: function () { return { model: model, setCredential: setCredential, writeSettings: writeSettings, titleOf: sessionTitleOf } },
        }, Onboarding)
        yield ctx.slots.register({
          name: 'shell.overlay', id: 'dsh-session-cloudsync-bubble', order: 30,
          inject: function () { return { model: model, openSettings: openSettings, titleOf: sessionTitleOf } },
        }, Bubble)
        yield ctx.slots.register({
          name: 'shell.overlay', id: 'dsh-session-cloudsync-detail', order: 35,
          inject: function () { return { model: model, titleOf: sessionTitleOf } },
        }, SessionDetailCard)
        yield ctx.slots.register({
          name: 'shell.overlay', id: 'dsh-session-cloudsync-replace', order: 40,
          inject: function () { return { model: model } },
        }, ReplaceDialog)
      })

      // 右侧栏笔记：guide 卡片 + tab 内容；老宿主没有 sidebarRightTabs 时跳过。
      if (typeof ctx.inject === 'function') {
        try {
          ctx.inject(['sidebarRightTabs'], function (scope) {
            var service = typeof scope.get === 'function' ? scope.get('sidebarRightTabs') : scope.sidebarRightTabs
            if (service === undefined || service === null || typeof service.register !== 'function') return
            var dispose = service.register({
              id: NOTES_TAB_ID,
              kind: NOTES_TAB_ID,
              title: function () { return '笔记' },
              guide: [{
                id: NOTES_TAB_ID,
                order: 35,
                title: function () { return '笔记' },
                description: function () { return '本会话、本工作区和全局的长期笔记'; },
                icon: NotesGuideIcon,
              }],
            })
            if (typeof scope.effect === 'function') {
              scope.effect(function () { return dispose }, 'dsh-session-cloudsync: notes tab type')
            }
            ctx.slots.inject('sidebar.right.pane.tab', function () {
              return ctx.slots.register({
                name: 'sidebar.right.pane.tab', key: NOTES_TAB_ID,
              }, NotesPane)
            })
            ctx.slots.inject('sidebar.right.pane.tab.title', function () {
              return ctx.slots.register({
                name: 'sidebar.right.pane.tab.title', key: NOTES_TAB_ID,
              }, NotesTitle)
            })
          })
        } catch (error) {
          console.warn('dsh-session-cloudsync: 右侧栏笔记不可用', error)
        }
      }

    }

    function compatibility() {
      return fetch('/api/session-cloudsync/compatibility', {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      }).then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      }).then(function (body) {
        if (!body || body.ok !== true || !body.value || typeof body.value.compatible !== 'boolean') {
          throw new Error('兼容性状态格式不正确')
        }
        return body.value
      }).catch(function () {
        return {
          schemaVersion: 1,
          compatible: false,
          reason: 'unknown',
          pluginVersion: 'unknown',
          dshVersion: null,
          supportedRange: null,
        }
      })
    }

    function showGate(ctx, status) {
      return require.async('./client.gate.js').then(function (chunk) {
        chunk.create({}).show(ctx, status)
      })
    }

    function apply(ctx) {
      return compatibility().then(function (status) {
        if (status.compatible !== true) return showGate(ctx, status)
        return Promise.all(ORDER.map(function (name) {
          return require.async(CHUNKS[name])
        })).then(function (list) {
          var loaded = {}
          ORDER.forEach(function (name, index) { loaded[name] = list[index] })
          run(ctx, compose(loaded))
        })
      })
    }

    return { inject: ['slots', 'sessions'], apply: apply }
  },
})
