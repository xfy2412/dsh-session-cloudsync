// dsh-session-cloudsync 浏览器分块：顶部同步气泡与输入框防护。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.bubble.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h
        var React = _runtime.React
        var useEffect = _runtime.useEffect
        var useLayoutEffect = _runtime.useLayoutEffect
        var useRef = _runtime.useRef
        var useState = _runtime.useState
        var _helpers = imports.helpers
        var blockedEntryOf = _helpers.blockedEntryOf
        var chevronIcon = _helpers.chevronIcon
        var cloudIcon = _helpers.cloudIcon
        var computerIcon = _helpers.computerIcon
        var decisionEntryOf = _helpers.decisionEntryOf
        var dismissed = _helpers.dismissed
        var errorText = _helpers.errorText
        var executionOfSession = _helpers.executionOfSession
        var formatAgo = _helpers.formatAgo
        var isActiveStage = _helpers.isActiveStage
        var isWaitingStage = _helpers.isWaitingStage
        var leaseErrorText = _helpers.leaseErrorText
        var relationOfSession = _helpers.relationOfSession
        var serverIcon = _helpers.serverIcon
        var sessionBlockReason = _helpers.sessionBlockReason
        var sessionOngoing = _helpers.sessionOngoing
        var sessionPhase = _helpers.sessionPhase
        var sessionStage = _helpers.sessionStage
        var stageLabel = _helpers.stageLabel
        var statusDot = _helpers.statusDot
        var statusTasks = _helpers.statusTasks
        var _sessionState = imports.sessionState
        var useLocalAttachmentStatus = _sessionState.useLocalAttachmentStatus
        var _model = imports.model
        var useModel = _model.useModel
        var _ui = imports.ui
        var Toast = _ui.Toast

        /* ---------- 顶部同步气泡 ---------- */

        var TASK_ANIM_MS = 220
        var TASK_ANIM_MAX = 8

        /**
         * 任务行进出动画：高度展开/折叠 + 右侧滑入/左侧滑出。
         * 只动画当前视口附近的少量行，避免一次校验 80 行时刷屏。
         * @param props - tasks、scan 与单行渲染函数。
         * @returns 任务行列表。
         */
        function AnimatedTaskRows(props) {
          var tasks = Array.isArray(props.tasks) ? props.tasks : []
          var scan = props.scan
          var renderRow = props.renderRow
          var enteringState = useState([])
          var entering = enteringState[0]
          var setEntering = enteringState[1]
          var exitingState = useState([])
          var exiting = exitingState[0]
          var setExiting = exitingState[1]
          // 初始已存在的任务不做入场动画，只动画后续新增的行。
          var prevRef = useRef(tasks)
          var latestRef = useRef(new Map())
          var enterTimers = useRef(new Map())
          var exitTimers = useRef(new Map())
          var aliveRef = useRef(true)
          var idsKey = tasks.map(function (task) { return String(task.sessionId) }).join('|')
          var reduceMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches
          tasks.forEach(function (task) {
            latestRef.current.set(String(task.sessionId), task)
          })

          useEffect(function () {
            aliveRef.current = true
            return function () {
              aliveRef.current = false
              enterTimers.current.forEach(function (timer) { clearTimeout(timer) })
              exitTimers.current.forEach(function (timer) { clearTimeout(timer) })
              enterTimers.current.clear()
              exitTimers.current.clear()
            }
          }, [])

          useLayoutEffect(function () {
            var prev = prevRef.current
            var prevIds = new Set(prev.map(function (task) { return String(task.sessionId) }))
            var currentIds = new Set(tasks.map(function (task) { return String(task.sessionId) }))
            var added = tasks.filter(function (task) { return !prevIds.has(String(task.sessionId)) })
            var removed = prev.filter(function (task) { return !currentIds.has(String(task.sessionId)) })
            prevRef.current = tasks

            if (reduceMotion) {
              enterTimers.current.forEach(function (timer) { clearTimeout(timer) })
              exitTimers.current.forEach(function (timer) { clearTimeout(timer) })
              enterTimers.current.clear()
              exitTimers.current.clear()
              setEntering(function (current) { return current.length === 0 ? current : [] })
              setExiting(function (current) { return current.length === 0 ? current : [] })
              return
            }

            // 同一会话重新出现时，取消上一轮的退场，不重复挂旧行。
            currentIds.forEach(function (id) {
              var timer = exitTimers.current.get(id)
              if (timer !== undefined) {
                clearTimeout(timer)
                exitTimers.current.delete(id)
              }
            })
            removed.forEach(function (task) {
              var id = String(task.sessionId)
              var timer = enterTimers.current.get(id)
              if (timer !== undefined) {
                clearTimeout(timer)
                enterTimers.current.delete(id)
              }
            })
            setEntering(function (current) {
              var next = current.filter(function (id) { return currentIds.has(id) })
              added.slice(0, TASK_ANIM_MAX).forEach(function (task) {
                var id = String(task.sessionId)
                if (next.indexOf(id) < 0) next.push(id)
              })
              return next
            })
            setExiting(function (current) {
              var next = current.filter(function (item) { return !currentIds.has(item.sessionId) })
              removed.slice(0, TASK_ANIM_MAX).forEach(function (task) {
                var id = String(task.sessionId)
                if (!next.some(function (item) { return item.sessionId === id })) {
                  next.push({ sessionId: id, task: latestRef.current.get(id) || task })
                }
              })
              return next
            })

            added.slice(0, TASK_ANIM_MAX).forEach(function (task) {
              var id = String(task.sessionId)
              if (enterTimers.current.has(id)) return
              enterTimers.current.set(id, setTimeout(function () {
                enterTimers.current.delete(id)
                if (!aliveRef.current) return
                setEntering(function (current) {
                  return current.filter(function (item) { return item !== id })
                })
              }, TASK_ANIM_MS + 20))
            })
            removed.slice(0, TASK_ANIM_MAX).forEach(function (task) {
              var id = String(task.sessionId)
              if (exitTimers.current.has(id)) return
              exitTimers.current.set(id, setTimeout(function () {
                exitTimers.current.delete(id)
                if (!aliveRef.current) return
                setExiting(function (current) {
                  return current.filter(function (item) { return item.sessionId !== id })
                })
              }, TASK_ANIM_MS + 20))
            })
          }, [idsKey, reduceMotion])

          var enteringIds = new Set(entering)
          var currentIds = new Set(tasks.map(function (task) { return String(task.sessionId) }))
          var items = tasks.map(function (task) {
            var id = String(task.sessionId)
            return { sessionId: id, task: task, phase: enteringIds.has(id) ? ' enter' : '' }
          })
          exiting.forEach(function (item) {
            if (currentIds.has(item.sessionId)) return
            items.push({ sessionId: item.sessionId, task: item.task, phase: ' exit', exit: true })
          })
          // 空态交给调用方渲染：组件保持挂载，退场动画才不会被整块替换打断。
          if (items.length === 0) return props.empty === undefined ? null : props.empty
          return h(React.Fragment, null, items.map(function (item) {
            return h('div', {
              className: 'dssync-task-anim' + item.phase,
              key: (item.exit ? 'exit:' : '') + item.sessionId,
              'data-session-id': item.sessionId,
              'aria-hidden': item.exit ? 'true' : undefined,
            }, renderRow(item.task, scan))
          }))
        }

        // —— 任务列表为空时的句子 ——
        var SYNC_IDLE_LINES = [
          '所有会话都在同一页上。',
          '没有待办，云端很安静。',
          '两边末序号一样长，像对过表。',
          '链哈希对齐，一个字节都不差。',
          '这一刻没有要搬运的东西。',
          '心跳正常，租约在手，无事发生。',
          '加密后的原文，只有你我看得见。',
          '会话在生长，同步在等它停下来。',
          '先歇一会儿，有变化我会记账。',
          '远端在点头，本地也在点头。',
          '别点啦，再点也不会突然多出新事件来的。',
          '真的没有更多要同步的啦。',
          '云在飘。没有别的事。',
        ]

        /**
         * 挑一句空闲文案：日期彩蛋优先，再按"每次变空"递增轮换。
         * @param now - 当前时间。
         * @param tick - 变空次数（每空一次 +1）。
         * @param lastSuccess - 上次成功同步时间；null 表示从未成功。
         * @returns 文案。
         */
        function syncIdleLine(now, tick, lastSuccess) {
          var month = now.getMonth() + 1
          var day = now.getDate()
          if (month === 4 && day === 1) return '今天同步会倒着走。愚人节快乐。'
          if (month === 2 && day === 14) return '本地和远端今天终于对齐了。'
          if (month === 10 && day === 24) return '1024 个事件，一个不多。程序员节快乐。'
          if (now.getDay() === 5 && day === 13) return '链哈希今天格外可靠。'
          if (now.getHours() === 0 && now.getMinutes() < 5) return '零点刚过，昨天的尾巴收好了。'
          if (lastSuccess === null || lastSuccess === undefined) return '第一次同步之前，先聊两句？'
          if (now.getTime() - lastSuccess > 24 * 3600 * 1000) return '一整天没动过，我替你看着。'
          var index = Math.abs(Math.floor(tick)) % SYNC_IDLE_LINES.length
          return SYNC_IDLE_LINES[index]
        }

        function Bubble(props) {
          var model = props.model
          var state = useModel(model)
          var setup = state.setup
          var status = state.status

          function shortSessionId(sessionId) {
            var value = String(sessionId || '')
            if (value.indexOf('session-') === 0) value = value.slice('session-'.length)
            return value.length > 8 ? value.slice(0, 8) : value
          }

          function sessionLabel(sessionId) {
            var title = props.titleOf ? String(props.titleOf(sessionId) || '') : ''
            var shortId = shortSessionId(sessionId)
            if (title === '') return '未命名会话 · ' + shortId
            return title + ' · ' + shortId
          }
          var visibleState = useState(false)
          var visible = visibleState[0]
          var setVisible = visibleState[1]
          var openState = useState(false)
          var open = openState[0]
          var setOpen = openState[1]
          var pinnedState = useState(false)
          var pinned = pinnedState[0]
          var setPinned = pinnedState[1]
          var syncingState = useState(false)
          var syncing = syncingState[0]
          var setSyncing = syncingState[1]
          var blurTimer = useRef(null)
          var hideTimer = useRef(null)
          var touched = useRef(false)
          var previousRunning = useRef(false)
          var pinnedRef = useRef(false)
          var hoveringRef = useRef(false)
          var focusWithinRef = useRef(false)
          var activeRef = useRef(false)
          // 自动收回时长（ms）；0 / 负数 = 不自动收回。
          var autoCollapseRef = useRef(0)
          var laneRunRef = useRef(null)
          var laneHighRef = useRef({})
          var idleTickState = useState(0)
          var idleTick = idleTickState[0]
          var setIdleTick = idleTickState[1]
          var wasEmptyRef = useRef(false)
          // 只在"变空"这一刻换一句；一直空着不刷。必须放在任何早退之前。
          useEffect(function () {
            var tasks = statusTasks(status)
            var empty = tasks !== null
              ? tasks.length === 0
              : !(status && Array.isArray(status.sessions) && status.sessions.length > 0)
            if (empty && !wasEmptyRef.current) setIdleTick(function (value) { return value + 1 })
            wasEmptyRef.current = empty
          }, [status])

          useEffect(function () { pinnedRef.current = pinned }, [pinned])
          activeRef.current = !!(status && (status.running || status.pending !== null))
          var laneRunId = status && status.run ? status.run.id : 0
          if (laneRunRef.current !== laneRunId) {
            laneRunRef.current = laneRunId
            laneHighRef.current = {}
          }

          useEffect(function () { model.refreshAll() }, [model])
          useEffect(function () {
            if (status && setup === null) return
            if (setup && !setup.configured && !dismissed()) return
            // 单会话定向操作由底栏展示，不自动弹气泡。
            var single = !!(status && status.run && status.run.scope === 'session')
            if (status && (status.running || status.pending !== null || status.lastError !== null) && !visible) {
              expand(false, single ? 3000 : 0)
            }
          }, [status && status.running, status && status.pending, status && status.lastError, setup && setup.configured, status && status.run && status.run.scope])

          useEffect(function () {
            function onVisibility() {
              model.onVisibilityChange()
            }
            document.addEventListener('visibilitychange', onVisibility)
            return function () { document.removeEventListener('visibilitychange', onVisibility) }
          }, [model])

          useEffect(function () {
            var was = previousRunning.current
            previousRunning.current = !!(status && status.running)
            if (hideTimer.current !== null) {
              clearTimeout(hideTimer.current)
              hideTimer.current = null
            }
            if (!was || activeRef.current || !visible || pinned) return
            // 完成结果保留到下一轮任务进来；不要 3 秒后把结果一起隐藏。
            // 单会话定向操作不保留结果面板，跑完照常收起。
            var single = !!(status && status.run && status.run.scope === 'session')
            if (!single && status && status.run && Array.isArray(status.run.tasks) && status.run.tasks.length > 0) return
            if (status && status.lastError !== null && status.lastError !== undefined) return
            scheduleAutoCollapse()
          }, [status && status.running, status && status.pending, status && status.lastError, visible, pinned])

          useEffect(function () {
            function outside(event) {
              if (!visible || !pinned) return
              var bubble = document.querySelector('.dssync-bubble')
              if (bubble !== null && !bubble.contains(event.target)) scheduleBlur()
            }
            function onWindowBlur() { if (pinned) scheduleBlur() }
            function onWindowFocus() {
              var bubble = document.querySelector('.dssync-bubble')
              if (bubble !== null && bubble.contains(document.activeElement)) clearBlur()
            }
            document.addEventListener('pointerdown', outside, true)
            window.addEventListener('blur', onWindowBlur)
            window.addEventListener('focus', onWindowFocus)
            return function () {
              document.removeEventListener('pointerdown', outside, true)
              window.removeEventListener('blur', onWindowBlur)
              window.removeEventListener('focus', onWindowFocus)
            }
          }, [visible, pinned])

          useEffect(function () {
            return function () {
              if (blurTimer.current !== null) clearTimeout(blurTimer.current)
              if (hideTimer.current !== null) clearTimeout(hideTimer.current)
            }
          }, [])

          var panelRef = useRef(null)
          var focusRef = useRef(null)
          var followState = useState(true)
          var follow = followState[0]
          var setFollow = followState[1]
          var taskList = statusTasks(status)
          var useTasks = taskList !== null
          var focusSessions = useTasks ? [] : (status && Array.isArray(status.sessions) ? status.sessions : [])
          var currentFocus = focusSessions.find(function (session) {
            return session.sessionId === focusRef.current && sessionOngoing(session)
          })
          var focusSession = currentFocus || focusSessions.find(sessionOngoing)
          var focusSessionId = focusSession ? focusSession.sessionId : null

          useEffect(function () {
            focusRef.current = focusSessionId
            if (!visible || !open || !follow || focusSessionId === null || panelRef.current === null) return
            var panel = panelRef.current
            var rows = panel.querySelectorAll('[data-session-id]')
            var target = null
            for (var index = 0; index < rows.length; index += 1) {
              if (rows[index].getAttribute('data-session-id') === focusSessionId) {
                target = rows[index]
                break
              }
            }
            if (target === null) return
            var panelRect = panel.getBoundingClientRect()
            var rowRect = target.getBoundingClientRect()
            if (rowRect.top >= panelRect.top && rowRect.bottom <= panelRect.bottom) return
            if (typeof target.scrollIntoView === 'function') {
              target.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
            }
          }, [focusSessionId, follow, open, visible, status && status.statusVersion])

          function pauseFollowOnUserScroll() {
            if (!follow || focusSessionId === null) return
            setFollow(false)
          }

          function resumeFollow() {
            setFollow(true)
          }

          if (setup === null || !setup.configured) return h(Toast, { model: model })

          var sessions = useTasks ? [] : (status && Array.isArray(status.sessions) ? status.sessions.slice() : [])
          var scan = useTasks && status.run ? status.run.scan : null
          var total = useTasks
            ? (scan && typeof scan.total === 'number' ? scan.total : taskList.length)
            : sessions.length
          var taskDone = useTasks
            ? taskList.filter(function (task) { return task.state === 'done' }).length
            : 0
          var pendingTasks = useTasks
            ? taskList.filter(function (task) { return task.state !== 'done' }).length
            : 0
          var done = useTasks
            ? Math.max(0, total - taskList.length) + taskDone
            : sessions.filter(function (session) { return sessionPhase(session) === 'done' }).length
          var planned = useTasks ? 0 : sessions.filter(function (session) { return sessionPhase(session) === 'planned' }).length
          var deferred = useTasks
            ? taskList.filter(function (task) { return task.state === 'deferred' }).length
            : sessions.filter(function (session) { return sessionPhase(session) === 'deferred' }).length
          var blockedCount = useTasks
            ? taskList.filter(function (task) { return task.state === 'blocked' }).length
            : sessions.filter(function (session) { return sessionPhase(session) === 'blocked' }).length
          var failed = useTasks
            ? taskList.some(function (task) { return task.state === 'failed' })
            : sessions.some(function (session) { return sessionPhase(session) === 'failed' })
          var running = status && status.running
          var activeStage = sessions.map(sessionStage).find(isActiveStage)
          var waitingStage = sessions.map(sessionStage).find(isWaitingStage)
          var activeCount = sessions.filter(sessionOngoing).length
          var headerStageLabel = stageLabel(activeStage) || stageLabel(waitingStage)
          var lease = status && status.deviceLease
          var leaseBlocked = lease && (lease.state === 'foreign' || lease.state === 'lost')
          var title = failed ? '同步失败'
            : blockedCount > 0 ? '需要处理'
              : leaseBlocked ? '只读同步'
                : running ? '正在同步'
                  : waitingStage ? '等待处理'
                    : deferred > 0 ? '部分待处理' : '同步完成'
          var subtitle = failed ? '有会话未完成，已暂停'
            : blockedCount > 0 ? blockedCount + ' 个会话历史分叉，已阻止继续写入'
              : leaseBlocked ? leaseErrorText(lease)
                : running ? (headerStageLabel !== ''
                  ? headerStageLabel + ' · ' + activeCount + ' 个会话'
                  : total === 0 ? '连接服务端…' : done + '/' + total + ' 个会话 · 端到端加密')
                  : waitingStage ? (headerStageLabel + ' · ' + activeCount + ' 个会话')
                    : deferred > 0 ? deferred + ' 个会话等待拉取/关闭/cwd 处理'
                      : planned > 0 ? planned + ' 个会话待开始'
                        : total === 0 ? '还没有同步记录'
                          : done + '/' + total + ' 个会话 · ' + (status.lastSuccess ? formatAgo(status.lastSuccess) : '尚未成功')
          if (useTasks) {
            var phase = status.run ? status.run.phase : undefined
            var scanChecked = scan && typeof scan.checked === 'number' ? scan.checked : done
            title = failed ? '同步失败'
              : blockedCount > 0 ? '需要处理'
                : running ? (phase === 'scanning' ? '正在校验' : '正在同步')
                  : deferred > 0 ? '部分待处理'
                    : pendingTasks > 0 ? '等待同步' : '同步完成'
            subtitle = failed ? '有任务未完成，已暂停'
              : blockedCount > 0 ? blockedCount + ' 个会话历史分叉，已阻止继续写入'
                : running
                  ? (phase === 'scanning'
                    ? '校验 ' + scanChecked + '/' + total
                      + (scan && scan.currentSessionId ? ' · ' + sessionLabel(scan.currentSessionId) : '')
                    : taskList.length + ' 个任务 · 端到端加密')
                  : deferred > 0 ? deferred + ' 个任务等待处理'
                    : pendingTasks > 0 ? '等待开始'
                      : taskList.length > 0 ? '上次任务完成 · ' + taskDone + ' 个'
                        : status.lastSuccess ? '上次成功 ' + formatAgo(status.lastSuccess) : '没有待同步任务'
          }
          var dot = statusDot(status)
          function lanePercent(session, direction) {
            if (sessionPhase(session) === 'done' || sessionPhase(session) === 'skipped') return 100
            if (direction === undefined || direction === null) return 0
            var terminal = direction.outcome === 'exec.succeeded' || direction.outcome === 'exec.partial'
            var pct = terminal || direction.phase === 'exec.finished'
              ? 100
              : direction.totalEvents > 0
                ? Math.max(0, Math.min(100, Math.round(direction.doneEvents / direction.totalEvents * 100)))
                : 0
            var key = session.sessionId + ':' + (direction.direction || '')
            var previous = laneHighRef.current[key] || 0
            pct = Math.max(previous, pct)
            laneHighRef.current[key] = pct
            return pct
          }
          var segments = useTasks
            ? taskList.map(function (task) {
              var bad = task.state === 'failed' || task.state === 'blocked'
              var active = task.state === 'running' || task.state === 'checking'
              var terminal = task.state === 'done'
              var pct = terminal ? 100
                : task.state === 'checking' ? 0
                  : task.totalEvents > 0 ? Math.max(0, Math.min(100, Math.round(task.doneEvents / task.totalEvents * 100)))
                    : task.progress > 0 ? Math.round(task.progress * 100) : 0
              var className = 'dssync-seg' + (bad ? ' bad' : terminal ? ' done' : active ? ' run' : '')
              return h('span', {
                className: className,
                key: task.sessionId,
                title: sessionLabel(task.sessionId) + ' · ' + (task.direction === 'push' ? '上传 ' + pct + '%' : '下载 ' + pct + '%'),
              },
                h('i', {
                  className: 'task ' + task.direction,
                  style: task.direction === 'push'
                    ? { left: '0', width: pct + '%' }
                    : { right: '0', width: pct + '%' },
                }))
            })
            : sessions.map(function (session) {
              var execution = executionOfSession(session)
              var bad = sessionPhase(session) === 'failed' || sessionPhase(session) === 'blocked'
              var active = sessionPhase(session) === 'running'
              var terminal = sessionPhase(session) === 'done' || sessionPhase(session) === 'skipped'
              var pct = lanePercent(session, execution)
              var push = execution.direction === 'push' ? pct : (terminal ? 100 : 0)
              var pull = execution.direction === 'pull' ? pct : (terminal ? 100 : 0)
              var pushDone = push >= 100
              var className = 'dssync-seg'
                + (bad ? ' bad' : terminal ? ' done' : active ? ' run' : '')
                + (pushDone && !terminal ? ' push-done' : '')
              return h('span', {
                className: className,
                key: session.sessionId,
                title: sessionLabel(session.sessionId) + ' · 上传 ' + push + '% · 拉取 ' + pull + '%',
              },
              h('i', { className: 'push', style: { width: push + '%' } }),
              h('i', { className: 'pull', style: { width: pull + '%' } }))
            })
          if (segments.length === 0) {
            segments = [h('span', { className: 'dssync-seg' + (running ? ' run' : ''), key: 'empty' },
              h('i', { className: 'push', style: { width: running ? '35%' : '0%' } }),
              h('i', { className: 'pull', style: { width: '0%' } }))]
          }

          function clearBlur() {
            if (blurTimer.current !== null) { clearTimeout(blurTimer.current); blurTimer.current = null }
          }

          function clearHide() {
            if (hideTimer.current !== null) { clearTimeout(hideTimer.current); hideTimer.current = null }
          }

          function scheduleBlur() {
            if (!visible || !pinned) return
            // 同步期间不自动收起；阶段/列表可能正被查看。
            if (activeRef.current) return
            // 任务结果保留到下一轮，不要在失焦时收走。
            if (status && status.run && Array.isArray(status.run.tasks) && status.run.tasks.length > 0) return
            clearBlur()
            blurTimer.current = setTimeout(function () {
              blurTimer.current = null
              if (!visible || activeRef.current || pinnedRef.current || hoveringRef.current || focusWithinRef.current) return
              if (document.hasFocus() && document.activeElement && document.querySelector('.dssync-bubble') &&
                document.querySelector('.dssync-bubble').contains(document.activeElement)) return
              pinnedRef.current = false
              setPinned(false)
              setVisible(false)
              setOpen(false)
            }, 5000)
          }

          /**
           * 按当前时长安排一次自动收回；仍在跑或被占用时稍后重试。
           */
          function scheduleAutoCollapse() {
            clearHide()
            var delay = autoCollapseRef.current
            if (!(delay > 0) || !visible) return
            hideTimer.current = setTimeout(function () {
              hideTimer.current = null
              if (!visible) return
              if (pinnedRef.current) return
              if (activeRef.current || hoveringRef.current || focusWithinRef.current) {
                scheduleAutoCollapse()
                return
              }
              setVisible(false)
              setOpen(false)
            }, delay)
          }

          /**
           * 展开气泡。
           * @param pin - 是否钉住（用户主动操作）。
           * @param autoCollapseMs - 自动收回时长；0 / 负数表示不自动收回。
           */
          function expand(pin, autoCollapseMs) {
            touched.current = true
            autoCollapseRef.current = typeof autoCollapseMs === 'number' ? autoCollapseMs : 0
            if (pin !== false) {
              pinnedRef.current = true
              setPinned(true)
            }
            clearHide()
            clearBlur()
            setVisible(true)
            scheduleAutoCollapse()
          }

          function collapse() {
            pinnedRef.current = false
            setPinned(false)
            setVisible(false)
            setOpen(false)
            clearBlur()
            clearHide()
          }

          function onIcon() {
            if (visible) collapse()
            else { expand(true); model.refreshStatus() }
          }

          function onHead() {
            if (!visible) { expand(true); model.refreshStatus(); return }
            setOpen(function (value) { return !value })
          }

          function triggerSync() {
            if (syncing) return
            setSyncing(true)
            pinnedRef.current = true
            setPinned(true)
            clearHide()
            setOpen(true)
            setVisible(true)
            model.syncNow().then(function (result) {
              if (result && result.ok === true) model.toast('同步已触发')
              else if (result && result.code === 'already-running') model.toast('同步正在进行')
              else model.toast((result && (result.message || result.code)) || '同步未执行', true)
            }).catch(function (error) {
              model.toast(errorText(error), true)
            }).finally(function () {
              setSyncing(false)
            })
          }

          function onListToggle(event) {
            event.stopPropagation()
            if (!visible) { expand(true); model.refreshStatus() }
            else setOpen(function (value) { return !value })
          }

          function onPointerDown(event) {
            if (event.target.closest && event.target.closest('.dssync-cloud')) return
            clearHide()
            clearBlur()
            pinnedRef.current = true
            setPinned(true)
          }

          var collapsed = !visible
          var openClass = open && !collapsed ? ' open' : ''
          var collapsedClass = collapsed ? ' collapsed' : ''
          var badClass = failed || blockedCount > 0 ? ' bad' : ''
          function cwdActions(id) {
            return [
              h('button', {
                className: 'dssync-mini', type: 'button', key: id + ':fix',
                onClick: function (event) {
                  event.stopPropagation()
                  model.correctCwd(id).then(function (result) {
                    if (!result || result.ok !== true) {
                      model.toast((result && result.message) || '修正失败', true)
                      return
                    }
                    model.toast(result.status === 'already-portable' ? '已在工作区内' : '已修正并同步 cwd')
                  }).catch(function (error) { model.toast(errorText(error), true) })
                },
              }, '修正 cwd'),
              h('button', {
                className: 'dssync-mini', type: 'button', key: id + ':skip',
                onClick: function (event) {
                  event.stopPropagation()
                  model.correctCwd(id, 'skip').then(function (result) {
                    if (!result || result.ok !== true) {
                      model.toast((result && result.message) || '导入失败', true)
                      return
                    }
                    model.toast('已按原 cwd 导入')
                  }).catch(function (error) { model.toast(errorText(error), true) })
                },
              }, '仍然导入'),
            ]
          }

          function blockedActions(id, entry) {
            function settle() {
              model.resolveBlocked(id, 'ignore', entry && entry.createdAt, entry && entry.formatVersion).then(function (result) {
                if (!result || result.ok !== true) {
                  model.toast((result && result.error && result.error.message) || '处理失败', true)
                  return
                }
                model.toast('已改为仅本地继续；远端事件不会并入')
              }).catch(function (error) { model.toast(errorText(error), true) })
            }
            return [
              h('button', {
                className: 'dssync-mini', type: 'button', key: id + ':detail',
                onClick: function (event) { event.stopPropagation(); model.openDetail(id, 'diagnosis') },
              }, '详情'),
              h('button', {
                className: 'dssync-mini', type: 'button', key: id + ':ignore',
                title: '保留本机版本，停止该会话同步；远端事件不会并入',
                onClick: function (event) { event.stopPropagation(); settle() },
              }, '仅本地继续'),
              h('button', {
                className: 'dssync-mini dssync-mini-danger', type: 'button', key: id + ':replace',
                title: '备份本地后删除，并让远端重建同一会话',
                onClick: function (event) {
                  event.stopPropagation()
                  model.prepareReplace(id).then(function (result) {
                    if (!result || result.ok !== true) {
                      model.toast((result && result.error && result.error.message) || '生成覆盖脚本失败', true)
                    }
                  }).catch(function (error) { model.toast(errorText(error), true) })
                },
              }, '接受远端'),
            ]
          }

          function decisionActions(id, entry) {
            return [
              h('button', {
                className: 'dssync-mini', type: 'button', key: id + ':detail',
                onClick: function (event) { event.stopPropagation(); model.openDetail(id, 'diagnosis') },
              }, '详情'),
              h('button', {
                className: 'dssync-mini', type: 'button', key: id + ':restore',
                onClick: function (event) {
                  event.stopPropagation()
                  model.resolveBlocked(id, 'restore', entry.createdAt, entry.formatVersion).then(function (result) {
                    if (!result || result.ok !== true) {
                      model.toast((result && result.error && result.error.message) || '恢复失败', true)
                      return
                    }
                    model.toast('已恢复分叉拦截')
                  }).catch(function (error) { model.toast(errorText(error), true) })
                },
              }, '恢复同步'),
              h('button', {
                className: 'dssync-mini dssync-mini-danger', type: 'button', key: id + ':replace',
                title: '备份本地后删除，并让远端重建同一会话',
                onClick: function (event) {
                  event.stopPropagation()
                  model.prepareReplace(id).then(function (result) {
                    if (!result || result.ok !== true) {
                      model.toast((result && result.error && result.error.message) || '生成覆盖脚本失败', true)
                    }
                  }).catch(function (error) { model.toast(errorText(error), true) })
                },
              }, '接受远端'),
            ]
          }

          var rows = sessions.map(function (session) {
            var blockedEntry = blockedEntryOf(session)
            var decisionEntry = decisionEntryOf(session)
            var isBlocked = blockedEntry !== null
            var isResolved = decisionEntry !== null
            var decisionTag = isResolved ? '仅本地' : ''
            var relation = relationOfSession(session)
            var execution = executionOfSession(session)
            var executionError = execution.error || {}
            var stage = sessionStage(session)
            var waitingStage = isWaitingStage(stage) || execution.outcome === 'exec.write-owned'
            var stageText = stage === 'done' || stage === 'failed' ? '' : stageLabel(stage)
            var tag = isBlocked ? '分叉'
              : isResolved ? decisionTag
                : execution.outcome === 'exec.failed' ? '失败'
                  : execution.outcome === 'exec.write-owned' ? '会话已被 DSH 打开'
                    : execution.outcome === 'exec.partial' ? '尾部待继续'
                      : execution.outcome === 'exec.blocked' ? '被阻塞'
                        : execution.phase === 'exec.running' && stageText !== '' ? stageText
                          : relation === 'plan.local-ahead' ? '本地领先'
                            : relation === 'plan.remote-ahead' ? '远端领先'
                              : relation === 'plan.local-missing' ? '待拉取'
                                : relation === 'plan.remote-missing' ? '待上传'
                                  : relation === 'plan.workspace-unmapped' ? '待映射'
                                    : relation === 'plan.remote-deleted' ? '远端已删除'
                                      : relation === 'plan.in-sync' ? '已同步'
                                        : execution.phase === 'exec.queued' || execution.phase === 'exec.holding'
                                          ? (stageText || '待开始')
                                          : waitingStage ? (stageText || '等待')
                                            : session.live ? '已加载'
                                              : session.cwdPending ? 'cwd 外' : '等待'
            var counts = []
            var liveRunning = execution.phase === 'exec.running'
            if (execution.direction === 'push' && execution.totalEvents > 0
              && (liveRunning || execution.doneEvents > 0)) {
              counts.push('↑ ' + execution.doneEvents + '/' + execution.totalEvents)
            } else if (session.pending && session.pending.upload > 0) {
              counts.push('↑ ' + session.pending.upload)
            }
            if (execution.direction === 'pull' && execution.totalEvents > 0
              && (liveRunning || execution.doneEvents > 0)) {
              var pullText = '↓ ' + execution.doneEvents + '/' + execution.totalEvents
              if (!liveRunning && session.pending && session.pending.download > 0) {
                pullText += '（待 ' + session.pending.download + '）'
              }
              counts.push(pullText)
            } else if (session.pending && session.pending.download > 0) {
              counts.push('↓ ' + session.pending.download)
            }
            if (session.compression === 'zstd') counts.push('zstd')
            else if (session.compression === 'mixed') counts.push('zstd 混合')
            var attention = tag === '远端领先' || tag === '已加载' || tag === '待映射' || tag === 'cwd 外'
            var queued = tag === '本地领先' || tag === '远端领先' || tag === '待拉取' || tag === '待上传'
            var stateClass = isBlocked || execution.outcome === 'exec.failed' ? 'bad'
              : relation === 'plan.in-sync' || relation === 'plan.remote-deleted' || isResolved ? 'ok'
                : waitingStage || queued ? 'waiting'
                  : execution.phase === 'exec.running' || execution.phase === 'exec.queued'
                    || execution.phase === 'exec.holding' || attention ? 'run' : ''
            return h('div', {
              className: 'dssync-rowline' + (focusSessionId === session.sessionId ? ' focus' : ''),
              key: session.sessionId,
              'data-session-id': session.sessionId,
            },
              h('span', { className: 'dssync-st ' + stateClass }),
              h('span', { className: 'name' }, sessionLabel(session.sessionId)),
              counts.length > 0 ? h('span', { className: 'dssync-events' }, counts.join(' · ')) : null,
              h('span', { className: 'tag' }, tag),
              isBlocked ? h('span', { className: 'dssync-warn', title: '本地与远端历史已分叉，已阻止继续写入' }, '已阻止') : null,
              isBlocked ? blockedActions(session.sessionId, blockedEntry) : null,
              isResolved ? h('span', { className: 'dssync-warn', title: decisionEntry.message }, decisionTag) : null,
              isResolved ? decisionActions(session.sessionId, decisionEntry) : null,
              !isBlocked && !isResolved && execution.outcome === 'exec.failed'
                ? h('button', {
                  className: 'dssync-mini', type: 'button', key: session.sessionId + ':detail',
                  onClick: function (event) { event.stopPropagation(); model.openDetail(session.sessionId, 'diagnosis') },
                }, '详情')
                : null,
              !isBlocked && !isResolved && session.cwdPending ? h('span', {
                className: 'dssync-warn', title: '最后 cwd 在工作区外，跨设备可能无法正确恢复',
              }, 'cwd 外') : null,
              !isBlocked && !isResolved && session.cwdPending ? cwdActions(session.sessionId) : null)
          })

          function renderTaskRow(task, taskScan) {
            var totalEvents = task.totalEvents || 0
            var doneEvents = task.doneEvents || 0
            var stageText = stageLabel(task.stage)
            var tag = task.state === 'checking' ? '校验中'
              : task.state === 'done' ? '完成'
                : task.state === 'blocked' ? '分叉'
                  : task.state === 'failed' ? '失败'
                    : task.state === 'deferred' ? '等待'
                      : task.state === 'running'
                        ? (stageText || (task.direction === 'push' ? '上传中' : '下载中'))
                        : task.direction === 'push' ? '待上传' : '待拉取'
            var counts = totalEvents > 0 && task.state !== 'checking'
              ? [(task.direction === 'push' ? '↑ ' : '↓ ') + doneEvents + '/' + totalEvents]
              : []
            var stateClass = task.state === 'failed' || task.state === 'blocked' ? 'bad'
              : task.state === 'done' ? 'ok'
                : task.state === 'running' || task.state === 'checking' ? 'run'
                  : task.state === 'deferred' ? 'waiting' : ''
            return h('div', {
              className: 'dssync-rowline' + (taskScan && taskScan.currentSessionId === task.sessionId ? ' focus' : ''),
              'data-session-id': task.sessionId,
            },
              h('span', { className: 'dssync-st ' + stateClass }),
              h('span', { className: 'name' }, sessionLabel(task.sessionId)),
              counts.length > 0 ? h('span', { className: 'dssync-events' }, counts.join(' · ')) : null,
              h('span', { className: 'tag' }, tag),
              task.error ? h('button', {
                className: 'dssync-mini', type: 'button', title: task.error,
                onClick: function (event) { event.stopPropagation(); model.openDetail(task.sessionId, 'diagnosis') },
              }, '详情') : null)
          }

          var head = h('div', {
            className: 'dssync-bubble-head', role: 'button', tabIndex: 0,
            'aria-expanded': open, 'aria-label': open ? '收起同步会话' : '展开同步会话',
            onClick: onHead,
            onKeyDown: function (event) {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              onHead()
            },
          },
          h('button', {
            className: 'dssync-cloud', type: 'button', title: collapsed ? '展开会话同步' : '收起为图标',
            'aria-label': collapsed ? '展开会话同步' : '收起会话同步',
            onClick: function (event) { event.stopPropagation(); onIcon() },
          }, cloudIcon(), h('span', { className: 'dssync-dot ' + dot })),
          h('div', { className: 'dssync-label' },
            h('b', null, title),
            h('span', null, subtitle)),
          h('span', { className: 'dssync-count' }, done + '/' + total),
          h('button', {
            className: 'dssync-chev', type: 'button', 'aria-label': open ? '收起同步会话列表' : '展开同步会话列表',
            'aria-expanded': open, onClick: onListToggle,
          }, chevronIcon()))

          var panel = h('div', { className: 'dssync-collapse' },
            h('div', { className: 'dssync-collapse-in' },
              h('div', {
                className: 'dssync-panel',
                ref: panelRef,
                onWheel: pauseFollowOnUserScroll,
                onTouchMove: pauseFollowOnUserScroll,
              }, useTasks
                ? h(AnimatedTaskRows, {
                  tasks: taskList, scan: scan, renderRow: renderTaskRow,
                  empty: taskList.length === 0
                    ? h('div', { className: 'dssync-note dssync-idle' }, syncIdleLine(new Date(), idleTick, status ? status.lastSuccess : null))
                    : undefined,
                })
                : rows.length > 0
                  ? rows
                  : h('div', { className: 'dssync-note dssync-idle' }, syncIdleLine(new Date(), idleTick, status ? status.lastSuccess : null))),
              leaseBlocked ? h('div', { className: 'dssync-error' }, leaseErrorText(lease)) : null,
              status && status.lastError ? h('div', { className: 'dssync-error' }, status.lastError.message + (status.retryCount > 0 ? ' · 已重试 ' + status.retryCount + ' 次' : '')) : null,
              h('div', { className: 'dssync-foot' },
                h('span', null, running ? '正在同步…' : failed ? '已暂停' : blockedCount > 0 ? '有分叉待处理' : deferred > 0 ? '有会话待处理' : planned > 0 ? '等待开始' : '全部完成'),
                h('span', { className: 'spacer' }),
                !follow && focusSessionId !== null
                  ? h('button', { className: 'dssync-mini', type: 'button', onClick: resumeFollow }, '回到当前同步')
                  : null,
                h('button', { className: 'dssync-mini', type: 'button', disabled: syncing || running, 'aria-busy': syncing, onClick: triggerSync }, syncing || running ? '同步中…' : '立即同步'),
                h('button', { className: 'dssync-mini', type: 'button', onClick: props.openSettings }, '设置'))))

          var bubble = h('div', { className: 'dssync-bubble' + openClass + collapsedClass + badClass, 'aria-live': 'polite' },
            head,
            h('div', { className: 'dssync-segbar', 'aria-hidden': 'true' },
              h('span', { className: 'dssync-seg-end', title: '本机' }, computerIcon()),
              h('span', { className: 'dssync-seg-track' }, segments),
              h('span', { className: 'dssync-seg-end remote', title: '服务端' }, serverIcon())),
            panel)

          var wrap = h('div', {
            className: 'dssync-bubble-wrap' + collapsedClass,
            onPointerEnter: function () {
              hoveringRef.current = true
              clearBlur()
              clearHide()
            },
            onPointerLeave: function () {
              hoveringRef.current = false
              scheduleBlur()
            },
            onFocus: function () {
              focusWithinRef.current = true
              clearBlur()
              clearHide()
            },
            onBlur: function (event) {
              focusWithinRef.current = !!(event.currentTarget.contains && event.currentTarget.contains(event.relatedTarget))
              if (!focusWithinRef.current) scheduleBlur()
            },
            onPointerDown: onPointerDown,
          }, bubble)

          return h('div', { className: 'dssync' }, wrap, h(Toast, { model: model }))
        }

        /* ---------- 客户端防护 ---------- */

        function SyncComposerGuard(props) {
          var state = useModel(props.model)
          var session = props.session
          var sessionId = session && session.sessionId ? String(session.sessionId) : ''
          var localAttachments = useLocalAttachmentStatus(sessionId)
          var attachmentReason = localAttachments && localAttachments.data && localAttachments.data.localMissing > 0
            ? '本机缺少 ' + localAttachments.data.localMissing + ' 个附件，先补齐后才能继续发送'
            : null
          var reason = sessionId === '' ? null : (attachmentReason || sessionBlockReason(state.status, sessionId))
          useEffect(function () {
            if (sessionId === '') return undefined
            props.setBlock(sessionId, reason)
            return function () { props.setBlock(sessionId, null) }
          }, [sessionId, reason])
          return null
        }

        return {
          Bubble: Bubble,
          SyncComposerGuard: SyncComposerGuard,
        }
      },
    }
  },
})
