// dsh-session-cloudsync 浏览器分块：底栏会话状态条与侧栏行标记。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.bar.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h
        var React = _runtime.React
        var _helpers = imports.helpers
        var fetchJson = _helpers.fetchJson
        var leaseErrorText = _helpers.leaseErrorText
        var sessionBlockReason = _helpers.sessionBlockReason
        var sessionState = _helpers.sessionState
        var shortDisplaySessionId = _helpers.shortDisplaySessionId
        var stageLabel = _helpers.stageLabel
        var taskOf = _helpers.taskOf
        var sessionBarStateOf = _helpers.sessionBarStateOf
        var scopeOptimisticSettled = _helpers.scopeOptimisticSettled
        var _sessionState = imports.sessionState
        var ensureLocalAttachmentStatus = _sessionState.ensureLocalAttachmentStatus
        var invalidateLocalAttachment = _sessionState.invalidateLocalAttachment
        var useActiveSession = _sessionState.useActiveSession
        var useActiveSessionLocal = _sessionState.useActiveSessionLocal
        var useLocalAttachmentStatus = _sessionState.useLocalAttachmentStatus
        var _model = imports.model
        var useModel = _model.useModel

        var SYNC_BAR_STYLE = {
          bar: {
            height: '32px', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '10px',
            padding: '0 12px', borderTop: '1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.28))',
            background: 'var(--dsw-alias-bg-layer-1, #17171c)',
            color: 'var(--dsw-alias-label-secondary, #c3c7cf)',
            font: '12px/1 ui-sans-serif, system-ui, sans-serif', whiteSpace: 'nowrap', overflow: 'hidden',
          },
          dot: { width: '7px', height: '7px', borderRadius: '4px', flex: '0 0 auto' },
          label: { fontWeight: 600, color: 'var(--dsw-alias-label-primary, #e6e8ec)' },
          id: { opacity: 0.45, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
          nums: {
            display: 'flex', flexDirection: 'column', gap: '1px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            fontSize: '10.5px', lineHeight: 1.15, opacity: 0.8,
          },
          chip: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px', padding: '0 6px', borderRadius: '4px' },
          button: { height: '22px', padding: '0 9px', borderRadius: '6px', cursor: 'pointer', font: '11px/1 ui-sans-serif, system-ui', border: '1px solid transparent' },
          primary: { background: 'var(--dsw-alias-interactive-bg-accent, #3d6ff0)', color: '#fff' },
          disabled: { background: 'rgba(127,127,127,.14)', color: 'inherit', opacity: 0.45, cursor: 'default' },
        }

        /**
         * 双细条：绿色是共同前缀，尾段是差值（本地领先橙、远端领先蓝）。
         * @param localLast - 本地末序号。
         * @param remoteLast - 远端末序号。
         * @returns 元素。
         */
        function syncMeterRows(localLast, remoteLast) {
          var diff = localLast - remoteLast
          var deltaPx = diff === 0
            ? 0
            : Math.max(6, Math.round((Math.abs(diff) / Math.max(localLast, remoteLast, 1)) * 100))
          var green = { height: '3px', borderRadius: '2px', background: '#3fb950', flex: '1 1 auto' }
          function tip(color) {
            return h('span', { style: { height: '3px', borderRadius: '2px', background: color, flex: '0 0 ' + deltaPx + 'px' } })
          }
          function row(key, color) {
            return h('span', { key: key, style: { display: 'flex', gap: '2px', width: '100px' } },
              h('span', { style: green }),
              diff > 0 && key === 'local' ? tip('#d29922') : null,
              diff < 0 && key === 'remote' ? tip('#58a6ff') : null)
          }
          return h('span', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, row('local'), row('remote'))
        }

        /**
         * 会话级同步状态条：跟随当前会话，右对齐贴在 shell.bottom。
         * @param props - 槽位属性（含 model）。
         */
        function SessionSyncBar(props) {
          var state = useModel(props.model)
          var sessionId = useActiveSession()
          var local = useActiveSessionLocal()
          var localAttachments = useLocalAttachmentStatus(sessionId)
          var viewStatePair = React.useState({ sessionId: '', loading: false, value: null, error: null })
          var viewState = viewStatePair[0]
          var setViewState = viewStatePair[1]
          var scopePair = React.useState(null)
          var scopeOptimistic = scopePair[0]
          var setScopeOptimistic = scopePair[1]
          var scopeBusyPair = React.useState(false)
          var scopeBusy = scopeBusyPair[0]
          var setScopeBusy = scopeBusyPair[1]
          var pushBusyPair = React.useState(false)
          var pushBusy = pushBusyPair[0]
          var setPushBusy = pushBusyPair[1]
          var repairBusyPair = React.useState(false)
          var repairBusy = repairBusyPair[0]
          var setRepairBusy = repairBusyPair[1]
          var tickPair = React.useState(0)
          var tick = tickPair[0]
          var setTick = tickPair[1]
          var dialogPair = React.useState(null)
          var dialog = dialogPair[0]
          var setDialog = dialogPair[1]
          var collapsedPair = React.useState(function () {
            try { return localStorage.getItem('dssync.bar.collapsed') === '1' } catch (error) { return false }
          })
          var collapsed = collapsedPair[0]
          var setCollapsed = collapsedPair[1]
          var viewRequestRef = React.useRef(0)
          var scopePendingRef = React.useRef(false)
          var pushingRef = React.useRef(false)
          var detailPair = React.useState(false)
          var showDetail = detailPair[0]
          var setShowDetail = detailPair[1]
          var attachmentOpenPair = React.useState(false)
          var attachmentOpen = attachmentOpenPair[0]
          var setAttachmentOpen = attachmentOpenPair[1]
          var attachmentStatePair = React.useState({ loading: false, data: null, error: null })
          var attachmentState = attachmentStatePair[0]
          var setAttachmentState = attachmentStatePair[1]
          var attachmentNoticePair = React.useState(null)
          var attachmentNotice = attachmentNoticePair[0]
          var setAttachmentNotice = attachmentNoticePair[1]

          /** 收起/展开底栏，记住选择。 */
          function toggleCollapsed() {
            try { localStorage.setItem('dssync.bar.collapsed', collapsed ? '0' : '1') } catch (error) { /* 忽略 */ }
            if (collapsed) setTick(tick + 1)
            setCollapsed(!collapsed)
          }

          /**
           * 读取当前会话的既有 planning 视图；请求状态与统一快照分开保存。
           * @param id - 会话 id。
           * @param isCancelled - 本次请求是否已过期的检查函数。
           */
          function loadSessionView(id, isCancelled) {
            var requestId = viewRequestRef.current + 1
            viewRequestRef.current = requestId
            setViewState(function (previous) {
              if (previous.sessionId === id) {
                return Object.assign({}, previous, { loading: true, error: null })
              }
              return { sessionId: id, loading: true, value: null, error: null }
            })
            fetchJson('/session-status?id=' + encodeURIComponent(id)).then(function (value) {
              if (isCancelled() || requestId !== viewRequestRef.current) return
              setViewState({ sessionId: id, loading: false, value: value || null, error: null })
              setScopeOptimistic(function (previous) {
                if (scopeOptimisticSettled(previous, id, value)) return null
                return previous
              })
            }, function (error) {
              if (isCancelled() || requestId !== viewRequestRef.current) return
              setViewState({
                sessionId: id,
                loading: false,
                value: null,
                error: error || { message: '同步状态读取失败' },
              })
            })
          }

          React.useEffect(function () {
            if (sessionId === '') {
              setViewState({ sessionId: '', loading: false, value: null, error: null })
              return undefined
            }
            ensureLocalAttachmentStatus(sessionId)
            var cancelled = false
            loadSessionView(sessionId, function () { return cancelled })
            // 本地 seq/tail 由官方 eventSource/openTurn 推送；这里只在挂载、操作和
            // 全局 SSE 状态变化时补远端规划字段，不再固定 2 秒轮询。
            return function () {
              cancelled = true
            }
          }, [sessionId, tick, state.setup && state.setup.configured])

          React.useEffect(function () {
            setScopeOptimistic(null)
            setAttachmentOpen(false)
            setAttachmentState({ loading: false, data: null, error: null })
            setAttachmentNotice(null)
          }, [sessionId])

          React.useEffect(function () {
            if (sessionId === '') return undefined
            var version = state.status && typeof state.status.statusVersion === 'number'
              ? state.status.statusVersion
              : 0
            if (version === 0) return undefined
            var cancelled = false
            var timer = setTimeout(function () {
              loadSessionView(sessionId, function () { return cancelled })
            }, 250)
            return function () {
              cancelled = true
              clearTimeout(timer)
            }
          }, [sessionId, state.status && state.status.statusVersion])

          var scopeOptimisticActive = scopeOptimistic !== null && scopeOptimistic.sessionId === sessionId
          var barState = sessionBarStateOf(state, sessionId, viewState)
          // 刚把会话加入上传时，新规划结果回来前仍保留开关，而不是闪回未纳入上传。
          if (scopeOptimisticActive && barState.mode === 'loading') {
            barState = scopeBusy
              ? { mode: 'not-in-scope', label: '正在更新上传范围…', title: '正在更新上传范围', action: 'scope' }
              : { mode: 'not-in-scope', label: '正在刷新同步状态…', title: '上传范围已更新，正在刷新会话状态', action: 'scope' }
          }
          var view = barState.mode === 'ready' && viewState.sessionId === sessionId ? viewState.value : null
          if (view !== null && local.sessionId === sessionId) {
            view = Object.assign({}, view, {
              localLastSeq: local.live === true && local.localLastSeq !== null ? local.localLastSeq : view.localLastSeq,
              tailOpen: local.live === true ? local.tailOpen === true : view.tailOpen,
              live: local.live === true ? true : view.live,
            })
          }
          var scopeUpdating = scopeBusy || scopeOptimisticActive
          var currentUpload = scopeOptimisticActive
            ? scopeOptimistic.upload === true
            : view !== null && view.upload === true

          /** 重新拉一次状态（动作完成后）。 */
          function reload() { setTick(tick + 1) }

          /** 读取失败时重试当前会话状态；同时刷新共享快照的运行态。 */
          function retryBar() {
            var result = props.model && typeof props.model.refreshStatus === 'function'
              ? props.model.refreshStatus()
              : null
            if (result && typeof result.catch === 'function') result.catch(function () { /* 刷新状态失败由快照自行记录 */ })
            reload()
          }

          /**
           * 切换「上传本会话」；未绑定工作区时后端返回 needs-binding 交给弹窗。
           * @param choice - 绑定的 workspaceKey，或 'create' 按本地路径新建。
           */
          function scope(choice) {
            if (scopeUpdating || pushBusy || scopePendingRef.current || pushingRef.current) return
            scopePendingRef.current = true
            // 让切换前发出的 session-status 响应作废，避免旧规划覆盖本次结果。
            viewRequestRef.current += 1
            var enabled = !currentUpload
            setScopeOptimistic({ sessionId: sessionId, upload: enabled })
            setScopeBusy(true)
            var body = { sessionId: sessionId, enabled: enabled }
            if (choice !== undefined) body.choice = choice
            fetchJson('/session-scope', { method: 'POST', body: JSON.stringify(body) }).then(function (result) {
              scopePendingRef.current = false
              setScopeBusy(false)
              if (result && result.status === 'needs-binding') {
                setScopeOptimistic(null)
                setDialog(result)
                return
              }
              if (result && result.status === 'error') setScopeOptimistic(null)
              setDialog(result && result.status === 'error' ? result : null)
              reload()
            }, function (error) {
              scopePendingRef.current = false
              setScopeBusy(false)
              setScopeOptimistic(null)
              setDialog({ status: 'error', message: error && error.message ? String(error.message) : '写入失败' })
            })
          }

          /**
           * 「上传本会话」开关；未纳入同步时也要能打开，所以两个分支共用。
           * @param upload - 当前是否在白名单里。
           */
          function scopeSwitch(upload) {
            var scopeLocked = scopeUpdating || pushBusy
            return h('span', {
              className: 'dssync-bar-scope',
              style: {
                display: 'flex', alignItems: 'center', gap: '7px', paddingLeft: '10px',
                borderLeft: '1px solid rgba(127,127,127,.22)',
                cursor: scopeLocked ? 'default' : 'pointer',
                opacity: scopeLocked ? 0.72 : 1,
              },
              onClick: function () { scope(undefined) },
              title: scopeBusy
                ? '正在写入上传范围…'
                : scopeOptimisticActive
                  ? '正在刷新同步状态…'
                  : pushBusy ? '正在推送，暂不能修改上传范围' : '上传本会话（等价于设置页的会话列表）',
            },
            h('span', { style: { fontSize: '11px', opacity: 0.7 } }, '上传本会话'),
            h('span', {
              style: {
                position: 'relative', width: '30px', height: '16px', borderRadius: '9px',
                background: upload ? '#3d6ff0' : 'rgba(127,127,127,.35)',
                transition: 'background .15s', flex: '0 0 auto',
              },
            }, h('span', {
              style: {
                position: 'absolute', top: '2px', left: upload ? '16px' : '2px',
                width: '12px', height: '12px', borderRadius: '6px', background: '#fff',
                transition: 'left .15s', boxShadow: '0 1px 2px rgba(0,0,0,.4)',
              },
            })))
          }

          /** 底栏浮层：上传范围绑定/确认或错误提示；所有底栏分支共用。 */
          function dialogCard() {
            if (dialog === null) return null
            return h('div', {
              style: {
                position: 'fixed', right: '14px', bottom: '40px', width: '320px', zIndex: 2147483000,
                padding: '11px 12px', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1, #1b1b20)',
                border: '1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.3))',
                boxShadow: '0 12px 32px rgba(0,0,0,.5)', whiteSpace: 'normal', lineHeight: 1.5,
                fontSize: '12px', color: 'var(--dsw-alias-label-primary, #e6e8ec)',
              },
            }, dialog.status === 'needs-binding'
              ? h('div', null,
                h('div', { style: { fontWeight: 600, marginBottom: '6px' } }, '「' + dialog.path + '」还没绑定远程工作区'),
                h('div', { style: { opacity: 0.7, marginBottom: '8px' } },
                  dialog.willCreateNew
                    ? '远端还没有可用工作区：确认后会按本地路径新建一个。'
                    : '选一个要绑定到的远程工作区：'),
                (dialog.candidates || []).map(function (candidate) {
                  return h('button', {
                    key: candidate.key,
                    type: 'button',
                    onClick: function () { scope(candidate.key) },
                    style: {
                      display: 'block', width: '100%', marginBottom: '4px', height: '24px', borderRadius: '6px',
                      border: '1px solid rgba(127,127,127,.3)', background: 'transparent', color: 'inherit',
                      cursor: 'pointer', font: '11px/1 ui-sans-serif, system-ui',
                    },
                  }, candidate.label + ' · ' + candidate.sessions + ' 个会话')
                }),
                h('div', { style: { display: 'flex', gap: '6px', marginTop: '8px' } },
                  h('button', {
                    type: 'button',
                    onClick: function () { scope('create') },
                    style: Object.assign({}, SYNC_BAR_STYLE.button, SYNC_BAR_STYLE.primary),
                  }, '按本地路径新建'),
                  h('button', {
                    type: 'button',
                    onClick: function () { setDialog(null) },
                    style: Object.assign({}, SYNC_BAR_STYLE.button, { border: '1px solid rgba(127,127,127,.3)' }),
                  }, '取消')))
              : dialog.status === 'confirm'
                ? h('div', null,
                  h('div', { style: { marginBottom: '8px' } }, dialog.message),
                  h('div', { style: { display: 'flex', gap: '6px' } },
                    h('button', {
                      type: 'button',
                      onClick: function () { setDialog(null); pushNow() },
                      style: Object.assign({}, SYNC_BAR_STYLE.button, { background: 'rgba(248,81,73,.9)', color: '#fff' }),
                    }, '继续推送'),
                    h('button', {
                      type: 'button',
                      onClick: function () { setDialog(null) },
                      style: Object.assign({}, SYNC_BAR_STYLE.button, { border: '1px solid rgba(127,127,127,.3)' }),
                    }, '取消')))
                : h('div', null,
                  h('div', { style: { marginBottom: '8px' } }, dialog.message || '操作失败'),
                  h('button', {
                    type: 'button',
                    onClick: function () { setDialog(null) },
                    style: Object.assign({}, SYNC_BAR_STYLE.button, { border: '1px solid rgba(127,127,127,.3)' }),
                  }, '关闭')))
          }

          /**
           * 附件面板只在展开时查询；不参与底栏状态轮询。
           */
          function loadAttachmentStatus() {
            if (sessionId === '') return
            setAttachmentState(function (previous) {
              return { loading: true, data: previous.data, error: null }
            })
            fetchJson('/attachments/status?sessionId=' + encodeURIComponent(sessionId)).then(function (data) {
              setAttachmentState({ loading: false, data: data, error: null })
            }, function (error) {
              setAttachmentState(function (previous) {
                return { loading: false, data: previous.data, error: error && error.message ? String(error.message) : '附件状态读取失败' }
              })
            })
          }

          function toggleAttachments() {
            var next = !attachmentOpen
            setAttachmentOpen(next)
            if (next) {
              setShowDetail(false)
              loadAttachmentStatus()
            }
          }

          /**
           * 检查并补齐本会话缺失的附件；结果用底栏弹层展示。
           */
          function repairAttachments() {
            if (repairBusy) return
            setRepairBusy(true)
            fetchJson('/attachments/repair', {
              method: 'POST',
              body: JSON.stringify({ sessionId: sessionId }),
            }).then(function (result) {
              setRepairBusy(false)
              if (!result || typeof result.scanned !== 'number') {
                setAttachmentNotice({ bad: true, text: '附件检查没有返回结果' })
                return
              }
              invalidateLocalAttachment(sessionId)
              var failed = Array.isArray(result.failed) ? result.failed.length : 0
              var message = '附件扫描 ' + result.scanned + ' 个，缺失 ' + result.missing
                + ' 个，补齐 ' + result.downloaded + ' 个'
              if (failed > 0) message += '；' + failed + ' 个失败'
              setAttachmentNotice({ bad: failed > 0, text: message })
              loadAttachmentStatus()
            }, function (error) {
              setRepairBusy(false)
              setAttachmentNotice({ bad: true, text: '附件检查失败：' + (error && error.message ? String(error.message) : '未知错误') })
            })
          }

          // 官方 SSE（/status）是实时的：本轮任务的 doneEvents 直接覆盖轮询结果。
          // 起点在任务首次出现时记一次，避免把上一次轮询的滞后值当成真实起点。
          var runView = state.status && state.status.run ? state.status.run : null
          var runId = runView ? runView.id : 0
          var liveTask = sessionId === '' ? null : taskOf(state.status, sessionId)
          var baselineRef = React.useRef(null)
          React.useEffect(function () {
            if (sessionId === '') {
              baselineRef.current = null
              return
            }
            if (view === null || liveTask === null) return
            // 新页面挂载时模型里可能已经带着上一轮的完成任务：它没有可用起点，别记。
            if (liveTask.state === 'done') return
            var current = baselineRef.current
            if (current === null || current.runId !== runId || current.sessionId !== sessionId) {
              baselineRef.current = {
                runId: runId,
                sessionId: sessionId,
                local: typeof view.localLastSeq === 'number' ? view.localLastSeq : -1,
                remote: typeof view.remoteLastSeq === 'number' ? view.remoteLastSeq : -1,
              }
            }
          }, [runId, sessionId, liveTask === null, view === null])

          if (sessionId === '') return null
          var task = liveTask
          var running = task !== null && task.state !== 'done' && task.state !== 'failed'
            && task.state !== 'deferred' && task.state !== 'blocked'
          var leaseState = state.status && state.status.deviceLease ? state.status.deviceLease.state : null
          var leaseDetail = state.status && state.status.deviceLease ? state.status.deviceLease : null
          var leaseDetailText = leaseState === null ? '未知'
            : leaseState === 'held' ? '已持有'
              : leaseState === 'foreign' ? '被其他设备占用'
                : leaseState === 'unconfigured' ? '未配置'
                  : leaseDetail && leaseDetail.errorKind === 'network' ? '丢失（无法连接服务端）'
                    : leaseDetail && leaseDetail.errorKind === 'auth' ? '丢失（token 无效）'
                      : leaseDetail && leaseDetail.errorKind === 'forbidden' ? '丢失（无权同步）'
                        : leaseDetail && leaseDetail.errorKind === 'server' ? '丢失（服务端错误）'
                          : leaseDetail && leaseDetail.errorKind === 'config' ? '丢失（未配置全）'
                            : '丢失'
          // 没有租约时推送会被宿主拒绝；这里提前置灰，别让用户白点。
          var leaseHeld = leaseState === null || leaseState === 'held'
          var inactiveLabel = barState.label
          var inactiveTitle = barState.title
          if (scopeOptimisticActive && barState.mode === 'not-in-scope') {
            inactiveLabel = scopeBusy ? '正在更新上传范围…' : '正在刷新同步状态…'
            inactiveTitle = scopeBusy ? '正在更新上传范围' : '上传范围已更新，正在刷新会话状态'
          }
          if (collapsed) {
            var collapsedDot = barState.mode === 'error' ? '#f85149' : '#8a8f98'
            var collapsedLabel = barState.label
            var collapsedTitle = barState.title
            if (barState.mode === 'ready') {
              var collapsedAligned = typeof view.localLastSeq === 'number'
                && typeof view.remoteLastSeq === 'number' && view.localLastSeq === view.remoteLastSeq
              collapsedDot = collapsedAligned
                ? '#3fb950'
                : (typeof view.localLastSeq === 'number' && typeof view.remoteLastSeq === 'number' && view.localLastSeq < view.remoteLastSeq)
                  ? '#58a6ff'
                  : '#d29922'
              collapsedLabel = running ? '同步中…' : collapsedAligned ? '已同步' : '未同步'
            } else if (scopeOptimisticActive && barState.mode === 'not-in-scope') {
              collapsedLabel = inactiveLabel
              collapsedTitle = inactiveTitle
            }
            return h('div', { className: 'dssync-bar', style: Object.assign({}, SYNC_BAR_STYLE.bar, { height: '18px', fontSize: '11px', gap: '6px' }) },
              h('span', { style: { cursor: 'pointer', opacity: 0.7 }, onClick: toggleCollapsed, title: '展开同步状态条' }, '▸'),
              h('span', {
                style: Object.assign({}, SYNC_BAR_STYLE.dot, { background: collapsedDot },
                  barState.mode === 'ready' && running ? { animation: 'dssync-pulse 1.1s ease-in-out infinite' } : {}),
              }),
              h('span', { style: { opacity: 0.8 }, title: collapsedTitle }, collapsedLabel),
              h('span', { style: SYNC_BAR_STYLE.id, title: '会话 ' + sessionId }, shortDisplaySessionId(sessionId)))
          }
          if (barState.mode !== 'ready') {
            var inactiveButton = null
            if (barState.action === 'settings' && typeof props.openSettings === 'function') {
              inactiveButton = h('button', {
                type: 'button',
                onClick: function () { props.openSettings() },
                style: Object.assign({}, SYNC_BAR_STYLE.button, SYNC_BAR_STYLE.primary),
              }, barState.mode === 'unconfigured' ? '配置同步' : '设置')
            } else if (barState.action === 'retry') {
              inactiveButton = h('button', {
                type: 'button',
                onClick: retryBar,
                style: Object.assign({}, SYNC_BAR_STYLE.button, SYNC_BAR_STYLE.primary),
              }, '重试')
            } else if (barState.action === 'detail') {
              inactiveButton = h('button', {
                type: 'button',
                onClick: function () { props.model.openDetail(sessionId, 'overview') },
                style: Object.assign({}, SYNC_BAR_STYLE.button, {
                  border: '1px solid rgba(127,127,127,.3)', background: 'transparent', color: 'inherit',
                }),
              }, '详情')
            } else if (barState.action === 'scope') {
              inactiveButton = scopeSwitch(currentUpload)
            }
            return h('div', { className: 'dssync-bar', style: SYNC_BAR_STYLE.bar },
              h('span', {
                style: Object.assign({}, SYNC_BAR_STYLE.dot, {
                  background: barState.mode === 'error' ? '#f85149' : '#8a8f98',
                }),
              }),
              h('span', { style: SYNC_BAR_STYLE.label, title: inactiveTitle }, inactiveLabel),
              h('span', { style: SYNC_BAR_STYLE.id, title: '会话 ' + sessionId }, shortDisplaySessionId(sessionId)),
              inactiveButton,
              h('span', { style: { cursor: 'pointer', opacity: 0.55, fontSize: '11px' }, onClick: toggleCollapsed, title: '收起底栏' }, '收起'),
              dialogCard())
          }
          var localLast = typeof view.localLastSeq === 'number' ? view.localLastSeq : -1
          var remoteLast = typeof view.remoteLastSeq === 'number' ? view.remoteLastSeq : -1
          // 官方 SSE 覆盖轮询：任务存在时，"起点 + 已完成"就是实时值（完成则用总数），
          // 跑完的瞬间就能对齐，不必等下一次 2 秒轮询。
          var liveDone = task !== null && typeof task.doneEvents === 'number' ? task.doneEvents : 0
          var baseline = baselineRef.current !== null
            && baselineRef.current.runId === runId
            && baselineRef.current.sessionId === sessionId
            ? baselineRef.current
            : null
          if (task !== null && baseline !== null) {
            // 轮询是否还停在起点：只有停在起点时，完成态才用 total 补一次；
            // 否则以轮询值为准，避免把同一批事件算两遍。
            var stale = view.localLastSeq === baseline.local && view.remoteLastSeq === baseline.remote
            if (task.state === 'done') {
              if (stale && typeof task.totalEvents === 'number') {
                if (task.direction === 'push') remoteLast = Math.max(remoteLast, baseline.remote + task.totalEvents)
                else localLast = Math.max(localLast, baseline.local + task.totalEvents)
              }
            } else if (task.direction === 'push') {
              remoteLast = Math.max(remoteLast, baseline.remote + liveDone)
            } else {
              localLast = Math.max(localLast, baseline.local + liveDone)
            }
          }
          var diff = localLast - remoteLast
          var blocked = typeof view.blocked === 'string' && view.blocked !== ''
          // 颜色只表达对齐状态：绿=一致 黄=本地领先 蓝=远端领先 红=分叉；
          // 运行中不抢颜色，用呼吸动画表达。
          var dot = blocked ? '#f85149' : diff === 0 ? '#3fb950' : diff > 0 ? '#d29922' : '#58a6ff'
          // 差值由 chip 表达，这里只留过程态（运行/分叉/已对齐）。
          var label = blocked
            ? '历史分叉'
            : running
              ? (task && task.direction === 'pull' ? '正在下载' : '正在上传')
                + ' ' + liveDone + '/' + (task && typeof task.totalEvents === 'number' ? task.totalEvents : '?')
              : diff === 0 ? '已同步' : ''
          var canPush = !blocked && !running && diff > 0
          /** 真正发起单会话推送。 */
          function pushNow() {
            // state 是异步更新，同一帧里的第二次点击读到的还是 false。
            if (pushingRef.current || scopeUpdating || scopePendingRef.current) return
            pushingRef.current = true
            setPushBusy(true)
            fetchJson('/sync', {
              method: 'POST',
              body: JSON.stringify({ sessionId: sessionId, direction: 'push' }),
            }).then(function () {
              pushingRef.current = false
              setPushBusy(false)
              reload()
            }, function () {
              pushingRef.current = false
              setPushBusy(false)
            })
          }
          function push(event) {
            if (event) {
              event.preventDefault()
              event.stopPropagation()
            }
            if (pushBusy || scopeUpdating || blocked || pushingRef.current || scopePendingRef.current) return
            if (!leaseHeld) {
              setDialog({ status: 'error', message: leaseErrorText(leaseDetail) || '全局同步租约被其他设备占用，稍后再试。' })
              return
            }
            // 会话正在生成（尾未闭合）时，推送只能到安全边界：先确认。
            if (view.tailOpen === true) {
              setDialog({ status: 'confirm', message: '会话正在运行，推送只会推到安全边界（约 ' + diff + ' 条）。继续？' })
              return
            }
            if (!canPush) return
            pushNow()
          }
          var pushDisabled = pushBusy || scopeUpdating || blocked || !leaseHeld || (!canPush && !running)
          var pushStyle = blocked || !leaseHeld
            ? { background: 'rgba(248,81,73,.22)', color: '#ff9a92' }
            : running
              ? { background: 'rgba(248,81,73,.9)', color: '#fff' }
              : canPush && !scopeUpdating ? SYNC_BAR_STYLE.primary : SYNC_BAR_STYLE.disabled
          var pushLabel = pushBusy ? '推送中…' : running ? '同步中…' : '↑ 推送'
          var pushTitle = blocked ? (view.blocked || '历史分叉') : !leaseHeld ? '等待全局同步租约' : scopeUpdating ? '正在更新上传范围' : view.tailOpen === true ? '会话运行中，只推到安全边界' : running ? '本会话正在同步' : ''
          /** 详情：head 哈希、差异、租约等可核对字段。 */
          function detailRow(key, value) {
            return h('div', { key: key, style: { display: 'flex', justifyContent: 'space-between', gap: '10px' } },
              h('span', { style: { opacity: 0.6 } }, key),
              h('span', { style: { fontFamily: 'ui-monospace, monospace' } }, String(value)))
          }
          function detailCard() {
            return h('div', {
              style: {
                position: 'fixed', right: '14px', bottom: '40px', width: '300px', zIndex: 2147483000,
                padding: '10px 12px', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1, #1b1b20)',
                border: '1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.3))',
                boxShadow: '0 12px 32px rgba(0,0,0,.5)', fontSize: '11.5px', lineHeight: 1.6,
                color: 'var(--dsw-alias-label-primary, #e6e8ec)', whiteSpace: 'normal',
              },
            },
            h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, '会话同步'),
            detailRow('会话', shortDisplaySessionId(sessionId)),
            detailRow('本地', localLast),
            detailRow('远端', remoteLast + ' · ' + (view.headChainHash ? String(view.headChainHash).slice(0, 8) : '-')),
            detailRow('差异', diff === 0 ? '一致' : diff > 0 ? '本地领先 ' + diff : '远端领先 ' + (-diff)),
            detailRow('格式', 'v' + (view.formatVersion === null ? '?' : view.formatVersion)),
            detailRow('租约', leaseDetailText),
            view.blocked ? detailRow('阻塞', view.blocked) : null)
          }
          var attachmentData = attachmentState.data
          var localMissing = localAttachments && localAttachments.data && typeof localAttachments.data.localMissing === 'number'
            ? localAttachments.data.localMissing
            : 0
          var attachmentAttention = attachmentData !== null
            && attachmentData.attachmentIndexSupported !== false && (
              (typeof attachmentData.localMissing === 'number' && attachmentData.localMissing > 0)
            || (currentUpload && typeof attachmentData.pendingBackfill === 'number' && attachmentData.pendingBackfill > 0)
            ) || localMissing > 0
          function attachmentCard() {
            var data = attachmentData
            return h('div', {
              style: {
                position: 'fixed', right: '14px', bottom: '40px', width: '310px', zIndex: 2147483000,
                padding: '10px 12px', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1, #1b1b20)',
                border: '1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.3))',
                boxShadow: '0 12px 32px rgba(0,0,0,.5)', fontSize: '11.5px', lineHeight: 1.6,
                color: 'var(--dsw-alias-label-primary, #e6e8ec)', whiteSpace: 'normal',
              },
            },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' } },
              h('b', null, '附件'),
              attachmentState.loading ? h('span', { style: { opacity: 0.6, fontSize: '10px' } }, '读取中…') : null,
              h('span', { style: { flex: '1 1 auto' } }),
              h('button', {
                type: 'button', disabled: repairBusy,
                onClick: repairAttachments,
                style: Object.assign({}, SYNC_BAR_STYLE.button, { border: '1px solid rgba(127,127,127,.3)', background: 'transparent', color: 'inherit' }),
              }, repairBusy ? '检查中…' : '检查附件')),
            attachmentState.error !== null ? h('div', { style: { color: '#ff8f8f', fontSize: '11px' } }, attachmentState.error) : null,
            attachmentNotice !== null ? h('div', { style: { color: attachmentNotice.bad ? '#ff8f8f' : '#9ce8bc', fontSize: '11px', marginBottom: '4px' } }, attachmentNotice.text) : null,
            data !== null && data.attachmentIndexSupported === false
              ? h('div', { style: { color: '#f0c87a', marginBottom: '4px' } }, '服务端版本过低，附件索引未启用；本机附件不会被上传。')
              : null,
            data === null
              ? h('div', { style: { opacity: 0.65 } }, '展开后读取本机与服务器附件差异。')
              : h('div', null,
                detailRow('本机引用', data.localReferenced),
                detailRow('本机文件', data.localPresent + (data.localMissing > 0 ? '（缺 ' + data.localMissing + '）' : '')),
                detailRow('服务器索引', data.serverIndexed + (data.serverTooLarge > 0 ? '（' + data.serverTooLarge + ' 个过大）' : '')),
                detailRow('待补服务器', data.pendingBackfill),
                data.localMissing > 0
                  ? h('div', { style: { color: '#f0c87a', marginTop: '3px' } }, '本机缺 ' + data.localMissing + ' 个，点「检查附件」从服务器补齐。')
                  : null,
                data.attachmentIndexSupported !== false && data.pendingBackfill > 0
                  ? h('div', { style: { color: attachmentAttention ? '#f85149' : '#f0c87a', marginTop: '3px' } },
                    '本机有 ' + data.pendingBackfill + ' 个附件尚未登记到服务器；'
                + (currentUpload ? '下次由本机推送时补齐（发送任意消息可触发）。' : '先打开「上传本会话」。'))
                  : null,
                data.localMissing === 0 && data.pendingBackfill === 0
                  ? h('div', { style: { opacity: 0.65, marginTop: '3px' } }, '本机与服务器附件索引一致。')
                  : null))
          }
          return h('div', { className: 'dssync-bar', style: SYNC_BAR_STYLE.bar },
            h('span', { style: Object.assign({}, SYNC_BAR_STYLE.dot, { background: dot }, running ? { animation: 'dssync-pulse 1.1s ease-in-out infinite' } : {}) }),
            h('span', { style: SYNC_BAR_STYLE.label }, label),
            h('span', { style: SYNC_BAR_STYLE.id, title: '会话 ' + sessionId }, shortDisplaySessionId(sessionId)),
            syncMeterRows(localLast, remoteLast),
            h('span', { style: SYNC_BAR_STYLE.nums },
              h('span', null, '本地 ' + localLast),
              h('span', null, '远端 ' + remoteLast)),
            h('span', {
              style: Object.assign({}, SYNC_BAR_STYLE.chip, {
                background: diff === 0 ? 'rgba(63,185,80,.16)' : diff > 0 ? 'rgba(210,153,34,.18)' : 'rgba(88,166,255,.18)',
                color: diff === 0 ? '#3fb950' : diff > 0 ? '#e0b143' : '#79b8ff',
              }),
            }, diff === 0 ? '一致' : diff > 0 ? '+' + diff : String(diff)),
            h('button', {
              type: 'button',
              disabled: pushDisabled,
              onClick: push,
              title: pushTitle,
              style: Object.assign({}, SYNC_BAR_STYLE.button, pushStyle),
            }, pushLabel),
            scopeSwitch(currentUpload),
            h('button', {
              type: 'button',
              disabled: repairBusy,
              onClick: toggleAttachments,
              title: '查看本机与服务器附件差异',
              style: Object.assign({}, SYNC_BAR_STYLE.button, {
                border: '1px solid rgba(127,127,127,.3)', background: 'transparent', color: 'inherit',
                position: 'relative',
              }),
            }, '附件' + (attachmentData === null ? '' : ' ' + attachmentData.localPresent + '/' + attachmentData.localReferenced),
            attachmentAttention ? h('span', {
              style: {
                position: 'absolute', top: '1px', right: '2px', width: '6px', height: '6px',
                borderRadius: '3px', background: '#f85149',
              },
            }) : null),
            h('button', {
              type: 'button',
              onClick: function () { setShowDetail(false); setAttachmentOpen(false); props.model.openDetail(sessionId, 'overview') },
              style: Object.assign({}, SYNC_BAR_STYLE.button, { border: '1px solid rgba(127,127,127,.3)', background: 'transparent', color: 'inherit' }),
            }, '详情'),
            h('span', { style: { cursor: 'pointer', opacity: 0.55, fontSize: '11px' }, onClick: toggleCollapsed, title: '收起底栏' }, '收起'),
            attachmentOpen ? attachmentCard() : null,
            dialogCard())
        }

        function SyncRowMark(props) {
          var state = useModel(props.model)
          var sessionId = props.sessionId ? String(props.sessionId) : ''
          if (sessionId === '') return null
          var sync = sessionState(state.status, sessionId)
          var task = sync.task
          if (task !== null && task !== undefined && task.state === 'done') return null
          if (task !== null && task !== undefined) {
            var taskLabel = task.state === 'checking' ? '正在校验'
              : task.state === 'failed' ? '同步失败'
                : task.state === 'blocked' ? '历史分叉，已阻止'
                  : task.state === 'deferred' ? '同步等待中'
                    : task.state === 'done' ? '已完成'
                      : stageLabel(task.stage) || (task.direction === 'push' ? '正在上传' : '正在下载')
            return h('span', {
              className: 'dssync-rowmark' + (task.state === 'blocked' ? ' tail' : ''),
              title: taskLabel, 'aria-label': taskLabel, role: 'img',
            }, task.state === 'blocked' ? '!' : task.direction === 'push' ? '↑' : '↓')
          }
          if (!sync.pending && !sync.tail && !sync.lag) return null
          var label = sync.pending ? '正在应用云端写入'
            : sync.tail ? '有未闭合的同步尾巴'
              : '安全边界落后于远端'
          return h('span', {
            className: 'dssync-rowmark' + (sync.tail || sync.lag ? ' tail' : ''),
            title: label, 'aria-label': label, role: 'img',
          }, sync.pending ? '…' : sync.tail ? '↻' : '!')
        }

        function SyncRowHover(props) {
          var state = useModel(props.model)
          var sessionId = props.sessionId ? String(props.sessionId) : ''
          if (sessionId === '') return null
          var reason = sessionBlockReason(state.status, sessionId)
          var sync = sessionState(state.status, sessionId)
          var compressed = sync.compression === 'zstd' || sync.compression === 'mixed'
          var taskError = sync.task && sync.task.error ? sync.task.error : null
          if (reason === null && !compressed && taskError === null) return null
          return h('div', { className: 'dssync-hovernote' },
            reason === null ? null : h('div', null, '会话同步：', reason),
            taskError === null ? null : h('div', null, '同步任务：', taskError),
            compressed ? h('div', null, '封帧压缩：' + (sync.compression === 'mixed' ? 'zstd 混合' : 'zstd')) : null)
        }

        return {
          SessionSyncBar: SessionSyncBar,
          SyncRowMark: SyncRowMark,
          SyncRowHover: SyncRowHover,
        }
      },
    }
  },
})
