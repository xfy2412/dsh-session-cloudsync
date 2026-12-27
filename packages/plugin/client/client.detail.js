// dsh-session-cloudsync 浏览器分块：统一会话详情、替换确认与图状态。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.detail.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h
        var useEffect = _runtime.useEffect
        var useLayoutEffect = _runtime.useLayoutEffect
        var useRef = _runtime.useRef
        var useState = _runtime.useState
        var _helpers = imports.helpers
        var blockedEntryOf = _helpers.blockedEntryOf
        var decisionEntryOf = _helpers.decisionEntryOf
        var errorText = _helpers.errorText
        var executionOfSession = _helpers.executionOfSession
        var findSession = _helpers.findSession
        var relationOfSession = _helpers.relationOfSession
        var shieldIcon = _helpers.shieldIcon
        var shortDisplaySessionId = _helpers.shortDisplaySessionId
        var taskOf = _helpers.taskOf
        var writeClipboard = _helpers.writeClipboard
        var _sessionState = imports.sessionState
        var useActiveSession = _sessionState.useActiveSession
        var useActiveSessionLocal = _sessionState.useActiveSessionLocal
        var useLocalAttachmentStatus = _sessionState.useLocalAttachmentStatus
        var _model = imports.model
        var useModel = _model.useModel
        var _ui = imports.ui
        var Toast = _ui.Toast

          /* ---------- 远端覆盖本地向导 ---------- */

        /**
         * 统一会话详情：气泡、底栏和列表打开保护都打开这里。
         * 只读现有 status/task/session-status 字段；操作仍走 Host 的既有 control。
         */
        function detailConditionTitle(kind) {
          switch (kind) {
            case 'diverged': return '历史分叉'
            case 'attachment': return '附件缺失'
            case 'lease-held': return '等待同步租约'
            case 'auth': return '设备认证失败'
            case 'forbidden': return '没有同步权限'
            case 'not-found': return '远端会话不存在'
            case 'gone': return '远端会话已删除'
            case 'quota': return '服务端空间不足'
            case 'rate-limited': return '服务端限流'
            case 'network': return '网络不可用'
            case 'server': return '服务端错误'
            case 'format': return '同步格式不兼容'
            case 'crypto': return '同步内容无法解密'
            case 'config': return '同步配置不完整'
            case 'unmapped': return '工作区未映射'
            case 'cwd': return 'cwd 在工作区外'
            default: return '同步需要处理'
          }
        }

        /**
         * 只把真实存在的情况提升为诊断；正常会话不产生 unknown。
         * @param session - 聚合会话状态。
         * @param task - 当前任务。
         * @param localMissing - 本机缺失附件数。
         * @param view - /session-status 视图。
         * @returns 诊断，或 null。
         */
        function detailConditionOf(session, task, localMissing, view) {
          var blocked = blockedEntryOf(session)
          var execution = executionOfSession(session)
          var error = execution.error || {}
          var kind = error.kind
            ? error.kind
            : task && task.kind
              ? task.kind
              : ''
          var message = error.message
            ? error.message
            : task && task.error
              ? task.error
              : ''
          if (blocked !== null || (task && task.state === 'blocked')) {
            return { kind: kind === '' ? 'diverged' : kind, message: message || '会话历史已分叉' }
          }
          if (localMissing !== null && localMissing > 0) {
            return { kind: 'attachment', message: '本机缺少 ' + localMissing + ' 个附件' }
          }
          if (task && task.state === 'failed' && message !== '') {
            return { kind: kind === '' ? 'unknown' : kind, message }
          }
          if (task && task.state === 'deferred' && message !== '') {
            return { kind: kind === '' ? 'unknown' : kind, message }
          }
          if (session && execution.outcome === 'exec.failed' && message !== '') {
            return { kind: kind === '' ? 'unknown' : kind, message }
          }
          if (session && relationOfSession(session) === 'plan.workspace-unmapped') {
            return { kind: 'unmapped', message: '远端会话的工作区尚未映射到本机' }
          }
          if (session && session.cwdPending) {
            return { kind: 'cwd', message: '会话最后 cwd 在工作区外' }
          }
          return null
        }

        /** 从错误文本提取首个不一致 seq；拿不到时返回 null，不伪造。 */
        function mismatchSeqOf(message) {
          var match = /seq\s+(\d+)/iu.exec(String(message || ''))
          return match === null ? null : Number(match[1])
        }

        /**
         * 计算 mini Git 图的数据；远端是主分支，本地在需要时从共享前缀分叉。
         * @param view - /session-status 视图。
         * @param condition - 当前诊断。
         * @param localOnly - 是否仅本地。
         * @returns 图形数据。
         */
        function sessionGraphOf(view, condition, localOnly) {
          var local = view && typeof view.localLastSeq === 'number' ? view.localLastSeq : null
          var remote = view && typeof view.remoteLastSeq === 'number' ? view.remoteLastSeq : null
          var state = 'unknown'
          var common = null
          var split = null
          if (localOnly) state = 'local-only'
          else if (condition && condition.kind === 'diverged') state = 'diverged'
          else if (local !== null && remote !== null) {
            if (local === remote) state = 'synced'
            else if (local > remote) state = 'local-ahead'
            else state = 'remote-ahead'
          } else if (local !== null) state = 'local-only'
          else if (remote !== null) state = 'remote-only'
          if (local !== null && remote !== null) {
            common = Math.min(local, remote)
            if (state === 'diverged') {
              split = mismatchSeqOf(condition && condition.message)
              if (split !== null) common = split - 1
            }
          }
          return { state, common, split, local, remote }
        }

        /** 同步图的状态短标签。 */
        function graphStateLabel(state) {
          switch (state) {
            case 'synced': return '已同步'
            case 'local-ahead': return '本地领先'
            case 'remote-ahead': return '远端领先'
            case 'diverged': return '历史分叉'
            case 'local-only': return '仅本地'
            case 'remote-only': return '仅远端'
            default: return '状态未知'
          }
        }

        /**
         * 三次贝塞尔分支：起段快速抬离主干，随后平滑收敛到目标点。
         * 控制点随起终点缩放，端点移动时曲线不会突然换形。
         * @param fromX - 起点 x。
         * @param fromY - 起点 y。
         * @param toX - 终点 x。
         * @param toY - 终点 y。
         * @returns SVG path。
         */
        function branchPath(fromX, fromY, toX, toY) {
          var dx = toX - fromX
          var dy = toY - fromY
          var c1x = fromX + dx * 0.24
          var c1y = fromY + dy * 0.72
          var c2x = fromX + dx * 0.62
          var c2y = toY - dy * 0.08
          return 'M ' + fromX + ' ' + fromY
            + ' C ' + c1x.toFixed(2) + ' ' + c1y.toFixed(2)
            + ', ' + c2x.toFixed(2) + ' ' + c2y.toFixed(2)
            + ', ' + toX + ' ' + toY
        }

        /**
         * 本地领先越高，分叉端点抬得越高；差值接近 0 时回到主干。
         * @param local - 本地末 seq。
         * @param remote - 远端末 seq。
         * @returns 相对主干的抬升像素。
         */
        function localLiftOf(local, remote) {
          if (local === null || remote === null || local <= remote) return 0
          return 40 * (1 - Math.exp(-(local - remote) / 8))
        }

        /**
         * 给卡片视图加 120ms 减震：同步期间 seq/状态频繁刷新时，避免图形来回闪。
         * 切换会话立即采用新值，不沿用上一个会话的数据。
         * @param view - /session-status 视图。
         * @param key - 会话 id。
         * @returns 稳定后的视图。
         */
        function useStableView(view, key) {
          var pair = useState(view)
          var stable = pair[0]
          var setStable = pair[1]
          var previousKey = useRef(key)
          useEffect(function () {
            if (previousKey.current !== key) {
              previousKey.current = key
              setStable(view)
              return undefined
            }
            var timer = setTimeout(function () { setStable(view) }, 120)
            return function () { clearTimeout(timer) }
          }, [view, key])
          return stable
        }

        /**
         * 平滑本地领先高度；避免 SVG 属性直接跳变。
         * @param target - 目标抬升像素。
         * @returns 当前动画高度。
         */
        function useAnimatedLift(target) {
          var pair = useState(target)
          var value = pair[0]
          var setValue = pair[1]
          var current = useRef(target)
          useEffect(function () {
            var from = current.current
            if (from === target) return undefined
            var startedAt = performance.now()
            var frame = 0
            function tick(now) {
              var progress = Math.min(1, (now - startedAt) / 420)
              var eased = 1 - Math.pow(1 - progress, 3)
              var next = from + (target - from) * eased
              current.current = next
              setValue(next)
              if (progress < 1) frame = requestAnimationFrame(tick)
            }
            frame = requestAnimationFrame(tick)
            return function () { cancelAnimationFrame(frame) }
          }, [target])
          return value
        }

        /**
         * 横向 mini Git 图：共享前缀为主干，远端沿主干继续，本地按需分叉。
         * @param graph - sessionGraphOf 的结果。
         * @returns SVG。
         */
        function miniGitGraph(graph, animation) {
          var green = '#3fb950'
          var amber = '#d29922'
          var blue = '#58a6ff'
          var flowAmber = '#ffe08a'
          var flowBlue = '#c9e2ff'
          var red = '#f85149'
          var muted = '#8b949e'
          var start = 34
          var splitX = 250
          var tipX = 478
          var mainY = 68
          var localLift = animation && typeof animation.localLift === 'number'
            ? animation.localLift
            : localLiftOf(graph.local, graph.remote)
          var localY = graph.state === 'local-ahead' ? mainY - localLift : 28
          var seq = function (value) { return value === null ? '?' : String(value) }
          var line = function (x1, y1, x2, y2, color, dashed) {
            return h('line', {
              x1: x1, y1: y1, x2: x2, y2: y2, stroke: color, strokeWidth: 2,
              strokeLinecap: 'round', strokeDasharray: dashed ? '5 4' : undefined,
            })
          }
          var node = function (cx, cy, color, label, dy) {
            return [
              h('circle', {
                cx: cx, cy: cy, r: 4.5, fill: color, stroke: '#17171c', strokeWidth: 2,
                style: { transition: 'opacity .3s ease' },
              }),
              h('text', {
                x: cx, y: cy + (dy === undefined ? 18 : dy), fill: color, fontSize: 10.5,
                textAnchor: 'middle', fontFamily: 'ui-monospace, monospace',
              }, label),
            ]
          }
          var shapes = []
          var labels = []
          var moving = []
          var commonLabel = graph.common === null ? '相同 ?' : '相同 ' + graph.common
          if (graph.state === 'synced') {
            shapes.push(line(start, mainY, tipX, mainY, green))
            shapes.push(node(tipX, mainY, green, '远端/本地 ' + seq(graph.local)))
            labels.push(h('text', { x: tipX / 2, y: mainY - 12, fill: green, fontSize: 10.5, textAnchor: 'middle' }, '相同前缀 · 已同步'))
          } else if (graph.state === 'remote-ahead') {
            shapes.push(line(start, mainY, splitX, mainY, green))
            shapes.push(line(splitX, mainY, tipX, mainY, blue))
            shapes.push(line(splitX, mainY, splitX, localY, amber))
            shapes.push(node(splitX, localY, amber, '本地 ' + seq(graph.local), -10))
            shapes.push(node(tipX, mainY, blue, '远端 ' + seq(graph.remote)))
            labels.push(h('text', { x: splitX, y: mainY - 10, fill: green, fontSize: 10.5, textAnchor: 'middle' }, commonLabel))
          } else if (graph.state === 'local-ahead') {
            shapes.push(line(start, mainY, splitX, mainY, green))
            shapes.push(line(splitX, mainY, tipX, mainY, amber, true))
            shapes.push(h('path', {
              d: branchPath(splitX, mainY, tipX, localY),
              fill: 'none', stroke: amber, strokeWidth: 2, strokeLinecap: 'round',
              style: { transition: 'opacity .3s ease' },
            }))
            shapes.push(node(splitX, mainY, blue, '远端 ' + seq(graph.remote), 18))
            shapes.push(node(tipX, localY, amber, '本地 ' + seq(graph.local), -10))
            labels.push(h('text', { x: (start + splitX) / 2, y: mainY - 10, fill: green, fontSize: 10.5, textAnchor: 'middle' }, commonLabel))
            labels.push(h('text', { x: (splitX + tipX) / 2, y: mainY - 10, fill: amber, fontSize: 10.5, textAnchor: 'middle' }, '可推送'))
          } else if (graph.state === 'diverged') {
            shapes.push(line(start, mainY, splitX, mainY, green))
            shapes.push(line(splitX, mainY, tipX, mainY, blue))
            shapes.push(h('path', {
              d: branchPath(splitX, mainY, tipX, localY),
              fill: 'none', stroke: amber, strokeWidth: 2, strokeLinecap: 'round',
              style: { transition: 'opacity .3s ease' },
            }))
            shapes.push(h('polygon', {
              points: (splitX - 6) + ',' + mainY + ' ' + splitX + ',' + (mainY - 7) + ' ' + (splitX + 6) + ',' + mainY + ' ' + splitX + ',' + (mainY + 7),
              fill: red, stroke: '#17171c', strokeWidth: 1.5,
            }))
            shapes.push(h('text', {
              x: splitX, y: mainY + 22, fill: red, fontSize: 10.5, textAnchor: 'middle',
            }, graph.split === null ? '分叉点未知' : '分叉 ' + graph.split))
            shapes.push(node(tipX, localY, amber, '本地 ' + seq(graph.local), -10))
            shapes.push(node(tipX, mainY, blue, '远端 ' + seq(graph.remote)))
            labels.push(h('text', { x: (start + splitX) / 2, y: mainY - 10, fill: green, fontSize: 10.5, textAnchor: 'middle' }, commonLabel))
          } else {
            var color = graph.state === 'local-only' ? amber : muted
            shapes.push(line(start, mainY, tipX, mainY, color, graph.state === 'unknown'))
            if (graph.local !== null) shapes.push(node(tipX, mainY, color, '本地 ' + seq(graph.local)))
            if (graph.state === 'local-only') {
              shapes.push(line(start, localY, tipX, localY, muted, true))
              labels.push(h('text', { x: tipX / 2, y: localY - 8, fill: muted, fontSize: 10.5, textAnchor: 'middle' }, '远端不参与同步'))
            }
          }
          if (animation && animation.running) {
            if (animation.direction === 'pull' && graph.remote !== null) {
              moving.push(h('line', {
                x1: splitX, y1: mainY, x2: tipX, y2: mainY,
                stroke: flowBlue, strokeWidth: 4, strokeLinecap: 'round', className: 'dssync-graph-flow',
              }))
            } else if (animation.direction === 'push' && graph.local !== null) {
              if (graph.state === 'local-ahead' || graph.state === 'diverged') {
                moving.push(h('path', {
                  d: branchPath(splitX, mainY, tipX, localY),
                  fill: 'none', stroke: flowAmber, strokeWidth: 4, strokeLinecap: 'round',
                  className: 'dssync-graph-flow',
                }))
              } else {
                moving.push(h('line', {
                  x1: start, y1: mainY, x2: tipX, y2: mainY,
                  stroke: flowAmber, strokeWidth: 4, strokeLinecap: 'round', className: 'dssync-graph-flow',
                }))
              }
            }
          }
          if (animation && animation.completed) {
            var doneY = animation.direction === 'push' && (graph.state === 'local-ahead' || graph.state === 'diverged')
              ? localY
              : mainY
            var doneColor = graph.state === 'diverged' ? red : green
            moving.push(h('circle', {
              className: 'dssync-graph-done', cx: tipX, cy: doneY, r: 5, fill: doneColor,
            }))
          }
          if (animation && animation.mergeAdvance && graph.state === 'synced') {
            moving.push(h('circle', {
              className: 'dssync-graph-advance', cx: splitX, cy: mainY, r: 4, fill: green,
            }))
            moving.push(h('text', {
              className: 'dssync-graph-advance', x: (start + splitX) / 2, y: mainY - 10,
              fill: green, fontSize: 10.5, textAnchor: 'middle',
            }, commonLabel))
          }
          return h('svg', {
            viewBox: '0 0 520 118', width: '100%', height: '118', role: 'img',
            'aria-label': graphStateLabel(graph.state) + '：本地 ' + seq(graph.local) + '，远端 ' + seq(graph.remote),
            style: { display: 'block', overflow: 'visible' },
          }, labels.concat(shapes).concat(moving))
        }

        function SessionDetailCard(props) {
          var model = props.model
          var state = useModel(model)
          var target = state.detailSessionId === null || state.detailSessionId === undefined
            ? ''
            : String(state.detailSessionId)
          var mode = state.detailMode === 'diagnosis' ? 'diagnosis' : 'overview'
          var viewPair = useState(null)
          var view = viewPair[0]
          var setView = viewPair[1]
          var stableView = useStableView(view, target)
          var busyPair = useState(false)
          var busy = busyPair[0]
          var setBusy = busyPair[1]
          var activeSessionIdForCard = useActiveSession()
          var activeSessionLocalForCard = useActiveSessionLocal()
          var localAttachments = useLocalAttachmentStatus(target)
          var taskAtRender = target === '' ? null : taskOf(state.status, target)
          var completedPair = useState(false)
          var completed = completedPair[0]
          var setCompleted = completedPair[1]
          var mergePair = useState(null)
          var mergeState = mergePair[0]
          var setMergeState = mergePair[1]
          var debugGraphPair = useState(null)
          var debugGraph = debugGraphPair[0]
          var setDebugGraph = debugGraphPair[1]
          var debugRunningPair = useState(null)
          var debugRunning = debugRunningPair[0]
          var setDebugRunning = debugRunningPair[1]
          var debugCompletedPair = useState(false)
          var debugCompleted = debugCompletedPair[0]
          var setDebugCompleted = debugCompletedPair[1]
          var previousTaskState = useRef(taskAtRender ? taskAtRender.state : '')
          var previousEndpoints = useRef({ target: '', local: null, remote: null })
          var mergeTimers = useRef([])
          var liftLocal = debugGraph && typeof debugGraph.local === 'number'
            ? debugGraph.local
            : (activeSessionIdForCard === target && activeSessionLocalForCard.live === true
                && typeof activeSessionLocalForCard.localLastSeq === 'number'
              ? activeSessionLocalForCard.localLastSeq
              : stableView && typeof stableView.localLastSeq === 'number' ? stableView.localLastSeq : null)
          var liftRemote = debugGraph && typeof debugGraph.remote === 'number'
            ? debugGraph.remote
            : stableView && typeof stableView.remoteLastSeq === 'number' ? stableView.remoteLastSeq : null
          var targetLift = mergeState !== null && mergeState.phase === 'drop'
            ? 0
            : liftLocal !== null && liftRemote !== null && liftLocal > liftRemote
              ? localLiftOf(liftLocal, liftRemote)
              : 0
          var animatedLift = useAnimatedLift(targetLift)

          useEffect(function () {
            if (target === '') {
              setView(null)
              return undefined
            }
            var cancelled = false
            model.sessionStatus(target).then(function (value) {
              if (!cancelled) setView(value || null)
            }, function () {
              // 同步期间瞬时的 4xx/网络失败不清空已有视图，避免图形闪回 unknown。
            })
            return function () { cancelled = true }
          }, [target])

          useEffect(function () {
            if (target === '') return undefined
            var version = state.status && typeof state.status.statusVersion === 'number'
              ? state.status.statusVersion
              : 0
            if (version === 0) return undefined
            var cancelled = false
            var timer = setTimeout(function () {
              model.sessionStatus(target).then(function (value) {
                if (!cancelled) setView(value || null)
              }, function () {
                // 保留上一份有效视图，等下一次 status 版本再刷新。
              })
            }, 250)
            return function () {
              cancelled = true
              clearTimeout(timer)
            }
          }, [target, state.status && state.status.statusVersion])

          useEffect(function () {
            var next = taskAtRender ? taskAtRender.state : ''
            if (next === 'done' && previousTaskState.current !== 'done') {
              setCompleted(true)
              var timer = setTimeout(function () { setCompleted(false) }, 1000)
              previousTaskState.current = next
              return function () { clearTimeout(timer) }
            }
            previousTaskState.current = next
            return undefined
          }, [target, taskAtRender && taskAtRender.state])

          useLayoutEffect(function () {
            var local = stableView && typeof stableView.localLastSeq === 'number' ? stableView.localLastSeq : null
            var remote = stableView && typeof stableView.remoteLastSeq === 'number' ? stableView.remoteLastSeq : null
            if (activeSessionIdForCard === target && activeSessionLocalForCard.live === true
              && typeof activeSessionLocalForCard.localLastSeq === 'number') {
              local = activeSessionLocalForCard.localLastSeq
            }
            var previous = previousEndpoints.current
            if (previous.target !== target) {
              mergeTimers.current.forEach(function (timer) { clearTimeout(timer) })
              mergeTimers.current = []
              setMergeState(null)
            }
            if (target !== '' && previous.target === target
              && previous.local !== null && previous.remote !== null
              && previous.local > previous.remote
              && local !== null && remote !== null && local === remote) {
              var from = { local: previous.local, remote: previous.remote }
              setMergeState({ phase: 'drop', from })
              mergeTimers.current.forEach(function (timer) { clearTimeout(timer) })
              mergeTimers.current = [setTimeout(function () {
                setMergeState({ phase: 'advance', from })
              }, 420), setTimeout(function () { setMergeState(null) }, 1_050)]
              previousEndpoints.current = { target, local, remote }
              return undefined
            }
            previousEndpoints.current = { target, local, remote }
            return undefined
          }, [
            target,
            stableView && stableView.localLastSeq,
            stableView && stableView.remoteLastSeq,
            activeSessionIdForCard,
            activeSessionLocalForCard && activeSessionLocalForCard.localLastSeq,
          ])

          useEffect(function () {
            return function () {
              mergeTimers.current.forEach(function (timer) { clearTimeout(timer) })
              mergeTimers.current = []
            }
          }, [])

          useEffect(function () {
            setDebugGraph(null)
            setDebugRunning(null)
            setDebugCompleted(false)
            return undefined
          }, [target])

          if (target === '') return null

          var session = findSession(state.status, target)
          var task = taskAtRender
          var blocked = blockedEntryOf(session)
          var decision = decisionEntryOf(session)
          var localMissing = localAttachments && localAttachments.data && typeof localAttachments.data.localMissing === 'number'
            ? localAttachments.data.localMissing
            : null
          var activeLocal = activeSessionIdForCard === target ? activeSessionLocalForCard : null
          var liveLocalSeq = activeLocal && activeLocal.live === true && typeof activeLocal.localLastSeq === 'number'
            ? activeLocal.localLastSeq
            : null
          var viewForCard = stableView === null && liveLocalSeq === null
            ? null
            : Object.assign({}, stableView || {}, liveLocalSeq === null ? {} : { localLastSeq: liveLocalSeq })
          var condition = detailConditionOf(session, task, localMissing, viewForCard)
          var localOnly = decision !== null && decision !== undefined
          var effectiveMode = mode === 'diagnosis' && condition !== null ? 'diagnosis' : 'overview'
          var graph = sessionGraphOf(viewForCard, condition, localOnly)
          var baseGraph = debugGraph === null ? graph : Object.assign({}, graph, debugGraph)
          var graphForCard = mergeState !== null && mergeState.phase === 'drop'
            ? {
              ...baseGraph,
              state: 'local-ahead',
              local: mergeState.from.local,
              remote: mergeState.from.remote,
              common: mergeState.from.remote,
            }
            : baseGraph
          var title = effectiveMode === 'diagnosis'
            ? detailConditionTitle(condition === null ? 'unknown' : condition.kind)
            : '会话同步'
          var sessionTitle = ''
          try {
            sessionTitle = props.titleOf ? String(props.titleOf(target) || '') : ''
          } catch (error) {
            sessionTitle = ''
          }
          if (sessionTitle === '') sessionTitle = shortDisplaySessionId(target)
          var statusLabel = graphStateLabel(graphForCard.state)
          var diagnostic = [
            '插件：dsh-session-cloudsync',
            '会话：' + target,
            '状态：' + graphStateLabel(graphForCard.state),
            '分类：' + (condition === null ? '无' : condition.kind),
            '本地 seq：' + (graphForCard.local === null ? '未知' : graphForCard.local),
            '远端 seq：' + (graphForCard.remote === null ? '未知' : graphForCard.remote),
            condition === null ? '无原因说明' : '原因：' + condition.message,
          ].join('\n')
          var lastSync = state.status && typeof state.status.lastSuccess === 'number' && state.status.lastSuccess > 0
            ? new Date(state.status.lastSuccess).toLocaleTimeString()
            : '暂无'

          function close() {
            if (!busy) model.closeDetail()
          }
          function openDiagnosis() {
            model.openDetail(target, 'diagnosis')
          }
          function retry() {
            if (busy) return
            setBusy(true)
            model.syncNow().then(function (result) {
              setBusy(false)
              if (result && result.ok === false) model.toast(result.message || '同步失败', true)
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }
          function acceptRemote() {
            if (busy) return
            setBusy(true)
            model.prepareReplace(target).then(function (result) {
              setBusy(false)
              if (!result || result.ok !== true) {
                model.toast((result && result.error && result.error.message) || '生成覆盖脚本失败', true)
                return
              }
              model.closeDetail()
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }
          function onlyLocal() {
            if (busy || blocked === null || blocked.createdAt === undefined || blocked.formatVersion === undefined) return
            setBusy(true)
            model.resolveBlocked(target, 'ignore', blocked.createdAt, blocked.formatVersion).then(function (result) {
              setBusy(false)
              if (!result || result.ok !== true) {
                model.toast((result && result.error && result.error.message) || '处理失败', true)
                return
              }
              model.toast('已改为仅本地继续')
              model.closeDetail()
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }
          function restoreSync() {
            if (busy || decision === null || decision === undefined
              || decision.createdAt === undefined || decision.formatVersion === undefined) return
            setBusy(true)
            model.resolveBlocked(target, 'restore', decision.createdAt, decision.formatVersion).then(function (result) {
              setBusy(false)
              if (!result || result.ok !== true) {
                model.toast((result && result.error && result.error.message) || '恢复失败', true)
                return
              }
              model.toast('已恢复同步拦截')
              model.closeDetail()
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }
          function checkAttachments() {
            if (busy) return
            setBusy(true)
            model.repairAttachments(target).then(function (result) {
              setBusy(false)
              if (!result || typeof result.scanned !== 'number') {
                model.toast('附件检查没有返回结果', true)
                return
              }
              var failed = Array.isArray(result.failed) ? result.failed.length : 0
              model.toast('附件扫描 ' + result.scanned + ' 个，缺失 ' + result.missing + ' 个，补齐 ' + result.downloaded + ' 个'
                + (failed > 0 ? '；' + failed + ' 个失败' : ''), failed > 0)
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }
          function copyDiagnostic() {
            writeClipboard(diagnostic).then(function () {
              model.toast(effectiveMode === 'diagnosis' ? '诊断已复制' : '详情已复制')
            }, function () {
              model.toast('复制失败，请手动选择', true)
            })
          }

          function debugCurrentGraph() {
            return debugGraph === null ? graph : Object.assign({}, graph, debugGraph)
          }
          function debugGraphWith(local, remote) {
            var state = local === remote ? 'synced' : local > remote ? 'local-ahead' : 'remote-ahead'
            return {
              state,
              local,
              remote,
              common: Math.min(local, remote),
              split: null,
            }
          }
          function debugAddLocal() {
            var current = debugCurrentGraph()
            var local = current.local === null ? 100 : current.local
            var remote = current.remote === null ? local : current.remote
            setDebugGraph(debugGraphWith(local + 1, remote))
          }
          function debugAddRemote() {
            var current = debugCurrentGraph()
            var remote = current.remote === null ? 100 : current.remote
            var local = current.local === null ? remote : current.local
            setDebugGraph(debugGraphWith(local, remote + 1))
          }
          function debugPlayMerge() {
            var current = debugCurrentGraph()
            var local = current.local === null ? 100 : current.local
            var remote = current.remote === null ? local : current.remote
            if (local <= remote) {
              setDebugGraph(debugGraphWith(local, local))
              setDebugCompleted(true)
              setTimeout(function () { setDebugCompleted(false) }, 1000)
              return
            }
            var from = { local, remote }
            setDebugGraph(debugGraphWith(local, local))
            setMergeState({ phase: 'drop', from })
            mergeTimers.current.forEach(function (timer) { clearTimeout(timer) })
            mergeTimers.current = [setTimeout(function () {
              setMergeState({ phase: 'advance', from })
            }, 420), setTimeout(function () { setMergeState(null) }, 1_050)]
          }
          function debugPlayRunning(direction) {
            setDebugRunning(direction)
          }
          function debugReset() {
            mergeTimers.current.forEach(function (timer) { clearTimeout(timer) })
            mergeTimers.current = []
            setMergeState(null)
            setDebugGraph(null)
            setDebugRunning(null)
            setDebugCompleted(false)
          }

          return h('div', {
            className: 'dssync dssync-overlay' + (state.detailClosing ? ' dssync-closing' : ''),
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': title,
            onClick: function (event) { if (event.target === event.currentTarget) close() },
          },
            h('div', { className: 'dssync-wizard', style: { width: 'min(560px, 100%)' } },
              h('div', { className: 'dssync-wizard-head' },
                h('div', {
                  className: 'dssync-wizard-icon',
                  style: effectiveMode === 'diagnosis' ? { color: '#ffb1b1', background: 'rgba(239,68,68,.12)' } : undefined,
                }, effectiveMode === 'diagnosis' ? '!' : graphForCard.state === 'synced' ? '✓' : '↕'),
                h('div', null,
                  h('h2', null, title),
                  h('p', null, sessionTitle + ' · ' + shortDisplaySessionId(target))),
                h('span', {
                  className: 'dssync-chip',
                  style: { marginLeft: 'auto', color: graphForCard.state === 'synced' ? '#5fd39a' : graphForCard.state === 'diverged' ? '#ff8f8f' : '#e0b143' },
                }, statusLabel)),
              miniGitGraph(graphForCard, {
                running: mergeState === null && (debugRunning !== null
                  || (task !== null && (task.state === 'running' || task.state === 'queued' || task.state === 'checking'))),
                direction: debugRunning || (task === null ? null : task.direction),
                completed: mergeState === null && (completed || debugCompleted),
                localLift: animatedLift,
                mergeDrop: mergeState !== null && mergeState.phase === 'drop',
                mergeAdvance: mergeState !== null && mergeState.phase === 'advance',
              }),
              h('div', { className: 'dssync-note', style: { whiteSpace: 'normal' } },
                '本地 ' + (graphForCard.local === null ? '未知' : graphForCard.local)
                + ' · 远端 ' + (graphForCard.remote === null ? '未知' : graphForCard.remote)
                + ' · 上次同步 ' + lastSync
                + (localMissing === null ? '' : ' · 本机附件缺失 ' + localMissing)),
              effectiveMode === 'overview' && condition !== null
                ? h('div', { style: {
                  display: 'flex', alignItems: 'center', gap: '10px', marginTop: '7px',
                } },
                  h('div', { className: 'dssync-note warn', style: { flex: '1 1 auto', whiteSpace: 'normal' } },
                    '⚠ ' + detailConditionTitle(condition.kind) + '：' + condition.message),
                  h('button', { className: 'dssync-pill', type: 'button', onClick: openDiagnosis }, '查看诊断'))
                : null,
              effectiveMode === 'diagnosis' && condition !== null
                ? h('div', null,
                  h('div', { className: 'dssync-note warn', style: { whiteSpace: 'normal', lineHeight: 1.6 } },
                    detailConditionTitle(condition.kind) + '：' + condition.message),
                  h('details', { style: { marginTop: '8px' } },
                    h('summary', { style: { cursor: 'pointer', opacity: 0.7 } }, '技术细节'),
                    h('pre', {
                      style: {
                        margin: '8px 0 0', padding: '10px', borderRadius: '8px', background: 'rgba(127,127,127,.08)',
                        whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11px', lineHeight: 1.5,
                      },
                    }, diagnostic)))
                : null,
              h('div', { className: 'dssync-wizard-foot', style: { flexWrap: 'wrap' } },
                effectiveMode === 'diagnosis' && condition !== null && condition.kind === 'diverged'
                  ? h('button', {
                    className: 'dssync-pill primary', type: 'button', disabled: busy,
                    title: '备份本地后生成替换脚本；脚本执行时会自行检查 DSH 是否仍在运行',
                    onClick: acceptRemote,
                  }, '接受远端')
                  : null,
                effectiveMode === 'diagnosis' && condition !== null && condition.kind === 'diverged' && !localOnly
                  ? h('button', {
                    className: 'dssync-pill', type: 'button',
                    disabled: busy || blocked === null || blocked.createdAt === undefined || blocked.formatVersion === undefined,
                    onClick: onlyLocal,
                  }, '仅本地继续')
                  : null,
                localOnly
                  ? h('button', { className: 'dssync-pill', type: 'button', disabled: busy, onClick: restoreSync }, '恢复同步')
                  : null,
                (localMissing !== null && localMissing > 0) || effectiveMode === 'diagnosis'
                  ? h('button', { className: 'dssync-pill', type: 'button', disabled: busy, onClick: checkAttachments }, '检查附件')
                  : null,
                h('button', {
                  className: 'dssync-pill', type: 'button', disabled: busy,
                  onClick: retry,
                }, '立即同步'),
                h('button', { className: 'dssync-pill', type: 'button', disabled: busy, onClick: copyDiagnostic },
                  effectiveMode === 'diagnosis' ? '复制诊断' : '复制详情'),
                h('span', { className: 'spacer' }),
                h('button', { className: 'dssync-pill', type: 'button', onClick: close }, '关闭')),
              h('details', { style: { marginTop: '8px' } },
                h('summary', { style: { cursor: 'pointer', opacity: 0.55, fontSize: '11px' } }, '调试动画'),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' } },
                  h('button', { className: 'dssync-mini', type: 'button', onClick: debugAddLocal }, '本地事件 +1'),
                  h('button', { className: 'dssync-mini', type: 'button', onClick: debugAddRemote }, '远端事件 +1'),
                  h('button', { className: 'dssync-mini', type: 'button', onClick: debugPlayMerge }, '模拟同步完成'),
                  h('button', { className: 'dssync-mini', type: 'button', onClick: function () { debugPlayRunning('push') } }, '模拟推送中'),
                  h('button', { className: 'dssync-mini', type: 'button', onClick: function () { debugPlayRunning('pull') } }, '模拟拉取中'),
                  h('button', { className: 'dssync-mini', type: 'button', onClick: debugReset }, '重置'))),
            ),
            h(Toast, { model: model }))
        }

        function SessionDetailCardLegacy(props) {
          var model = props.model
          var state = useModel(model)
          var target = state.detailSessionId === null || state.detailSessionId === undefined
            ? ''
            : String(state.detailSessionId)
          var viewPair = useState(null)
          var view = viewPair[0]
          var setView = viewPair[1]
          var busyPair = useState(false)
          var busy = busyPair[0]
          var setBusy = busyPair[1]
          var localAttachments = useLocalAttachmentStatus(target)

          useEffect(function () {
            if (target === '') {
              setView(null)
              return undefined
            }
            var cancelled = false
            model.sessionStatus(target).then(function (value) {
              if (!cancelled) setView(value || null)
            }, function () {
              if (!cancelled) setView(null)
            })
            return function () { cancelled = true }
          }, [target])

          if (target === '') return null

          var session = findSession(state.status, target)
          var task = taskOf(state.status, target)
          var blocked = blockedEntryOf(session)
          var decision = decisionEntryOf(session)
          var execution = executionOfSession(session)
          var executionError = execution.error || {}
          var kind = blocked && blocked.kind
            ? blocked.kind
            : task && task.kind
              ? task.kind
              : executionError.kind || 'unknown'
          var error = blocked && blocked.message
            ? blocked.message
            : task && task.error
              ? task.error
              : executionError.message || ''
          var live = (session && session.live === true) || (view && view.live === true)
          var localLast = view && view.localLastSeq !== null && view.localLastSeq !== undefined
            ? view.localLastSeq
            : null
          var remoteLast = view && view.remoteLastSeq !== null && view.remoteLastSeq !== undefined
            ? view.remoteLastSeq
            : null
          var localMissing = localAttachments && localAttachments.data && typeof localAttachments.data.localMissing === 'number'
            ? localAttachments.data.localMissing
            : null
          var createdAt = blocked && blocked.createdAt
            ? blocked.createdAt
            : task && task.createdAt
              ? task.createdAt
              : undefined
          var formatVersion = blocked && blocked.formatVersion
            ? blocked.formatVersion
            : task && task.formatVersion
              ? task.formatVersion
              : undefined
          var isDiverged = (session && relationOfSession(session) === 'plan.history-diverged'
            && session.resolution === null) || kind === 'diverged' || (task && task.state === 'blocked')
          var isLocalOnly = decision !== null && decision !== undefined
          var title = isDiverged ? '会话历史分叉' : isLocalOnly ? '会话仅本地同步' : '会话同步详情'
          var sessionTitle = ''
          try {
            sessionTitle = props.titleOf ? String(props.titleOf(target) || '') : ''
          } catch (error) {
            sessionTitle = ''
          }
          if (sessionTitle === '') sessionTitle = shortDisplaySessionId(target)
          var explanation = isDiverged
            ? '本机和远端都改过同一段历史，系统不能自动合并。接受远端会备份本机并生成替换脚本；仅本地继续会保留本机版本，但远端事件不会并入。'
            : isLocalOnly
              ? '这个会话只保留在本机，远端已有事件不会并入，本机新增事件也不会再上传。'
              : error || (localMissing !== null && localMissing > 0
                ? '本机缺少 ' + localMissing + ' 个附件；发送会被阻止。回到持有原件的设备推送，或从服务器补齐。'
                : '当前没有需要处理的同步错误。')
          var diagnostic = [
            '插件：dsh-session-cloudsync',
            '会话：' + target,
            '分类：' + kind,
            localLast === null ? '本地 seq：未知' : '本地 seq：' + localLast,
            remoteLast === null ? '远端 seq：未知' : '远端 seq：' + remoteLast,
            error === '' ? '无原始错误' : '原始错误：' + error,
          ].join('\n')

          function close() {
            if (!busy) model.closeDetail()
          }

          function acceptRemote() {
            if (busy) return
            setBusy(true)
            model.prepareReplace(target).then(function (result) {
              setBusy(false)
              if (!result || result.ok !== true) {
                model.toast((result && result.error && result.error.message) || '生成覆盖脚本失败', true)
                return
              }
              model.closeDetail()
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }

          function onlyLocal() {
            if (busy || createdAt === undefined || formatVersion === undefined) return
            setBusy(true)
            model.resolveBlocked(target, 'ignore', createdAt, formatVersion).then(function (result) {
              setBusy(false)
              if (!result || result.ok !== true) {
                model.toast((result && result.error && result.error.message) || '处理失败', true)
                return
              }
              model.toast('已改为仅本地继续')
              model.closeDetail()
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }

          function restoreSync() {
            if (busy || decision === null || decision === undefined
              || decision.createdAt === undefined || decision.formatVersion === undefined) return
            setBusy(true)
            model.resolveBlocked(target, 'restore', decision.createdAt, decision.formatVersion).then(function (result) {
              setBusy(false)
              if (!result || result.ok !== true) {
                model.toast((result && result.error && result.error.message) || '恢复失败', true)
                return
              }
              model.toast('已恢复同步拦截')
              model.closeDetail()
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }

          function retry() {
            if (busy) return
            setBusy(true)
            model.syncNow().then(function (result) {
              setBusy(false)
              if (result && result.ok === false) model.toast(result.message || '同步失败', true)
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }

          function checkAttachments() {
            if (busy) return
            setBusy(true)
            model.repairAttachments(target).then(function (result) {
              setBusy(false)
              if (!result || typeof result.scanned !== 'number') {
                model.toast('附件检查没有返回结果', true)
                return
              }
              var failed = Array.isArray(result.failed) ? result.failed.length : 0
              model.toast('附件扫描 ' + result.scanned + ' 个，缺失 ' + result.missing + ' 个，补齐 ' + result.downloaded + ' 个'
                + (failed > 0 ? '；' + failed + ' 个失败' : ''), failed > 0)
            }, function (errorValue) {
              setBusy(false)
              model.toast(errorText(errorValue), true)
            })
          }

          function copyDiagnostic() {
            writeClipboard(diagnostic).then(function () {
              model.toast('诊断已复制')
            }, function () {
              model.toast('复制失败，请手动选择', true)
            })
          }

          return h('div', {
            className: 'dssync dssync-overlay',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': title,
            onClick: function (event) { if (event.target === event.currentTarget) close() },
          },
            h('div', { className: 'dssync-wizard', style: { width: 'min(560px, 100%)' } },
              h('div', { className: 'dssync-wizard-head' },
                h('div', { className: 'dssync-wizard-icon' }, isDiverged || error !== '' ? '!' : 'i'),
                h('div', null,
                  h('h2', null, title),
                  h('p', null, sessionTitle + ' · ' + shortDisplaySessionId(target)))),
              h('div', {
                className: 'dssync-note' + (isDiverged || isLocalOnly || error !== '' || (localMissing !== null && localMissing > 0) ? ' warn' : ''),
                style: { whiteSpace: 'normal', lineHeight: 1.6 },
              }, explanation),
              h('div', { className: 'dssync-note', style: { whiteSpace: 'normal' } },
                '本地 seq：' + (localLast === null ? '未知' : localLast)
                + ' · 远端 seq：' + (remoteLast === null ? '未知' : remoteLast)
                + (localMissing === null ? '' : ' · 本机附件缺失：' + localMissing)
                + (live ? ' · 会话正在运行' : '')),
              h('div', { className: 'dssync-wizard-foot', style: { flexWrap: 'wrap' } },
                isDiverged ? h('button', {
                  className: 'dssync-pill primary', type: 'button', disabled: busy,
                  title: '备份本地后生成替换脚本；脚本执行时会自行检查 DSH 是否仍在运行',
                  onClick: acceptRemote,
                }, '接受远端') : null,
                isDiverged && !isLocalOnly ? h('button', {
                  className: 'dssync-pill', type: 'button',
                  disabled: busy || createdAt === undefined || formatVersion === undefined,
                  title: '保留本机版本并停止该会话同步；远端事件不会并入',
                  onClick: onlyLocal,
                }, '仅本地继续') : null,
                isLocalOnly ? h('button', {
                  className: 'dssync-pill', type: 'button', disabled: busy,
                  onClick: restoreSync,
                }, '恢复同步') : null,
                h('button', {
                  className: 'dssync-pill', type: 'button', disabled: busy,
                  onClick: checkAttachments,
                }, '检查附件'),
                h('button', {
                  className: 'dssync-pill', type: 'button', disabled: busy || live,
                  onClick: retry,
                }, '重试同步'),
                h('button', {
                  className: 'dssync-pill', type: 'button', disabled: busy,
                  onClick: copyDiagnostic,
                }, '复制诊断'),
                h('span', { className: 'spacer' }),
                h('button', { className: 'dssync-pill', type: 'button', onClick: close }, '关闭')),
              h('details', { style: { marginTop: '12px' } },
                h('summary', { style: { cursor: 'pointer', opacity: 0.7 } }, '技术细节'),
                h('pre', {
                  style: {
                    margin: '8px 0 0', padding: '10px', borderRadius: '8px', background: 'rgba(127,127,127,.08)',
                    whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11px', lineHeight: 1.5,
                  },
                }, diagnostic))),
            h(Toast, { model: model }))
        }

        function ReplaceDialog(props) {
            var model = props.model
            var state = useModel(model)
            var plan = state.replacePlan
            var copiedState = useState(false)
            var copied = copiedState[0]
            var setCopied = copiedState[1]
            if (plan === null || plan === undefined) return null

            function close() {
              model.dismissReplace()
            }

            function copyCommand() {
              writeClipboard(plan.command).then(function () {
                setCopied(true)
                setTimeout(function () { setCopied(false) }, 1800)
              }).catch(function () {
                model.toast('复制失败，请手动选择命令', true)
              })
            }

            return h('div', { className: 'dssync dssync-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '接受远端丢弃本地' },
              h('div', { className: 'dssync-wizard' },
                h('div', { className: 'dssync-wizard-head' },
                  h('div', { className: 'dssync-wizard-icon' }, shieldIcon()),
                  h('div', null,
                    h('h2', null, '接受远端，丢弃本地'),
                    h('p', null, '本地分支不会参与合并；只保留一份停机备份。')),
                  h('button', { className: 'dssync-close', type: 'button', 'aria-label': '关闭', onClick: close }, '×')),
                h('div', { className: 'dssync-wizard-body' },
                  h('div', { className: 'dssync-replace-warning' },
                    '这是破坏性操作：脚本会删除本地会话 artifact。',
                    h('br'),
                    '只有确认远端是最终版本时才继续。脚本会先备份并逐文件校验，备份失败会立即停止。',
                    h('br'),
                    '执行前确认远端仍有该会话，并确认它所属工作区在同步白名单内；否则启动后不会被拉回。'),
                  h('ol', { className: 'dssync-replace-steps' }, plan.steps.map(function (step, index) {
                    return h('li', { key: 'replace-step-' + index }, step)
                  })),
                  h('div', { className: 'dssync-replace-code' }, plan.command),
                  h('div', { className: 'dssync-replace-meta' }, '备份目录：' + plan.backupRoot),
                  h('div', { className: 'dssync-replace-meta' },
                    '脚本只生成命令；不会自动关闭或重启 DSH。执行前请先完全退出 DSH。')),
                h('div', { className: 'dssync-wizard-foot' },
                  h('button', { className: 'dssync-pill', type: 'button', onClick: copyCommand }, copied ? '已复制' : '复制命令'),
                  h('span', { className: 'spacer' }),
                  h('button', { className: 'dssync-pill primary', type: 'button', onClick: close }, '知道了')),
              ),
              h(Toast, { model: model }))
          }

        return {
          SessionDetailCard: SessionDetailCard,
          ReplaceDialog: ReplaceDialog,
        }
      },
    }
  },
})
