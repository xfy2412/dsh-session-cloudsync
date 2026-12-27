// dsh-session-cloudsync 浏览器分块：工作区映射面板。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.workspace.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h
        var useState = _runtime.useState
        var _helpers = imports.helpers
        var errorText = _helpers.errorText
        var _ui = imports.ui
        var lineIcon = _ui.lineIcon
        var SECTION_ICONS = _ui.SECTION_ICONS
        var shortMapKey = _ui.shortMapKey

        /** 合并 /workspaces 的远端列表与绑定/未映射兜底，按 key 去重。 */
        function remoteWorkspaceList(workspaces) {
          var source = workspaces && Array.isArray(workspaces.remoteWorkspaces) ? workspaces.remoteWorkspaces : []
          var seen = new Map()
          function add(workspaceKey, label, sessions, path) {
            if (workspaceKey === null || workspaceKey === undefined) return
            var current = seen.get(workspaceKey)
            var resolvedLabel = label === undefined || label === '' ? (current && current.label) : label
            var resolvedPath = typeof path === 'string' && path !== '' ? path : (current && current.path)
            seen.set(workspaceKey, {
              workspaceKey: workspaceKey,
              sessions: Math.max(current ? current.sessions : 0, sessions || 0),
              ...resolvedLabel === undefined ? {} : { label: resolvedLabel },
              ...resolvedPath === undefined ? {} : { path: resolvedPath },
            })
          }
          source.forEach(function (entry) { add(entry.workspaceKey, entry.label, entry.sessions || 0, entry.path) })
          var bindings = workspaces && Array.isArray(workspaces.bindings) ? workspaces.bindings : []
          bindings.forEach(function (binding) { add(binding.workspaceKey, binding.label, 0) })
          var unmapped = workspaces && Array.isArray(workspaces.unmapped) ? workspaces.unmapped : []
          unmapped.forEach(function (entry) { add(entry.workspaceKey, entry.label, entry.sessions || 0, entry.path) })
          return Array.from(seen.values()).sort(function (left, right) {
            return String(left.label || left.workspaceKey).localeCompare(String(right.label || right.workspaceKey))
          })
        }

        /** 计算本机/远端配对、统计和待绑定行。 */
        function mappingState(workspaces) {
          var locals = workspaces && Array.isArray(workspaces.workspaces) ? workspaces.workspaces : []
          var bindings = workspaces && Array.isArray(workspaces.bindings) ? workspaces.bindings : []
          var remote = remoteWorkspaceList(workspaces)
          var paired = new Set()
          bindings.forEach(function (binding) { paired.add(binding.workspaceKey) })
          var rows = locals.map(function (local) {
            var binding = bindings.find(function (entry) { return entry.localPath === local.path }) || null
            if (binding !== null) {
              var boundRemote = remote.find(function (entry) { return entry.workspaceKey === binding.workspaceKey }) || {
                workspaceKey: binding.workspaceKey, label: binding.label, sessions: 0,
              }
              paired.add(binding.workspaceKey)
              return { kind: 'bound', local: local, remote: boundRemote, binding: binding }
            }
            var native = local.workspaceKey === undefined
              ? null
              : remote.find(function (entry) { return entry.workspaceKey === local.workspaceKey }) || null
            if (native !== null) {
              paired.add(native.workspaceKey)
              return { kind: 'native', local: local, remote: native, binding: null }
            }
            return { kind: 'local', local: local, remote: null, binding: null }
          })
          var pending = remote.filter(function (entry) {
            return entry.workspaceKey !== null && !paired.has(entry.workspaceKey)
          })
          var counts = {
            locals: locals.length,
            total: remote.length,
            bound: rows.filter(function (row) { return row.kind === 'bound' }).length,
            native: rows.filter(function (row) { return row.kind === 'native' }).length,
            localOnly: rows.filter(function (row) { return row.kind === 'local' }).length,
            pending: pending.length,
          }
          return {
            locals: locals,
            remote: remote,
            rows: rows,
            pending: pending,
            candidates: rows.filter(function (row) { return row.binding === null }).map(function (row) { return row.local }),
            counts: counts,
          }
        }


        function WorkspaceMappingPanel(props) {
          var model = props.model
          var workspaces = props.workspaces
          var compact = props.compact === true
          var choiceState = useState({})
          var choices = choiceState[0]
          var setChoices = choiceState[1]
          var busyState = useState({})
          var busy = busyState[0]
          var setBusy = busyState[1]
          var confirmState = useState(null)
          var confirming = confirmState[0]
          var setConfirming = confirmState[1]
          var dragState = useState(null)
          var dragPath = dragState[0]
          var setDragPath = dragState[1]
          var dropState = useState(null)
          var dropKey = dropState[0]
          var setDropKey = dropState[1]
          var unboundState = useState({})
          var unbound = unboundState[0]
          var setUnboundMap = unboundState[1]
          var mapping = mappingState(workspaces)





          if (workspaces === null) {
            return h('div', { className: 'dssync-mapempty' },
              h('b', null, '读取工作区映射…'),
              '连接服务端并读取本机/远端工作区后，这里会显示配对关系。',
              typeof props.onRetry === 'function' ? h('button', {
                className: 'dssync-pill', type: 'button', onClick: props.onRetry,
              }, '重新读取') : null)
          }

          function normMapPath(path) {
            return String(path || '').replace(/\//g, '\\').replace(/\\+$/u, '').toLowerCase()
          }

          var normPath = normMapPath
          var boundRows = mapping.rows.filter(function (row) { return row.kind !== 'local' })
          var localOnlyRows = mapping.rows
            .filter(function (row) { return row.kind === 'local' })
            .map(function (row) { return row.local })
          var pairs = {}
          var usedPaths = {}
          boundRows.forEach(function (row) {
            pairs[row.remote.workspaceKey] = row.local
            usedPaths[row.local.path] = true
          })
          mapping.pending.forEach(function (remote) {
            if (choices[remote.workspaceKey] === '') return
            var chosen = null
            if (choices[remote.workspaceKey] !== undefined) {
              chosen = localOnlyRows.find(function (local) { return local.path === choices[remote.workspaceKey] }) || null
            }
            if (chosen !== null && usedPaths[chosen.path] !== true) {
              pairs[remote.workspaceKey] = chosen
              usedPaths[chosen.path] = true
            }
          })
          mapping.pending.forEach(function (remote) {
            if (pairs[remote.workspaceKey] !== undefined || choices[remote.workspaceKey] === '' || !remote.path) return
            var match = localOnlyRows.find(function (local) {
              return usedPaths[local.path] !== true && normMapPath(local.path) === normMapPath(remote.path)
            }) || null
            if (match !== null) {
              pairs[remote.workspaceKey] = match
              usedPaths[match.path] = true
            }
          })
          var pairedRemoteByPath = {}
          Object.keys(pairs).forEach(function (key) { pairedRemoteByPath[pairs[key].path] = key })

          function assignPair(remoteKey, path) {
            if (remoteKey === null || remoteKey === undefined || path === '') return
            setChoices(function (previous) {
              var next = Object.assign({}, previous)
              Object.keys(next).forEach(function (other) {
                if (next[other] === path && other !== remoteKey) delete next[other]
              })
              next[remoteKey] = path
              return next
            })
          }

          async function createFromRemote(remote) {
            var path = String(remote.path || '').trim()
            if (path === '') {
              model.toast('该远端工作区没有可用的来源路径，请拖入或新建本机卡片', true)
              return
            }
            setBusy(function (previous) {
              var next = Object.assign({}, previous)
              next[remote.workspaceKey] = true
              return next
            })
            try {
              var state = await model.resolveWorkspacePath(path)
              if (state.mode === 'pick') {
                model.toast(state.sameOs ? '这个位置不可用（无权限或父目录不存在）' : '路径格式与当前系统不一致', true)
                return
              }
              setConfirming({
                key: remote.workspaceKey,
                path: path,
                mode: state.mode,
                create: true,
                label: remote.label || shortMapKey(remote.workspaceKey),
              })
            } catch (error) {
              model.toast(errorText(error), true)
            } finally {
              setBusy(function (previous) {
                var next = Object.assign({}, previous)
                delete next[remote.workspaceKey]
                return next
              })
            }
          }

          async function applyBinding(confirm) {
            var key = confirm.key
            setBusy(function (previous) {
              var next = Object.assign({}, previous)
              next[key] = true
              return next
            })
            try {
              if (confirm.create === true) await model.createWorkspace(confirm.path, confirm.label)
              var result = await model.bindWorkspace(key, confirm.path)
              if (!result || result.ok !== true) {
                model.toast((result && result.error && result.error.message) || '绑定失败', true)
                return
              }
              setConfirming(null)
              setChoices(function (previous) {
                var next = Object.assign({}, previous)
                delete next[key]
                return next
              })
              model.toast('已建立工作区映射；不能改绑')
            } catch (error) {
              model.toast(errorText(error), true)
            } finally {
              setBusy(function (previous) {
                var next = Object.assign({}, previous)
                delete next[key]
                return next
              })
            }
          }

          function lockIcon(locked) {
            return locked
              ? h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
                h('rect', { x: 3, y: 7, width: 10, height: 7, rx: 2, stroke: 'currentColor', strokeWidth: 1.5 }),
                h('path', { d: 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2', stroke: 'currentColor', strokeWidth: 1.5 }))
              : h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
                h('rect', { x: 3, y: 7, width: 10, height: 7, rx: 2, stroke: 'currentColor', strokeWidth: 1.5 }),
                h('path', { d: 'M5.5 7V5a2.5 2.5 0 0 1 4.6-1.3', stroke: 'currentColor', strokeWidth: 1.5 }))
          }


          function localCard(local, locked, draggable, kind, paired) {
            return h('div', {
              className: 'dssync-mapcard' + (locked ? ' locked' : ''),
              draggable: draggable === true && !locked,
              onDragStart: function (event) {
                if (locked || !draggable) { event.preventDefault(); return }
                setDragPath(local.path)
                event.dataTransfer.effectAllowed = 'move'
                try { event.dataTransfer.setData('text/plain', local.path) } catch (ignored) { /* 旧浏览器 */ }
              },
              onDragEnd: function () { setDragPath(null); setDropKey(null) },
            },
            h('div', { className: 'title' },
              h('b', null, local.title || local.path),
              locked ? h('span', { className: 'dssync-session-status' }, '已绑定') : null,
              !locked && kind === 'native'
                ? h('span', {
                  className: 'dssync-rel native dssync-tip',
                  'data-tip': '本机路径与远端 workspaceKey 由同一个路径派生：把远端改绑到另一条本地路径，会让两条路径争夺同一个远端身份，推送会冲突；所以本机身份不允许改绑。',
                }, '本机身份')
                : null,
              !locked && paired === true ? h('span', { className: 'dssync-session-status' }, '已配对') : null),
            h('div', { className: 'dssync-mappath', title: local.path }, local.path))
          }


          function unassignByPath(path) {
            setChoices(function (previous) {
              var next = Object.assign({}, previous)
              Object.keys(next).forEach(function (key) {
                if (next[key] === path) next[key] = ''
              })
              return next
            })
          }


          function slotForRow(row) {
            if (row.remote !== null && row.kind === 'pending' && row.local === null) {
              var dropActive = dropKey === row.remote.workspaceKey
              return h('div', {
                className: 'dssync-mapslot empty' + (dropActive ? ' drop' : ''),
                onDragOver: function (event) {
                  if (dragPath === null) return
                  event.preventDefault()
                  if (dropKey !== row.remote.workspaceKey) setDropKey(row.remote.workspaceKey)
                },
                onDragLeave: function () { if (dropActive) setDropKey(null) },
                onDrop: function (event) {
                  if (dragPath === null) return
                  event.preventDefault()
                  assignPair(row.remote.workspaceKey, dragPath)
                  setDragPath(null)
                  setDropKey(null)
                },
              }, '拖一个本机工作区卡片到这里')
            }
            if (row.remote !== null) {
              return h('div', { className: 'dssync-mapslot' },
                localCard(row.local, row.kind === 'bound', row.kind === 'pending', row.kind, row.kind === 'pending'))
            }
            // 本地行：卡片拖走后保留原行，作为“拖回取消配对”的落点。
            var pairedKey = pairedRemoteByPath[row.local.path]
            if (pairedKey === undefined) {
              return h('div', { className: 'dssync-mapslot' },
                localCard(row.local, false, true, 'local', false))
            }
            var pairedRemote = mapping.remote.find(function (entry) { return entry.workspaceKey === pairedKey }) || null
            return h('div', {
              className: 'dssync-mapslot empty',
              onDragOver: function (event) {
                if (dragPath === null) return
                event.preventDefault()
              },
              onDrop: function (event) {
                if (dragPath === null) return
                event.preventDefault()
                if (dragPath === row.local.path) unassignByPath(row.local.path)
                setDragPath(null)
                setDropKey(null)
              },
            }, '「' + (row.local.title || row.local.path) + '」已配对到「' + (pairedRemote === null ? shortMapKey(pairedKey) : (pairedRemote.label || shortMapKey(pairedKey))) + '」· 拖回取消')
          }

          function centerForRow(row) {
            if (row.remote === null) {
              var localUnbound = unbound[row.local.path] === true
              return h('div', { className: 'dssync-mapcenter' },
                h('button', {
                  className: 'dssync-maparrow' + (localUnbound ? ' on' : ''),
                  type: 'button', title: localUnbound ? '不绑定：推送时新建远端工作区' : '标记为不绑定（推送时新建远端）',
                  onClick: function () { toggleUnbound(row.local.path) },
                }, '→'))
            }
            var key = row.remote.workspaceKey
            if (row.kind === 'bound') {
              return h('div', { className: 'dssync-mapcenter' },
                h('button', { className: 'dssync-maplock locked', type: 'button', disabled: true, title: '已绑定，不可改绑', 'aria-label': '已绑定' }, lockIcon(true)))
            }
            if (row.kind === 'native') {
              return h('div', { className: 'dssync-mapcenter' },
                h('span', { className: 'dssync-maplock locked', title: '本机身份不允许改绑：key 由本机路径派生，改绑会让两条路径争夺同一个远端身份', 'aria-label': '本机身份不可改绑' }, lineIcon(SECTION_ICONS.check)))
            }
            return h('div', { className: 'dssync-mapcenter' },
              h('button', {
                className: 'dssync-maplock' + (row.local !== null ? '' : ' locked'),
                type: 'button',
                disabled: row.local === null || busy[key] === true,
                title: row.local === null ? '先把本地卡片拖到这里，或点击 ← 新建' : '点击绑定这条映射',
                'aria-label': row.local === null ? '待映射' : '绑定',
                onClick: function () {
                  if (row.local === null) return
                  setConfirming({ key: key, path: row.local.path, mode: 'bind', create: false, label: row.remote.label || shortMapKey(key) })
                },
              }, lockIcon(row.local !== null)),
              row.local === null && row.remote.path
                ? h('button', {
                  className: 'dssync-maparrow accent', type: 'button',
                  disabled: busy[key] === true,
                  title: '用远端路径新建本机工作区（不存在则创建目录）',
                  onClick: function () { createFromRemote(row.remote) },
                }, '←')
                : null)
          }

          function remoteForRow(row) {
            if (row.remote === null) {
              var pairedKey = pairedRemoteByPath[row.local.path]
              var pairedRemote = pairedKey === undefined
                ? null
                : (mapping.remote.find(function (entry) { return entry.workspaceKey === pairedKey }) || null)
              return h('div', { className: 'dssync-mapremote empty' },
                h('div', { className: 'title' }, h('b', null, pairedRemote === null ? '暂无远端工作区' : '已配对到「' + (pairedRemote.label || shortMapKey(pairedKey)) + '」')),
                h('div', { className: 'dssync-mapnote' },
                  pairedRemote !== null
                    ? '未锁定；点中间的锁图标才会建立一次性绑定。'
                    : unbound[row.local.path] === true
                      ? '不绑定：该工作区推送时会在远端新建'
                      : '首次推送根会话后自动创建远端 workspaceKey'))
            }
            var paired = row.local !== null
            var native = row.kind === 'native'
            var stateText = row.locked ? '已绑定' : native ? '本机身份，不可改绑' : paired ? '已配对，未锁定' : '待映射'
            var stateColor = row.locked || native ? '#9ce8bc' : paired ? '#b9ccff' : undefined
            return h('div', { className: 'dssync-mapremote' + (row.locked || native ? ' bound' : '') },
              h('div', { className: 'title' },
                h('b', null, row.remote.label || shortMapKey(row.remote.workspaceKey)),
                h('span', { className: 'dssync-note' }, (row.remote.sessions || 0) + ' 个会话'),
                h('span', { className: 'dssync-note', style: { marginLeft: 'auto', color: stateColor } }, stateText)),
              h('div', { className: 'dssync-mapnote', title: row.remote.path },
                native
                  ? 'workspaceKey 由本机路径派生；改绑会让两条路径争夺同一个远端身份，所以不允许。'
                  : row.remote.path === undefined ? '无来源路径' : '来源：' + row.remote.path))
          }

          var allRows = []
          boundRows.forEach(function (row) { allRows.push({ kind: row.kind, local: row.local, remote: row.remote, locked: row.kind === 'bound' }) })
          mapping.pending.forEach(function (remote) {
            allRows.push({ kind: 'pending', local: pairs[remote.workspaceKey] || null, remote: remote, locked: false })
          })
          // 行数始终 = 远端工作区 + 未绑定本地工作区；配对中的本地卡片仍保留自己的行。
          localOnlyRows.forEach(function (local) {
            allRows.push({ kind: 'local', local: local, remote: null, locked: false })
          })
          var stats = h('div', { className: 'dssync-mapstats' },
            h('span', { className: 'dssync-mapstat' }, h('b', null, mapping.locals.length), ' 本机工作区'),
            h('span', { className: 'dssync-mapstat' }, h('b', null, mapping.remote.length), ' 远端工作区'),
            h('span', { className: 'dssync-mapstat' }, h('b', null, mapping.counts.bound), ' 已绑定'),
            h('span', { className: 'dssync-mapstat' }, h('b', null, mapping.counts.native), ' 本机身份'),
            h('span', { className: 'dssync-mapstat' }, h('b', null, allRows.filter(function (row) { return row.kind === 'local' }).length), ' 仅本机'),
            h('span', { className: 'dssync-mapstat' }, h('b', null, allRows.filter(function (row) { return row.kind === 'pending' && row.local === null }).length), ' 待映射'))

          if (allRows.length === 0) {
            return h('div', { className: 'dssync-mappanel' },
              h('div', { className: 'dssync-mapempty' },
                h('b', null, '还没有工作区'),
                '本机没有已注册的工作区，远端也没有 workspaceKey。'))
          }


          var confirmBanner = confirming === null ? null : h('div', { className: 'dssync-mapconfirm', role: 'group', 'aria-label': '确认工作区映射' },
            h('span', { className: 'dssync-note warn' },
              confirming.create === true
                ? (confirming.mode === 'create'
                  ? '目录不存在；确认后会先创建 ' + confirming.path + '，再注册并永久绑定到「' + confirming.label + '」。'
                  : '确认把「' + confirming.label + '」注册到 ' + confirming.path + ' 并永久绑定？')
                : '把「' + confirming.label + '」永久绑定到 ' + confirming.path + '？绑定后不可改绑。'),
            h('button', { className: 'dssync-pill', type: 'button', disabled: busy[confirming.key] === true, onClick: function () { setConfirming(null) } }, '取消'),
            h('button', { className: 'dssync-pill primary', type: 'button', disabled: busy[confirming.key] === true, onClick: function () { applyBinding(confirming) } },
              busy[confirming.key] === true ? '处理中…' : '确认绑定'))

          return h('div', { className: 'dssync-mappanel' },
            stats,
            confirmBanner,
            h('div', { className: 'dssync-mapboard' }, allRows.map(function (row, index) {
              return h('div', { className: 'dssync-maprow', key: 'row-' + index },
                slotForRow(row),
                centerForRow(row),
                remoteForRow(row))
            })),
            h('p', { className: 'dssync-mapnote' },
              compact
                ? '这一步可以跳过；把本地卡片拖到远端行左侧的空位即可配对，或点 ← 用远端路径新建。'
                : '把本地卡片拖到远端行左侧的空位即可配对；拖回原来的行取消配对；点锁图标才建立一次性绑定；→ 表示不绑定、推送时新建远端。'))

          function toggleUnbound(path) {
            setUnboundMap(function (previous) {
              var next = Object.assign({}, previous)
              if (next[path] === true) delete next[path]
              else next[path] = true
              return next
            })
          }
        }

        return {
          WorkspaceMappingPanel: WorkspaceMappingPanel,
        }
      },
    }
  },
})
