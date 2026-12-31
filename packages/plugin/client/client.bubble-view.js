// dsh-session-cloudsync 浏览器分块：顶部同步气泡的纯视图模型。
// 任务行来自 status.run.tasks；会话条件补充读取 status.sessions 的
// relation/execution/resolution/lifecycle/cwdPending 新字段。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.bubble-view.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _helpers = imports.helpers
        var conditionOf = _helpers.conditionOf
        var conditionTitleOf = _helpers.conditionTitleOf
        var STAGE_LABELS = {
          reading: '读取中',
          planning: '计算中',
          sealing: '加密中',
          verifying: '校验中',
          uploading: '上传中',
          committing: '提交中',
          downloading: '下载中',
          applying: '写入中',
          flushing: '落盘中',
          projecting: '预热标题',
          attaching: '挂载中',
          'waiting-write': '写入被占用',
          'waiting-live': '会话已打开',
          'waiting-cwd': '等待 cwd 处理',
          'waiting-retry': '等待重试',
          partial: '尾部待继续',
          done: '已完成',
          failed: '失败',
        }
        var RUNNING_STAGES = {
          reading: true,
          sealing: true,
          verifying: true,
          uploading: true,
          committing: true,
          downloading: true,
          applying: true,
          flushing: true,
          projecting: true,
          attaching: true,
        }
        function clamp(value) {
          if (typeof value !== 'number' || !Number.isFinite(value)) return 0
          return Math.max(0, Math.min(1, value))
        }

        function progressOf(task) {
          if (typeof task.totalEvents === 'number' && task.totalEvents > 0) {
            return clamp((task.doneEvents || 0) / task.totalEvents)
          }
          return clamp(task.progress)
        }

        function shortSessionId(sessionId) {
          var value = String(sessionId || '')
          if (value.indexOf('session-') === 0) value = value.slice('session-'.length)
          return value.length > 8 ? value.slice(0, 8) : value
        }

        function sessionTitleOf(titleOf, sessionId) {
          var title = ''
          try {
            title = typeof titleOf === 'function' ? String(titleOf(sessionId) || '') : ''
          } catch (error) {
            title = ''
          }
          if (title.trim() !== '') return title
          return '未命名会话 · ' + shortSessionId(sessionId)
        }

        function waitingStageOf(task) {
          var raw = task.stage
          if (typeof raw === 'string' && raw.indexOf('waiting-') === 0) return raw
          if (task.outcome === 'exec.write-owned' || task.kind === 'write-owned') return 'waiting-write'
          if (task.relation === 'plan.workspace-unmapped') return 'waiting-cwd'
          return 'waiting-retry'
        }

        function visualStageOf(task, direction) {
          var raw = typeof task.stage === 'string' ? task.stage : ''
          if (task.outcome === 'exec.partial') {
            return { stage: 'partial', stageText: STAGE_LABELS.partial, waiting: true, running: false, transfer: false }
          }
          if (task.state === 'done') return { stage: 'done', stageText: STAGE_LABELS.done, waiting: false, running: false, transfer: false }
          if (task.state === 'failed' || task.state === 'blocked') {
            var diverged = task.kind === 'diverged' || task.relation === 'plan.history-diverged'
            return { stage: 'failed', stageText: diverged ? '历史分叉' : STAGE_LABELS.failed, waiting: false, running: false, transfer: false }
          }
          if (task.state === 'deferred') {
            var waiting = waitingStageOf(task)
            return { stage: waiting, stageText: STAGE_LABELS[waiting] || '等待', waiting: true, running: false, transfer: false }
          }
          if (task.state === 'queued') return { stage: 'queued', stageText: '等待中', waiting: false, running: false, transfer: false }
          if (task.state === 'checking') return { stage: 'verifying', stageText: '校验中', waiting: false, running: true, transfer: false }
          if (raw.indexOf('waiting-') === 0) {
            return { stage: raw, stageText: STAGE_LABELS[raw] || '等待', waiting: true, running: false, transfer: false }
          }
          var stage = RUNNING_STAGES[raw]
            ? (raw === 'planning' ? 'reading' : raw)
            : (direction === 'push' ? 'uploading' : 'downloading')
          return {
            stage: stage,
            stageText: STAGE_LABELS[raw] || (direction === 'push' ? '上传中' : '下载中'),
            waiting: false,
            running: true,
            transfer: stage === 'uploading' || stage === 'downloading',
          }
        }

        function agoText(nowMs, lastSuccess) {
          if (lastSuccess === null || lastSuccess === undefined) return ''
          var delta = Math.max(0, nowMs - lastSuccess)
          if (delta < 60000) return '刚刚'
          if (delta < 3600000) return Math.floor(delta / 60000) + ' 分钟前'
          if (delta < 86400000) return Math.floor(delta / 3600000) + ' 小时前'
          return Math.floor(delta / 86400000) + ' 天前'
        }

        function leaseTextOf(lease) {
          if (!lease) return ''
          if (lease.state === 'foreign') return '另一台设备持有全局同步锁；本机当前只拉取'
          if (lease.state !== 'lost') return ''
          if (lease.errorKind === 'network') return '无法连接服务端；本机暂停上传并重试'
          if (lease.errorKind === 'auth') return '设备 token 无效或已吊销；本机暂停上传'
          if (lease.errorKind === 'forbidden') return '当前 token 无权同步；本机暂停上传'
          if (lease.errorKind === 'server') return '服务端错误；本机暂停上传并重试'
          if (lease.errorKind === 'config') return '服务端地址或 token 未配置全'
          return '全局同步租约丢失；本机暂停上传并重试'
        }

        function lifecycleOf(session, task) {
          var lifecycle = session && session.lifecycle ? session.lifecycle : {}
          return {
            createdAt: typeof lifecycle.createdAt === 'number'
              ? lifecycle.createdAt
              : (task && typeof task.createdAt === 'number' ? task.createdAt : undefined),
            formatVersion: typeof lifecycle.formatVersion === 'number'
              ? lifecycle.formatVersion
              : (task && typeof task.formatVersion === 'number' ? task.formatVersion : undefined),
          }
        }

        /**
         * 从新状态模型的 relation/execution/resolution 与任务错误里提取可处理项。
         * 返回 null 表示正常进行或已完成、无需错误处理卡片。
         */
        function issueFromState(session, task, titleOf) {
          var condition = conditionOf(session, task, null)
          if (condition === null) return null
          var div = session && session.sessionId ? String(session.sessionId) : (task && task.sessionId ? String(task.sessionId) : '')
          if (div === '') return null
          var life = lifecycleOf(session, task)
          var title = sessionTitleOf(titleOf, div)
          var execution = session && session.execution ? session.execution : {}
          var kind = condition.kind
          var taskState = task && task.state ? task.state : ''
          var stage = kind === 'write-owned' ? 'waiting-write'
            : kind === 'cwd' || kind === 'unmapped' ? 'waiting-cwd'
              : kind === 'local-only' ? 'waiting-local'
                : kind === 'partial' ? 'partial'
                  : kind === 'lease-held' ? 'waiting-retry'
                    : 'failed'
          var severity = kind === 'diverged' || execution.outcome === 'exec.failed'
            || taskState === 'failed'
            ? 'failed'
            : 'attention'
          return {
            sessionId: div,
            title: title,
            kind: kind,
            conditionTitle: conditionTitleOf(kind),
            message: condition.message || '',
            stage: stage,
            severity: severity,
            nonBlocking: kind === 'cwd' || kind === 'local-only',
            createdAt: life.createdAt,
            formatVersion: life.formatVersion,
          }
        }

        /**
         * 把当前 status 转成气泡的纯视图模型。
         * @param options - status、setup、titleOf、now。
         * @returns 气泡视图模型。
         */
        function deriveBubbleView(options) {
          var opts = options || {}
          var status = opts.status || null
          var setup = opts.setup || null
          var showNonBlocking = opts.showNonBlocking === true
          var titleOf = opts.titleOf
          var nowDate = opts.now instanceof Date ? opts.now : (typeof opts.now === 'number' ? new Date(opts.now) : new Date())
          var tasks = status && status.run && Array.isArray(status.run.tasks) ? status.run.tasks : []
          var taskRows = tasks.map(function (task) {
            var sessionId = String(task.sessionId || '')
            var direction = task.direction === 'pull' ? 'pull' : 'push'
            var visual = visualStageOf(task, direction)
            var fraction = progressOf(task)
            var progress = visual.transfer ? fraction : (visual.stage === 'done' ? 1 : 0)
            var totalEvents = typeof task.totalEvents === 'number' ? task.totalEvents : 0
            var doneEvents = typeof task.doneEvents === 'number' ? task.doneEvents : 0
            var title = sessionTitleOf(titleOf, sessionId)
            var arrow = visual.stage === 'done' ? '✓'
              : visual.stage === 'failed' ? '!'
                : visual.waiting ? '◌'
                  : direction === 'pull' ? '↓' : '↑'
            return {
              sessionId: sessionId,
              title: title,
              direction: direction,
              stage: visual.stage,
              state: task.state,
              stageText: visual.stageText,
              detail: totalEvents > 0 ? doneEvents + '/' + totalEvents : '',
              progress: progress,
              percent: visual.transfer ? Math.round(progress * 100) : null,
              countText: visual.transfer ? Math.round(progress * 100) + '%' : '',
              arrow: arrow,
              error: typeof task.error === 'string' ? task.error : '',
              running: visual.running,
              waiting: visual.waiting,
              transfer: visual.transfer,
              kind: task.kind || null,
              outcome: task.outcome || null,
              relation: task.relation || null,
            }
          })
          var sessions = status && Array.isArray(status.sessions) ? status.sessions : []
          var taskBySession = new Map()
          tasks.forEach(function (task) {
            taskBySession.set(String(task.sessionId || ''), task)
          })
          var sessionById = new Map()
          sessions.forEach(function (session) {
            var sessionId = String(session && session.sessionId ? session.sessionId : '')
            if (sessionId !== '' && !sessionById.has(sessionId)) sessionById.set(sessionId, session)
          })
          var issues = []
          var allIssues = []
          var issueBySession = new Map()
          taskRows.forEach(function (row) {
            var task = taskBySession.get(row.sessionId) || null
            var issue = issueFromState(sessionById.get(row.sessionId) || null, task, titleOf)
            row.issue = issue
            row.hasIssue = row.issue !== null
            if (issue !== null && !issueBySession.has(row.sessionId)) {
              allIssues.push(issue)
              issueBySession.set(row.sessionId, issue)
            }
          })
          var blockingPersistentRows = []
          var nonBlockingPersistentRows = []
          sessions.forEach(function (session) {
            var sessionId = String(session && session.sessionId ? session.sessionId : '')
            if (sessionId === '' || taskBySession.has(sessionId) || issueBySession.has(sessionId)) return
            var issue = issueFromState(session, null, titleOf)
            if (issue === null) return
            allIssues.push(issue)
            issueBySession.set(sessionId, issue)
            var persistentRow = {
              sessionId: sessionId,
              title: issue.title,
              direction: 'pull',
              stage: issue.stage,
              state: issue.severity === 'failed' ? 'failed' : 'deferred',
              stageText: issue.kind === 'cwd' ? '等待 cwd 处理' : issue.conditionTitle,
              detail: '',
              progress: 0,
              percent: null,
              countText: '',
              arrow: issue.severity === 'failed' ? '!' : '◌',
              error: issue.message,
              running: false,
              waiting: true,
              transfer: false,
              kind: issue.kind,
              outcome: null,
              relation: null,
              issue: issue,
              hasIssue: true,
              persistent: true,
              nonBlocking: issue.nonBlocking === true,
            }
            if (issue.nonBlocking) nonBlockingPersistentRows.push(persistentRow)
            else blockingPersistentRows.push(persistentRow)
          })
          var blockingIssues = allIssues.filter(function (issue) { return issue.nonBlocking !== true })
          var nonBlockingIssues = allIssues.filter(function (issue) { return issue.nonBlocking === true })
          issues = blockingIssues.concat(showNonBlocking ? nonBlockingIssues : [])
          var nonBlockingCount = nonBlockingIssues.length
          var rows = taskRows.concat(
            blockingPersistentRows,
            showNonBlocking ? nonBlockingPersistentRows : [],
          )
          var total = taskRows.length
          var done = taskRows.filter(function (row) { return row.stage === 'done' }).length
          var runningRows = taskRows.filter(function (row) { return row.running })
          var runningCount = runningRows.length
          var queuedCount = taskRows.filter(function (row) { return row.stage === 'queued' }).length
          var waitingCount = taskRows.filter(function (row) { return row.waiting }).length
          var failedCount = taskRows.filter(function (row) { return row.state === 'failed' }).length
          var blockedCount = taskRows.filter(function (row) { return row.state === 'blocked' }).length
          var deferredCount = taskRows.filter(function (row) { return row.state === 'deferred' }).length
          var failedIssues = issues.filter(function (issue) { return issue.severity === 'failed' }).length
          var attentionIssues = issues.length - failedIssues
          var lease = status && status.deviceLease
          var leaseBlocked = !!(lease && (lease.state === 'foreign' || lease.state === 'lost'))
          var leaseText = leaseBlocked ? leaseTextOf(lease) : ''
          var scan = status && status.run && status.run.scan ? status.run.scan : null
          var scanning = !!(status && status.running && status.run && status.run.phase === 'scanning')
          var activeRow = runningRows.find(function (row) { return !row.waiting }) || null
          var phase = status && status.run ? status.run.phase : undefined
          var isRunning = !!(status && status.running)
          var rowErrorCovered = rows.some(function (row) { return row.error !== '' })
            || issues.some(function (issue) { return issue.severity === 'failed' })
          var roundError = status && status.lastError && !rowErrorCovered
            ? {
              kind: status.lastError.kind || 'unknown',
              title: conditionTitleOf(status.lastError.kind || 'unknown'),
              message: typeof status.lastError.message === 'string' ? status.lastError.message : '',
              retryCount: typeof status.retryCount === 'number' ? status.retryCount : 0,
            }
            : null
          var roundFailed = failedCount > 0 || failedIssues > 0 || roundError !== null
          var title = roundFailed ? '同步失败'
            : blockedCount > 0 ? '需要处理'
              : leaseBlocked ? '只读同步'
                : isRunning
                  ? (scanning ? '正在校验'
                    : activeRow && runningRows.every(function (row) { return row.stage === 'uploading' }) ? '正在上传'
                      : activeRow && runningRows.every(function (row) { return row.stage === 'downloading' }) ? '正在下载'
                        : '正在同步')
                  : issues.length > 0 ? '需要处理'
                    : waitingCount > 0 || queuedCount > 0 ? '等待处理'
                      : deferredCount > 0 ? '部分待处理' : '同步完成'
          var waitingTotal = waitingCount + queuedCount
          var subtitle = failedCount > 0 || failedIssues > 0 ? '有任务未完成，已暂停'
            : roundError !== null ? '本轮同步失败，等待重试'
            : blockedCount > 0 ? blockedCount + ' 个会话历史分叉，已阻止继续写入'
              : leaseBlocked ? leaseText
                : isRunning
                  ? (scanning
                    ? '校验 ' + (scan && typeof scan.checked === 'number' ? scan.checked : 0) + '/'
                      + (scan && typeof scan.total === 'number' ? scan.total : total)
                      + (scan && scan.currentSessionId ? ' · ' + sessionTitleOf(titleOf, scan.currentSessionId) : '')
                    : '已完成 ' + done + '/' + total
                      + (activeRow ? ' · 正在处理「' + activeRow.title + '」' : ''))
                  : issues.length > 0
                    ? (total > 0 ? '已完成 ' + done + '/' + total + ' · ' : '') + issues.length + ' 个会话待处理'
                    : waitingTotal > 0 ? '已完成 ' + done + '/' + total + ' · ' + waitingTotal + ' 个等待'
                      : deferredCount > 0 ? deferredCount + ' 个任务等待处理'
                        : total === 0
                          ? (status && status.lastSuccess ? '上次成功 ' + agoText(nowDate.getTime(), status.lastSuccess) : '没有待同步任务')
                          : done + '/' + total + ' 已完成'
          var footerText = runningCount > 0
            ? runningCount + ' 个进行中' + (waitingTotal > 0 ? ' · ' + waitingTotal + ' 个等待' : '')
              + (issues.length > 0 ? ' · ' + issues.length + ' 个待处理' : '')
            : failedCount > 0 || failedIssues > 0
              ? (failedCount > 0 ? failedCount : failedIssues) + ' 个失败'
                + (waitingTotal > 0 ? ' · ' + waitingTotal + ' 个等待' : '')
                + (issues.length > failedIssues ? ' · ' + attentionIssues + ' 个待处理' : '')
              : roundError !== null ? '本轮同步失败'
              : issues.length > 0 ? issues.length + ' 个待处理'
                : waitingTotal > 0 ? waitingTotal + ' 个等待'
                  : total === 0 ? '没有待同步任务' : '全部完成'
          var overallShow = total > 1 && (runningCount > 0 || waitingTotal > 0)
          var overallPercent = total === 0 ? 0 : Math.round(done / total * 100)
          return {
            configured: setup !== null && setup !== undefined && setup.configured === true,
            title: title,
            subtitle: subtitle,
            footerText: footerText,
            rows: rows,
            nonBlockingCount: nonBlockingCount,
            issues: issues,
            issueCount: issues.length,
            lastError: roundError,
            counts: {
              total: total,
              done: done,
              running: runningCount,
              queued: queuedCount,
              waiting: waitingCount,
              failed: failedCount,
              blocked: blockedCount,
              deferred: deferredCount,
            },
            progress: {
              total: total,
              done: done,
              running: runningCount,
              queued: queuedCount,
              waiting: waitingCount,
              failed: failedCount,
              blocked: blockedCount,
              percent: overallPercent,
              show: overallShow,
            },
            total: total,
            done: done,
            running: isRunning,
            runningCount: runningCount,
            queued: queuedCount,
            waiting: waitingCount,
            failed: roundFailed,
            blocked: blockedCount,
            deferred: deferredCount,
            scanning: scanning,
            scan: scan,
            phase: phase || null,
            overallShow: overallShow,
            overallPercent: overallPercent,
            empty: rows.length === 0,
            leaseBlocked: leaseBlocked,
            leaseText: leaseText,
            activeSessionId: activeRow ? activeRow.sessionId : (scan && scan.currentSessionId ? String(scan.currentSessionId) : null),
          }
        }

        return {
          deriveBubbleView: deriveBubbleView,
        }
      },
    }
  },
})
