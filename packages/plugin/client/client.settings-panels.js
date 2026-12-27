// dsh-session-cloudsync 浏览器分块：性能、插件版本与工具链设置面板。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.settings-panels.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h
        var useEffect = _runtime.useEffect
        var useState = _runtime.useState
        var _helpers = imports.helpers
        var cleanToolchainOverrides = _helpers.cleanToolchainOverrides
        var DEFAULT_TOOLCHAIN_COMMANDS = _helpers.DEFAULT_TOOLCHAIN_COMMANDS
        var effectiveToolchainCommands = _helpers.effectiveToolchainCommands
        var errorText = _helpers.errorText
        var fetchJson = _helpers.fetchJson
        var TOOLCHAIN_NAME_RE = _helpers.TOOLCHAIN_NAME_RE
        var writeClipboard = _helpers.writeClipboard
        var _model = imports.model
        var useModel = _model.useModel
        var _ui = imports.ui
        var SectionHead = _ui.SectionHead

        function PerfPanel(props) {
          var model = props.model
          var appState = useModel(model)
          var statePair = useState({ loading: true, error: null, host: null })
          var view = statePair[0]
          var setView = statePair[1]
          var copiedPair = useState(false)
          var copied = copiedPair[0]
          var setCopied = copiedPair[1]

          function load() {
            fetchJson('/perf').then(function (host) {
              setView({ loading: false, error: null, host: host })
            }).catch(function (error) {
              setView({ loading: false, error: errorText(error), host: null })
            })
          }

          useEffect(function () { load() }, [
            appState.status && appState.status.run && appState.status.run.id,
            appState.status && appState.status.run && appState.status.run.state,
          ])

          var client = model.perfSnapshot()
          var latest = view.host && view.host.latest
          var ops = latest && latest.operations ? latest.operations : {}
          var blocks = latest && latest.eventLoopByStage ? latest.eventLoopByStage : {}
          var phases = latest && latest.phases ? latest.phases : {}
          var summary = latest
            ? [
                '墙钟 ' + latest.wallMs + 'ms',
                '读取 ' + Math.round(ops.read || 0) + 'ms',
                '封帧 ' + Math.round(ops.seal || 0) + 'ms',
                '上传 ' + Math.round(ops.upload || 0) + 'ms',
                '校验 ' + Math.round(ops.verify || 0) + 'ms',
                '提交 ' + Math.round(ops.append || 0) + 'ms',
                '事件循环 max ' + latest.eventLoop.maxMs + 'ms / p99 ' + latest.eventLoop.p99Ms + 'ms',
                'RSS ' + latest.rss.peakMb + 'MB',
              ].join(' · ')
            : '还没有完成的 run'
          var blockSummary = latest
            ? '阻塞归因：读取 ' + (blocks.read || 0) + 'ms · 封帧 ' + (blocks.seal || 0)
              + 'ms · 校验 ' + (blocks.verify || 0) + 'ms · 上传 ' + (blocks.upload || 0) + 'ms · 提交 ' + (blocks.append || 0) + 'ms'
            : ''
          var phaseSummary = latest
            ? '外层阶段：推送 ' + Math.round(phases.push || 0) + 'ms · 拉取 ' + Math.round(phases.pull || 0)
              + 'ms · 列表 ' + Math.round(phases.list || 0) + 'ms · seed ' + Math.round(phases.seed || 0) + 'ms'
            : ''
          var latestRequestCount = latest && Array.isArray(latest.requests)
            ? latest.requests.reduce(function (sum, item) { return sum + (Number(item.count) || 0) }, 0)
            : 0
          var ambientRequestCount = view.host && Array.isArray(view.host.requests)
            ? view.host.requests.reduce(function (sum, item) { return sum + (Number(item.count) || 0) }, 0)
            : 0
          var requestSummary = latest
            ? '请求 ' + latestRequestCount + ' 次 · 进程累计 ' + ambientRequestCount + ' 次（按端点明细见下方 JSON）'
            : ''

          function copy() {
            var text = JSON.stringify({ host: view.host, client: client }, null, 2)
            writeClipboard(text).then(function () {
              setCopied(true)
              setTimeout(function () { setCopied(false) }, 1800)
            }).catch(function () {
              model.toast('复制失败；请手动选择 JSON', true)
            })
          }

          return h('section', { className: 'dssync-sec dssync-perf' },
            h('div', { className: 'dssync-sechead' },
              h('h3', null, '性能诊断'),
              h('span', null, '仅保存在本机，不上传')),
            h('div', { className: 'dssync-row' },
              h('div', { className: 'dssync-rowtext' },
                h('b', null, latest ? '最近一次同步' : '等待同步'),
                h('span', null, summary),
                latest ? h('span', null, blockSummary) : null,
                latest && phaseSummary !== '' ? h('span', null, phaseSummary) : null,
                latest && requestSummary !== '' ? h('span', null, requestSummary) : null),
              h('button', { className: 'dssync-mini', type: 'button', onClick: load }, '刷新')),
            h('div', { className: 'dssync-row' },
              h('div', { className: 'dssync-rowtext' },
                h('b', null, '浏览器侧'),
                h('span', null, 'SSE 连接 ' + client.sse.connects + ' 次 · 重连 ' + client.sse.reconnects
                  + ' 次 · 帧 ' + client.sse.frames + ' · 本轮最大间隔 ' + client.run.maxGapMs + 'ms'
                  + ' · 长任务 ' + client.longTasks.count + ' 次 / max ' + client.longTasks.maxMs + 'ms')),
              h('button', { className: 'dssync-mini', type: 'button', onClick: copy }, copied ? '已复制' : '复制 JSON')),
            view.error ? h('div', { className: 'dssync-note bad' }, view.error) : null,
            h('pre', { className: 'dssync-perf-pre' }, JSON.stringify({ host: view.host, client: client }, null, 2)))
        }

        /* ---------- 跨设备插件版本 ---------- */

        /** 比较点分版本；预发布版本低于正式版。 */
        function comparePluginVersions(left, right) {
          if (left === right) return 0
          var la = String(left).split('-')
          var lb = String(right).split('-')
          var na = la[0].split('.').map(Number)
          var nb = lb[0].split('.').map(Number)
          for (var i = 0; i < Math.max(na.length, nb.length); i += 1) {
            var da = na[i] || 0
            var db = nb[i] || 0
            if (da !== db) return da > db ? 1 : -1
          }
          if (la.length === 1 && lb.length > 1) return 1
          if (la.length > 1 && lb.length === 1) return -1
          return String(la.slice(1)).localeCompare(String(lb.slice(1)))
        }

        /** 判断远端 bundle 的来源是否可跨设备安装。 */
        function pluginSourceKind(plugin) {
          var source = typeof plugin.source === 'string' ? plugin.source.trim() : ''
          if (source === '') return 'unknown'
          if (/^(file|link):/iu.test(source) || /^[A-Za-z]:[\\/]/u.test(source) || source.charAt(0) === '/' || source.slice(0, 2) === './') return 'local'
          if (/^(git\+|github:|gitlab:|bitbucket:|https?:|ssh:)/iu.test(source)) return 'git'
          return 'registry'
        }

        /** 比较本机与一台远端设备的同一插件。 */
        function pluginTargetState(localPlugin, remotePlugin) {
          if (remotePlugin === undefined || typeof remotePlugin.version !== 'string' || remotePlugin.version === '') {
            return { kind: 'missing' }
          }
          var source = pluginSourceKind(remotePlugin)
          if (source === 'local') return { kind: 'blocked', reason: '来源是本机路径，不能跨设备安装' }
          if (source === 'git') return { kind: 'blocked', reason: 'git 来源暂不支持自动匹配' }
          if (source === 'unknown') return { kind: 'blocked', reason: '没有可安装的来源 spec' }
          if (localPlugin === undefined) return { kind: 'install', version: remotePlugin.version }
          var order = comparePluginVersions(remotePlugin.version, localPlugin.version)
          if (order === 0) return { kind: 'same', version: remotePlugin.version }
          if (order < 0) return { kind: 'older', version: remotePlugin.version }
          return { kind: 'update', version: remotePlugin.version }
        }

        /** 与官方插件列表一致：36 视图框、圆角描边外框、图片 contain。 */
        function PluginFallbackArtwork() {
          return h('svg', { viewBox: '0 0 36 36', 'aria-hidden': 'true', focusable: 'false' },
            h('path', {
              d: 'M18 5.8 29.2 12.1v13.6L18 31.9 6.8 25.7V12.1L18 5.8Z',
              fill: '#658EFF',
            }),
            h('path', {
              d: 'M18 5.8 29.2 12.1 18 18.4 6.8 12.1 18 5.8Z',
              fill: '#54ECE7',
            }),
            h('path', {
              d: 'M18 18.4v13.5',
              stroke: '#FFFFFF',
              strokeOpacity: '0.35',
              strokeWidth: '1.5',
            }))
        }

        /**
         * 插件图标：使用本机 meta.icon 或 registry data URL；解码失败回退官方风格的默认图形。
         * 不裁剪图片，保持官方列表的 contain + 圆角描边框。
         */
        function PluginIcon(props) {
          var source = props.src
          var failedPair = useState(false)
          var failed = failedPair[0]
          var setFailed = failedPair[1]
          useEffect(function () { setFailed(false) }, [source])
          if (typeof source !== 'string' || source === '' || failed) return h(PluginFallbackArtwork, null)
          return h('img', {
            src: source, alt: '', draggable: false,
            onError: function () { setFailed(true) },
          })
        }

        function PluginVersionsPanel() {
          var statePair = useState({ loading: true, snapshot: null, error: null })
          var state = statePair[0]
          var setState = statePair[1]
          var pendingPair = useState({})
          var pending = pendingPair[0]
          var setPending = pendingPair[1]
          var busyPair = useState(false)
          var busy = busyPair[0]
          var setBusy = busyPair[1]
          var messagePair = useState(null)
          var message = messagePair[0]
          var setMessage = messagePair[1]
          var undoPair = useState(null)
          var undo = undoPair[0]
          var setUndo = undoPair[1]

          function refresh() {
            setState({ loading: true, snapshot: state.snapshot, error: null })
            fetchJson('/plugin-versions').then(function (snapshot) {
              setState({ loading: false, snapshot: snapshot, error: null })
            }, function (error) {
              setState({ loading: false, snapshot: null, error: error.message })
            })
          }

          useEffect(function () { refresh() }, [])

          var snapshot = state.snapshot
          var peers = snapshot === null ? [] : snapshot.peers
          var emptyPeers = snapshot === null || typeof snapshot.emptyPeers !== 'number' ? 0 : snapshot.emptyPeers
          var emptyPeerNames = snapshot !== null && Array.isArray(snapshot.emptyPeerNames) ? snapshot.emptyPeerNames : []
          var local = snapshot === null ? null : snapshot.local
          var names = {}
          if (local !== null) local.plugins.forEach(function (plugin) { names[plugin.name] = true })
          peers.forEach(function (peer) { peer.plugins.forEach(function (plugin) { names[plugin.name] = true }) })
          var rows = Object.keys(names).sort()
          function iconOf(pluginName) {
            var localPlugin = local === null ? undefined : local.plugins.find(function (item) { return item.name === pluginName })
            if (localPlugin !== undefined && typeof localPlugin.icon === 'string') return localPlugin.icon
            for (var index = 0; index < peers.length; index += 1) {
              var entry = peers[index].plugins.find(function (item) { return item.name === pluginName })
              if (entry !== undefined && typeof entry.icon === 'string') return entry.icon
            }
            return snapshot !== null && snapshot.registryIcons ? snapshot.registryIcons[pluginName] : undefined
          }

          function select(pluginName, peerId) {
            if (busy) return
            var remote
            if (peerId === 'registry') {
              var latest = snapshot !== null && snapshot.registry ? snapshot.registry[pluginName] : undefined
              if (latest === undefined) return
              remote = { name: pluginName, version: latest, source: pluginName + '@' + latest }
            } else {
              var peer = peers.find(function (item) { return item.deviceId === peerId })
              if (peer === undefined) return
              remote = peer.plugins.find(function (item) { return item.name === pluginName })
            }
            var localPlugin = local.plugins.find(function (item) { return item.name === pluginName })
            var target = pluginTargetState(localPlugin, remote)
            if (target.kind !== 'install' && target.kind !== 'update') {
              if (target.kind === 'blocked') setMessage({ bad: true, text: target.reason })
              return
            }
            var next = Object.assign({}, pending)
            var existing = next[pluginName]
            if (existing !== undefined && existing.deviceId === peerId) delete next[pluginName]
            else next[pluginName] = { name: pluginName, version: target.version, action: target.kind, deviceId: peerId }
            setPending(next)
            setMessage(null)
          }

          function adopt(peer) {
            if (busy) return
            var before = Object.assign({}, pending)
            var next = {}
            var installCount = 0
            var updateCount = 0
            var skipped = 0
            rows.forEach(function (pluginName) {
              var remote = peer.plugins.find(function (item) { return item.name === pluginName })
              if (remote === undefined) return
              var localPlugin = local.plugins.find(function (item) { return item.name === pluginName })
              var target = pluginTargetState(localPlugin, remote)
              if (target.kind === 'install') { next[pluginName] = { name: pluginName, version: target.version, action: 'install', deviceId: peer.deviceId }; installCount += 1 }
              else if (target.kind === 'update') { next[pluginName] = { name: pluginName, version: target.version, action: 'update', deviceId: peer.deviceId }; updateCount += 1 }
              else if (target.kind === 'blocked' || target.kind === 'older') skipped += 1
            })
            setPending(next)
            setUndo({ pending: before })
            var parts = []
            if (updateCount > 0) parts.push(updateCount + ' 升级')
            if (installCount > 0) parts.push(installCount + ' 安装')
            if (skipped > 0) parts.push(skipped + ' 跳过')
            setMessage({ text: '已选择 ' + peer.name + ' 的版本' + (parts.length === 0 ? '' : '：' + parts.join('、')) })
          }

          function clearPending() {
            if (busy) return
            setPending({})
            setUndo(null)
            setMessage(null)
          }

          function apply() {
            if (busy) return
            var items = Object.keys(pending).map(function (name) {
              var item = pending[name]
              return { name: item.name, version: item.version, action: item.action }
            })
            if (items.length === 0) return
            setBusy(true)
            setMessage(null)
            fetchJson('/plugin-versions/apply', {
              method: 'POST', body: JSON.stringify({ items: items }),
            }).then(function (results) {
              var ok = results.filter(function (item) { return item.ok }).length
              var bad = results.length - ok
              var nextPlugins = local.plugins.slice()
              results.forEach(function (result) {
                if (!result.ok) return
                var existing = nextPlugins.find(function (plugin) { return plugin.name === result.name })
                if (existing === undefined) {
                  nextPlugins.push({ name: result.name, version: result.version, enabled: true })
                } else {
                  nextPlugins = nextPlugins.map(function (plugin) {
                    return plugin.name === result.name ? Object.assign({}, plugin, { version: result.version }) : plugin
                  })
                }
              })
              setPending({})
              setUndo(null)
              setMessage({ bad: bad > 0, text: ok + ' 项成功' + (bad > 0 ? '，' + bad + ' 项失败（详见插件管理页）' : '；如插件代码变化，请重启 DSH 后端') })
              setState({
                loading: false,
                error: null,
                snapshot: Object.assign({}, snapshot, {
                  local: Object.assign({}, local, { plugins: nextPlugins }),
                }),
              })
            }, function (error) {
              setMessage({ bad: true, text: '应用失败：' + error.message })
            }).then(function () { setBusy(false) })
          }

          var columns = '220px repeat(' + (2 + peers.length) + ', minmax(150px, 1fr))'
          var pendingCount = Object.keys(pending).length

          var body = null
          if (state.loading && snapshot === null) body = h('div', { className: 'dssync-note' }, '读取插件版本…')
          else if (state.error !== null) body = h('div', { className: 'dssync-note bad' }, state.error)
          else if (snapshot === null) body = h('div', { className: 'dssync-note' }, '没有插件版本数据。')

          return h('section', { className: 'dssync-sec' },
            h(SectionHead, {
              icon: 'plug', title: '跨设备插件', sub: '拖拽版本卡片到本机列，或点设备名全部采用',
              right: h('div', { className: 'dssync-actions' },
                h('button', { className: 'dssync-mini', type: 'button', disabled: busy || state.loading, onClick: refresh }, state.loading ? '刷新中…' : '刷新')),
            }),
            snapshot !== null && emptyPeers > 0
              ? h('div', { className: 'dssync-note' },
                '以下 ' + emptyPeers + ' 个设备没有插件记录'
                + (emptyPeerNames.length > 0 ? '：' + emptyPeerNames.join('、') : '，未显示在表格中'))
              : null,
            body,
            snapshot === null ? null : h('div', { className: 'dssync-pv-toolbar' },
              h('button', { className: 'dssync-pill primary', type: 'button', disabled: busy || pendingCount === 0, onClick: apply }, busy ? '正在应用…' : '应用变更 ' + pendingCount),
              h('button', { className: 'dssync-pill', type: 'button', disabled: busy || pendingCount === 0, onClick: clearPending }, '清空暂存'),
              undo !== null ? h('button', { className: 'dssync-pill', type: 'button', disabled: busy, onClick: function () { setPending(undo.pending); setUndo(null); setMessage(null) } }, '撤销') : null,
              message !== null ? h('span', { className: 'dssync-pv-msg' + (message.bad ? ' bad' : '') }, message.text) : null,
              !snapshot.supported ? h('span', { className: 'dssync-pv-msg bad' }, '当前宿主没有 pluginManager，只能查看') : null),
            snapshot === null ? null : (rows.length === 0
              ? h('div', { className: 'dssync-note' }, '还没有可比较的插件。')
              : h('div', null,
                peers.length === 0 ? h('div', { className: 'dssync-note' }, '另一台设备上传插件快照后，这里会出现它的版本列。') : null,
                h('div', { className: 'dssync-pv-wrap' },
                h('div', { className: 'dssync-pv-row dssync-pv-head', style: { gridTemplateColumns: columns } },
                  h('div', { className: 'dssync-pv-name' }, h('b', null, '插件')),
                  h('div', { className: 'dssync-pv-cell' }, h('div', { className: 'dssync-pv-dev' }, h('span', null, '本机'), h('small', null, '当前'))),
                  peers.map(function (peer) {
                    return h('div', {
                      key: peer.deviceId, className: 'dssync-pv-cell',
                      onClick: function () { adopt(peer) },
                    }, h('div', { className: 'dssync-pv-dev adopt', title: '全部采用该设备的版本' },
                      h('span', null, peer.name), h('small', null, '点击全部采用')))
                  }),
                  h('div', { className: 'dssync-pv-cell' }, h('div', { className: 'dssync-pv-dev' }, h('span', null, 'registry 最新'), h('small', null, 'latest')))),
                rows.map(function (pluginName) {
                  var localPlugin = local.plugins.find(function (item) { return item.name === pluginName })
                  var selected = pending[pluginName]
                  return h('div', {
                    key: pluginName, className: 'dssync-pv-row' + (selected === undefined ? '' : ' dssync-pv-changed'),
                    style: { gridTemplateColumns: columns },
                  },
                    h('div', { className: 'dssync-pv-name' },
                      h('span', { className: 'dssync-pv-ico' }, h(PluginIcon, { src: iconOf(pluginName) })),
                      h('div', { className: 'dssync-pv-nm' }, h('b', { title: pluginName }, pluginName),
                        h('span', null, localPlugin === undefined ? '本机未安装' : ('本机 ' + localPlugin.version)))),
                    h('div', {
                      className: 'dssync-pv-cell',
                      onDragOver: function (event) { event.preventDefault(); event.dataTransfer.dropEffect = 'move' },
                      onDrop: function (event) {
                        event.preventDefault()
                        try {
                          var data = JSON.parse(event.dataTransfer.getData('text/plain'))
                          if (data && typeof data.plugin === 'string' && typeof data.device === 'string') select(data.plugin, data.device)
                        } catch (error) {
                          // 忽略非卡片拖拽
                        }
                      },
                    },
                      h('div', { className: 'dssync-pv-stack' },
                        localPlugin === undefined
                          ? h('span', { className: 'dssync-pv-empty' }, '—')
                          : h('div', { className: 'dssync-pv-card current' }, h('span', null, localPlugin.version), h('span', { className: 'tag' }, localPlugin.enabled === false ? '已禁用' : '当前')),
                        selected === undefined ? null : h('div', { className: 'dssync-pv-arrow' }, (localPlugin === undefined ? '—' : localPlugin.version) + ' → ' + selected.version),
                        selected === undefined ? null : h('div', { className: 'dssync-pv-card pending' }, h('span', null, selected.version), h('span', { className: 'tag' }, '待应用')))),
                    peers.map(function (peer) {
                      var remote = peer.plugins.find(function (item) { return item.name === pluginName })
                      if (remote === undefined) return h('div', { key: peer.deviceId, className: 'dssync-pv-cell' }, h('span', { className: 'dssync-pv-empty' }, '—'))
                      var target = pluginTargetState(localPlugin, remote)
                      var isSelected = selected !== undefined && selected.deviceId === peer.deviceId
                      var cls = 'dssync-pv-card'
                      if (target.kind === 'blocked') cls += ' blocked'
                      else if (target.kind === 'same') cls += ' same'
                      else if (target.kind === 'older') cls += ' older'
                      if (isSelected) cls += ' pending'
                      return h('div', {
                        key: peer.deviceId, className: 'dssync-pv-cell',
                        onClick: function () { select(pluginName, peer.deviceId) },
                      }, h('div', {
                        className: cls,
                        draggable: target.kind === 'install' || target.kind === 'update',
                        title: target.kind === 'blocked' ? target.reason : target.kind === 'older' ? '本地较新；降级需手工处理' : '拖到本机列，或点击选中',
                        onDragStart: function (event) {
                          if (target.kind !== 'install' && target.kind !== 'update') return
                          event.dataTransfer.effectAllowed = 'move'
                          event.dataTransfer.setData('text/plain', JSON.stringify({ plugin: pluginName, device: peer.deviceId }))
                        },
                      }, h('span', null, remote.version), h('span', { className: 'tag' }, target.kind === 'same' ? '一致' : target.kind === 'older' ? '本地较新' : target.kind === 'blocked' ? '不可执行' : isSelected ? '待应用' : '可拖拽')))
                    }),
                    (function () {
                      var latest = snapshot.registry ? snapshot.registry[pluginName] : undefined
                      if (latest === undefined) return h('div', { key: 'registry', className: 'dssync-pv-cell' }, h('span', { className: 'dssync-pv-empty' }, '—'))
                      var remote = { name: pluginName, version: latest, source: pluginName + '@' + latest }
                      var target = pluginTargetState(localPlugin, remote)
                      var isSelected = selected !== undefined && selected.deviceId === 'registry'
                      var cls = 'dssync-pv-card'
                      if (target.kind === 'same') cls += ' same'
                      else if (target.kind === 'older') cls += ' older'
                      if (isSelected) cls += ' pending'
                      return h('div', {
                        key: 'registry', className: 'dssync-pv-cell',
                        onClick: function () { select(pluginName, 'registry') },
                      }, h('div', {
                        className: cls,
                        draggable: target.kind === 'install' || target.kind === 'update',
                        title: target.kind === 'older' ? '本地较新；降级需手工处理' : '拖到本机列，或点击选中',
                        onDragStart: function (event) {
                          if (target.kind !== 'install' && target.kind !== 'update') return
                          event.dataTransfer.effectAllowed = 'move'
                          event.dataTransfer.setData('text/plain', JSON.stringify({ plugin: pluginName, device: 'registry' }))
                        },
                      }, h('span', null, latest), h('span', { className: 'tag' }, target.kind === 'same' ? '一致' : target.kind === 'older' ? '本地较新' : isSelected ? '待应用' : '可拖拽')))
                    })()
                  )
                })))))
        }

        /**
         * 设置页「本机环境」：查看工具链探测结果，配置自动命令与自定义工具。
         */
        function ToolchainSection(props) {
          var factsPair = useState({ loading: true, data: null, error: null })
          var factsState = factsPair[0]
          var setFacts = factsPair[1]
          var draftPair = useState('')
          var commandDraft = draftPair[0]
          var setCommandDraft = draftPair[1]
          var authored = Array.isArray(props.fields.toolchainAuthored) ? props.fields.toolchainAuthored : []
          var overrides = cleanToolchainOverrides(props.fields.toolchainAddedCommands, props.fields.toolchainRemovedCommands)
          var commands = effectiveToolchainCommands(overrides)

          function load(refresh) {
            setFacts(function (previous) { return { loading: true, data: previous.data, error: null } })
            fetchJson('/toolchain' + (refresh === true ? '?refresh=1' : '')).then(function (data) {
              setFacts({ loading: false, data: data, error: null })
            }, function (error) {
              setFacts({ loading: false, data: null, error: error.message })
            })
          }

          useEffect(function () { load(false) }, [])

          function updateAuthored(index, key, value) {
            var next = authored.map(function (item, at) {
              return at === index ? Object.assign({}, item, { [key]: value }) : Object.assign({}, item)
            })
            props.set('toolchainAuthored', next)
          }

          function addAuthored() {
            if (authored.length >= 32) return
            props.set('toolchainAuthored', authored.concat([{ name: '', path: '', version: '' }]))
          }

          function removeAuthored(index) {
            props.set('toolchainAuthored', authored.filter(function (item, at) { return at !== index }))
          }

          function removeCommand(name) {
            if (DEFAULT_TOOLCHAIN_COMMANDS.indexOf(name) >= 0) {
              if (overrides.removed.indexOf(name) < 0) {
                props.set('toolchainRemovedCommands', overrides.removed.concat([name]))
              }
            } else {
              props.set('toolchainAddedCommands', overrides.added.filter(function (item) { return item !== name }))
            }
          }

          function addCommand() {
            var name = commandDraft.trim()
            if (!TOOLCHAIN_NAME_RE.test(name) || commands.indexOf(name) >= 0) return
            if (DEFAULT_TOOLCHAIN_COMMANDS.indexOf(name) >= 0) {
              props.set('toolchainRemovedCommands', overrides.removed.filter(function (item) { return item !== name }))
            } else {
              props.set('toolchainAddedCommands', overrides.added.concat([name]))
            }
            setCommandDraft('')
          }

          function resetCommands() {
            props.set('toolchainAddedCommands', [])
            props.set('toolchainRemovedCommands', [])
          }

          var data = factsState.data
          var detected = data !== null && Array.isArray(data.toolchain) ? data.toolchain : []
          return h('section', { className: 'dssync-sec' },
            h(SectionHead, {
              icon: 'gauge', title: '本机环境', sub: '工具链探测与自定义路径',
              right: h('div', { className: 'dssync-actions' },
                h('button', {
                  className: 'dssync-pill', type: 'button', disabled: factsState.loading,
                  onClick: function () { load(true) },
                }, factsState.loading ? '探测中…' : '重新探测')),
            }),
            factsState.error !== null ? h('div', { className: 'dssync-note bad' }, factsState.error) : null,
            data !== null && data.toolchainError !== undefined ? h('div', { className: 'dssync-note bad' }, data.toolchainError) : null,
            h('div', { className: 'dssync-toolchain-list' },
              detected.length === 0
                ? h('div', { className: 'dssync-note' }, factsState.loading ? '正在探测本机工具链…' : '没有探测到工具链。')
                : detected.map(function (tool) {
                  return h('div', { key: tool.name, className: 'dssync-toolchain-item' },
                    h('span', { className: 'name' }, tool.name),
                    h('span', { className: 'dssync-chip' }, tool.source === 'authored' ? '手动' : '自动'),
                    h('span', { className: 'path', title: tool.path || '' }, tool.version || 'unknown'),
                    h('span', { className: 'path', title: tool.path || '' }, tool.path || '—'))
                })),
            h('div', { className: 'dssync-field' },
              h('label', null, '自动探测命令'),
              h('div', { className: 'dssync-toolchain-chips' },
                commands.map(function (name) {
                  return h('span', { key: name, className: 'dssync-toolchain-chip' },
                    name,
                    h('button', {
                      type: 'button', title: '移除 ' + name, disabled: props.disabled,
                      onClick: function () { removeCommand(name) },
                    }, '×'))
                })),
              h('div', { className: 'dssync-btnrow' },
                h('input', {
                  value: commandDraft, placeholder: '命令名，如 cargo', disabled: props.disabled,
                  style: { width: '180px', height: '28px', padding: '0 8px', border: '1px solid var(--dssync-line-strong)', borderRadius: '6px', background: 'transparent', color: 'inherit' },
                  onChange: function (event) { setCommandDraft(event.target.value) },
                  onKeyDown: function (event) { if (event.key === 'Enter') { event.preventDefault(); addCommand() } },
                }),
                h('button', { className: 'dssync-pill', type: 'button', disabled: props.disabled, onClick: addCommand }, '添加命令'),
                h('button', { className: 'dssync-pill', type: 'button', disabled: props.disabled, onClick: resetCommands }, '恢复默认')),
              h('div', { className: 'hint' }, '只探测命令名，不解析路径参数；删除默认命令会记为排除项，「恢复默认」会清空增删覆盖。')),

            h('div', { className: 'dssync-field' },
              h('label', null, '自定义工具链'),
              h('div', { className: 'dssync-toolchain-list' },
                authored.length === 0
                  ? h('div', { className: 'dssync-note' }, '还没有自定义工具。用于不在 PATH 里的工具；路径只展示，不执行。')
                  : authored.map(function (item, index) {
                    return h('div', { key: index, className: 'dssync-toolchain-edit' },
                      h('input', {
                        value: item.name || '', placeholder: '名称', disabled: props.disabled,
                        onChange: function (event) { updateAuthored(index, 'name', event.target.value) },
                      }),
                      h('input', {
                        value: item.path || '', placeholder: '可执行文件路径', disabled: props.disabled,
                        onChange: function (event) { updateAuthored(index, 'path', event.target.value) },
                      }),
                      h('input', {
                        value: item.version || '', placeholder: '版本（可选）', disabled: props.disabled,
                        onChange: function (event) { updateAuthored(index, 'version', event.target.value) },
                      }),
                      h('button', {
                        className: 'dssync-mini', type: 'button', disabled: props.disabled,
                        onClick: function () { removeAuthored(index) },
                      }, '删除'))
                  })),
              h('div', { className: 'dssync-btnrow' },
                h('button', {
                  className: 'dssync-pill', type: 'button',
                  disabled: props.disabled || authored.length >= 32,
                  onClick: addAuthored,
                }, '添加自定义工具'),
                h('span', { className: 'dssync-note' }, '同名会覆盖自动探测；最多 32 个。')))
          )
        }

        return {
          PerfPanel: PerfPanel,
          PluginVersionsPanel: PluginVersionsPanel,
          ToolchainSection: ToolchainSection,
        }
      },
    }
  },
})
