// dsh-session-cloudsync 浏览器分块：同步设置页。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.settings.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h
        var useEffect = _runtime.useEffect
        var useRef = _runtime.useRef
        var useState = _runtime.useState
        var _helpers = imports.helpers
        var assertServerUrl = _helpers.assertServerUrl
        var cleanToolchainOverrides = _helpers.cleanToolchainOverrides
        var CREDENTIAL_REFS = _helpers.CREDENTIAL_REFS
        var displaySessionTitle = _helpers.displaySessionTitle
        var errorText = _helpers.errorText
        var fmtBytes = _helpers.fmtBytes
        var forceOnboarding = _helpers.forceOnboarding
        var normalizeAuthoredToolchain = _helpers.normalizeAuthoredToolchain
        var shortDisplaySessionId = _helpers.shortDisplaySessionId
        var toolchainOverridesFromFields = _helpers.toolchainOverridesFromFields
        var toolchainOverridesFromLegacy = _helpers.toolchainOverridesFromLegacy
        var _model = imports.model
        var useModel = _model.useModel
        var _ui = imports.ui
        var Field = _ui.Field
        var SectionHead = _ui.SectionHead
        var sectionIcon = _ui.sectionIcon
        var Switch = _ui.Switch
        var Toast = _ui.Toast
        var TriToggle = _ui.TriToggle
        var _workspace = imports.workspace
        var WorkspaceMappingPanel = _workspace.WorkspaceMappingPanel
        var _settingsPanels = imports.settingsPanels
        var PerfPanel = _settingsPanels.PerfPanel
        var PluginVersionsPanel = _settingsPanels.PluginVersionsPanel
        var ToolchainSection = _settingsPanels.ToolchainSection

        /* ---------- 设置页 ---------- */

        function fieldsFrom(value, setup) {
          var source = value || {}
          var fallback = setup || {}
          var toolchainOverrides = toolchainOverridesFromFields(source, fallback)
          return {
            // 环境变量覆盖时设置表单里的空默认值不代表生效值；以宿主返回的 setup 为准。
            serverUrl: fallback.serverUrlSource === 'env'
              ? (fallback.serverUrl || '')
              : (source.serverUrl !== undefined ? source.serverUrl : (fallback.serverUrl || '')),
            deviceName: fallback.deviceNameSource === 'env'
              ? (fallback.deviceName || '')
              : (source.deviceName !== undefined ? source.deviceName : (fallback.deviceName || '')),
            syncSessionIds: Array.isArray(source.syncSessionIds)
              ? source.syncSessionIds.slice()
              : (Array.isArray(fallback.syncSessionIds) ? fallback.syncSessionIds.slice() : []),
            autoSync: source.autoSync !== undefined ? source.autoSync === true : fallback.autoSync === true,
            intervalMs: source.intervalMs !== undefined ? source.intervalMs : (fallback.intervalMs || 60000),
            includeSubagents: source.includeSubagents !== undefined ? source.includeSubagents !== false : fallback.includeSubagents !== false,
            toolchainAddedCommands: toolchainOverrides.added.slice(),
            toolchainRemovedCommands: toolchainOverrides.removed.slice(),
            toolchainAuthored: Array.isArray(source.toolchainAuthored)
              ? source.toolchainAuthored.map(function (item) { return Object.assign({}, item) })
              : (Array.isArray(fallback.toolchainAuthored) ? fallback.toolchainAuthored.map(function (item) { return Object.assign({}, item) }) : []),
          }
        }

        function SyncSettingsPage(props) {
          var model = props.model
          var state = useModel(model)
          var form = props.form || null
          var formTick = useState(0)
          useEffect(function () {
            if (form === null || typeof form.subscribe !== 'function') return undefined
            return form.subscribe(function () { formTick[1](function (value) { return value + 1 }) })
          }, [form])
          var formState = form === null ? null : (form.state || (typeof form.getSnapshot === 'function' ? form.getSnapshot() : null))
          var revision = formState ? formState.revision : undefined
          var initial = fieldsFrom(formState && formState.value, state.setup)
          var fieldsState = useState(initial)
          var fields = fieldsState[0]
          var setFields = fieldsState[1]
          var tokenState = useState('')
          var token = tokenState[0]
          var setToken = tokenState[1]
          var passState = useState('')
          var passphrase = passState[0]
          var setPassphrase = passState[1]
          var busyState = useState('')
          var busy = busyState[0]
          var setBusy = busyState[1]
          var messageState = useState(null)
          var message = messageState[0]
          var setMessage = messageState[1]
          var dirtyState = useState(false)
          var dirty = dirtyState[0]
          var setDirty = dirtyState[1]
          var lastRevision = useRef(revision)
          var loadedWorkspaces = useRef(false)
          var probeState = useState({ loading: false, data: null, error: null })
          var credState = useState({ tokenOpen: false, passOpen: false, verifying: false, result: null })
          var cred = credState[0]
          var setCred = credState[1]
          var fileInput = useRef(null)
          var collapseState = useState({})
          var collapsedGroups = collapseState[0]
          var setCollapsedGroups = collapseState[1]
          var probeInfo = probeState[0]
          var setProbeInfo = probeState[1]

          useEffect(function () { model.refreshAll() }, [model])
          useEffect(function () {
            if (!loadedWorkspaces.current) {
              loadedWorkspaces.current = true
              if (state.workspaces === null) model.refreshWorkspaces()
            }
          }, [model, state.workspaces])
          useEffect(function () {
            var setupInfo = state.setup
            if (!setupInfo || setupInfo.configured !== true) return undefined
            if (effectiveServerUrl() === '') return undefined
            void refreshProbe()
            return undefined
          }, [state.setup && state.setup.configured, state.setup && state.setup.serverUrlSource,
            state.setup && state.setup.serverUrl, fields.serverUrl])
          useEffect(function () {
            var setupInfo = state.setup
            if (!setupInfo) return
            var envServer = setupInfo.serverUrlSource === 'env' ? String(setupInfo.serverUrl || '') : null
            var envDevice = setupInfo.deviceNameSource === 'env' ? String(setupInfo.deviceName || '') : null
            if (envServer === null && envDevice === null) return
            setFields(function (previous) {
              var next = previous
              if (envServer !== null && previous.serverUrl !== envServer) next = Object.assign({}, next, { serverUrl: envServer })
              if (envDevice !== null && previous.deviceName !== envDevice) next = Object.assign({}, next, { deviceName: envDevice })
              return next
            })
          }, [state.setup && state.setup.serverUrlSource, state.setup && state.setup.serverUrl,
            state.setup && state.setup.deviceNameSource, state.setup && state.setup.deviceName])
          useEffect(function () {
            if (revision !== lastRevision.current) {
              lastRevision.current = revision
              setFields(fieldsFrom(formState && formState.value, state.setup))
              setDirty(false)
            }
          }, [revision])

          function set(key, value) {
            setDirty(true)
            setFields(function (previous) {
              var next = Object.assign({}, previous)
              next[key] = value
              return next
            })
          }

          function toggleSession(sessionId) {
            setDirty(true)
            setFields(function (previous) {
              var list = previous.syncSessionIds.slice()
              var index = list.indexOf(sessionId)
              if (index >= 0) list.splice(index, 1)
              else list.push(sessionId)
              return Object.assign({}, previous, { syncSessionIds: list })
            })
          }

          async function persistFields() {
            if (!form || !formState || formState.status !== 'ready' || !formState.writable) {
              setMessage({ bad: true, text: '设置当前不可写，请稍后再试' })
              return false
            }
            try {
              assertServerUrl(fields.serverUrl)
            } catch (error) {
              setMessage({ bad: true, text: errorText(error) })
              return false
            }
            var authored
            try {
              authored = normalizeAuthoredToolchain(fields.toolchainAuthored)
            } catch (error) {
              setMessage({ bad: true, text: error.message })
              return false
            }
            var toolchainOverrides = cleanToolchainOverrides(fields.toolchainAddedCommands, fields.toolchainRemovedCommands)
            var ops = [
              ...serverLocked ? [] : [{ op: 'set', path: ['serverUrl'], value: String(fields.serverUrl || '').trim() }],

              { op: 'set', path: ['syncSessionIds'], value: fields.syncSessionIds.slice() },
              { op: 'set', path: ['autoSync'], value: fields.autoSync === true },
              { op: 'set', path: ['intervalMs'], value: Math.max(5000, Number(fields.intervalMs) || 60000) },
              { op: 'set', path: ['includeSubagents'], value: fields.includeSubagents === true },
              { op: 'set', path: ['toolchainAddedCommands'], value: toolchainOverrides.added },
              { op: 'set', path: ['toolchainRemovedCommands'], value: toolchainOverrides.removed },
              { op: 'set', path: ['toolchainAuthored'], value: authored },
            ]
            var accepted = await form.mutate(ops, revision)
            if (!accepted) {
              setMessage({ bad: true, text: '设置被宿主拒绝，请检查值后重试' })
              return false
            }
            if (String(token).trim() !== '') {
              var tokenResult = await props.setCredential(CREDENTIAL_REFS.token, String(token).trim())
              if (!tokenResult.ok) throw new Error(tokenResult.message)
              setToken('')
            }
            if (String(passphrase).trim() !== '') {
              var passResult = await props.setCredential(CREDENTIAL_REFS.passphrase, String(passphrase).trim())
              if (!passResult.ok) throw new Error(passResult.message)
              setPassphrase('')
            }
            return true
          }

          async function save() {
            setBusy('save')
            setMessage(null)
            try {
              if (!await persistFields()) return
              await model.refreshAll()
              setDirty(false)
              setMessage({ bad: false, text: '设置已保存' })
              model.toast('设置已保存')
            } catch (error) {
              setMessage({ bad: true, text: errorText(error) })
            } finally {
              setBusy('')
            }
          }

          function updateCred(patch) {
            setCred(function (previous) { return Object.assign({}, previous, patch) })
          }

          async function verifyPass() {
            if (!cred.passOpen) { updateCred({ passOpen: true, result: null }); return }
            var url = effectiveServerUrl()
            var value = String(passphrase || '').trim()
            if (url === '') { setMessage({ bad: true, text: '先填写服务端地址' }); return }
            if (value === '') { setMessage({ bad: true, text: '先输入要验证的口令' }); return }
            updateCred({ verifying: true, result: null })
            try {
              var check = await model.verifyPassphrase(url, String(token).trim(), value)
              var good = check !== null && check !== undefined && check.verified === true
              updateCred({
                verifying: false,
                result: { good: good, text: good ? '口令与云端数据匹配' : ((check && check.message) || '口令与云端数据不匹配') },
              })
            } catch (error) {
              updateCred({ verifying: false, result: { good: false, text: errorText(error) } })
            }
          }

          function setSessionsSelected(list, on) {
            var ids = list.map(function (session) { return session.sessionId })
            setDirty(true)
            setFields(function (previous) {
              var next = previous.syncSessionIds.slice()
              ids.forEach(function (id) {
                var at = next.indexOf(id)
                if (on === true && at < 0) next.push(id)
                if (on === false && at >= 0) next.splice(at, 1)
              })
              return Object.assign({}, previous, { syncSessionIds: next })
            })
          }

          function toggleGroup(path, count) {
            setCollapsedGroups(function (previous) {
              var next = Object.assign({}, previous)
              var current = next[path] !== undefined ? next[path] === true : count > 8
              next[path] = !current
              return next
            })
          }

          function setAllCollapsed(value) {
            var next = {}
            sessionGroups.forEach(function (group) { next[group.path] = value })
            setCollapsedGroups(next)
          }

          function exportConfig() {
            var exportedOverrides = cleanToolchainOverrides(fields.toolchainAddedCommands, fields.toolchainRemovedCommands)
            var payload = {
              format: 'dsh-session-cloudsync/config',
              version: 1,
              exportedAt: new Date().toISOString(),
              config: {
                serverUrl: String(fields.serverUrl || '').trim(),
                syncSessionIds: fields.syncSessionIds.slice(),
                autoSync: fields.autoSync === true,
                intervalMs: Math.max(5000, Number(fields.intervalMs) || 60000),
                includeSubagents: fields.includeSubagents === true,
                toolchainAddedCommands: exportedOverrides.added,
                toolchainRemovedCommands: exportedOverrides.removed,
                toolchainAuthored: normalizeAuthoredToolchain(fields.toolchainAuthored),
              },
            }
            var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
            var url = URL.createObjectURL(blob)
            var anchor = document.createElement('a')
            anchor.href = url
            anchor.download = 'dsh-session-cloudsync-config.json'
            document.body.appendChild(anchor)
            anchor.click()
            anchor.remove()
            setTimeout(function () { URL.revokeObjectURL(url) }, 1000)
            setMessage({ bad: false, text: '已导出配置（不含 token、口令与工作区绑定）' })
          }

          async function importConfig(file) {
            try {
              var parsed = JSON.parse(await file.text())
              if (!parsed || typeof parsed !== 'object') throw new Error('文件不是配置对象')
              if (parsed.format !== 'dsh-session-cloudsync/config' || parsed.version !== 1) {
                throw new Error('不是本插件的配置文件（format/version 不匹配）')
              }
              var config = parsed.config
              if (!config || typeof config !== 'object') throw new Error('配置缺少 config 字段')
              var next = Object.assign({}, fields)
              var notes = []
              if (typeof config.serverUrl === 'string' && config.serverUrl.trim() !== '') {
                if (serverLocked) notes.push('服务端地址由环境变量锁定，未导入')
                else next.serverUrl = config.serverUrl.trim()
              }
              next.syncSessionIds = Array.isArray(config.syncSessionIds)
                ? config.syncSessionIds.filter(function (id) { return typeof id === 'string' })
                : next.syncSessionIds
              if (typeof config.autoSync === 'boolean') next.autoSync = config.autoSync
              var interval = Number(config.intervalMs)
              if (Number.isFinite(interval) && interval > 0) next.intervalMs = Math.min(86400000, Math.max(5000, interval))
              if (typeof config.includeSubagents === 'boolean') next.includeSubagents = config.includeSubagents
              try {
                if (Array.isArray(config.toolchainAddedCommands) || Array.isArray(config.toolchainRemovedCommands)) {
                  var importedOverrides = cleanToolchainOverrides(config.toolchainAddedCommands, config.toolchainRemovedCommands)
                  next.toolchainAddedCommands = importedOverrides.added
                  next.toolchainRemovedCommands = importedOverrides.removed
                } else if (Array.isArray(config.toolchainCommands)) {
                  var legacyOverrides = toolchainOverridesFromLegacy(config.toolchainCommands)
                  next.toolchainAddedCommands = legacyOverrides.added
                  next.toolchainRemovedCommands = legacyOverrides.removed
                }
                if (Array.isArray(config.toolchainAuthored)) next.toolchainAuthored = normalizeAuthoredToolchain(config.toolchainAuthored)
              } catch (error) {
                throw new Error('工具链配置不合法：' + error.message)
              }
              setFields(next)
              setDirty(true)
              setMessage({ bad: false, text: '配置已载入，请确认后点「保存配置」' + (notes.length > 0 ? '；' + notes.join('；') : '') })
            } catch (error) {
              setMessage({ bad: true, text: '导入失败：' + errorText(error) })
            }
          }

          /** 环境变量锁定地址时以宿主生效值为准，其余情况用当前输入。 */
          function effectiveServerUrl() {
            var setupInfo = state.setup
            if (setupInfo && setupInfo.serverUrlSource === 'env') return String(setupInfo.serverUrl || '').trim()
            return String(fields.serverUrl || '').trim()
          }

          /** 用当前地址 + 已保存的 token 探测一次服务端，刷新状态卡。 */
          async function refreshProbe() {
            var serverUrl = effectiveServerUrl()
            if (serverUrl === '') return
            setProbeInfo({ loading: true, data: null, error: null })
            try {
              var result = await model.probe(serverUrl, '')
              if (result && result.ok === true) {
                setProbeInfo({ loading: false, data: result.probe, error: null })
              } else {
                setProbeInfo({ loading: false, data: null, error: (result && result.message) || '探测失败' })
              }
            } catch (error) {
              setProbeInfo({ loading: false, data: null, error: errorText(error) })
            }
          }

          async function test() {
            var serverUrl = effectiveServerUrl()
            if (serverUrl === '') {
              setMessage({ bad: true, text: '先填写服务端地址' })
              return
            }
            setBusy('test')
            setMessage(null)
            try {
              // 只测当前输入的服务端地址：不落盘，也不等配置热更新。
              var result = await model.probe(serverUrl, '')
              if (result && result.ok === true) {
                setProbeInfo({ loading: false, data: result.probe, error: null })
                setMessage({ bad: false, text: '服务端可达' })
                model.toast('服务端可达')
              } else {
                setProbeInfo({ loading: false, data: null, error: (result && result.message) || '连接失败' })
                setMessage({ bad: true, text: (result && result.message) || '连接失败' })
              }
            } catch (error) {
              setMessage({ bad: true, text: errorText(error) })
            } finally {
              setBusy('')
            }
          }

          async function syncNow() {
            setBusy('sync')
            setMessage(null)
            try {
              var result = await model.syncNow()
              if (!result || result.ok !== true) {
                setMessage({ bad: true, text: (result && (result.message || result.code)) || '同步未执行' })
                return
              }
              setMessage({ bad: false, text: '已触发同步' })
              model.toast('已触发同步')
            } catch (error) {
              setMessage({ bad: true, text: errorText(error) })
            } finally {
              setBusy('')
            }
          }

          if (!form || !formState) {
            return h('div', { className: 'dssync dssync-page' },
              h('div', { className: 'dssync-note' }, '设置暂不可用。'))
          }
          if (props.view === 'summary') {
            var setup = state.setup
            var summarySessions = state.workspaces && Array.isArray(state.workspaces.sessions) ? state.workspaces.sessions : []
            var selectedIds = fields.syncSessionIds || []
            var selected = summarySessions.filter(function (session) { return selectedIds.indexOf(session.sessionId) >= 0 }).length
            return h('span', null, '自部署同步 · ' + (setup && setup.configured ? '已配置' : '未配置') + ' · ' + selected + ' 个根会话')
          }

          var workspaces = state.workspaces
          var candidates = workspaces ? workspaces.workspaces : []
          var sessions = workspaces && Array.isArray(workspaces.sessions) ? workspaces.sessions : []
          var selectedIds = fields.syncSessionIds || []
          var includedCount = sessions.filter(function (session) { return selectedIds.indexOf(session.sessionId) >= 0 }).length
          var sessionGroups = candidates.filter(function (item) {
            return sessions.some(function (session) { return session.workspacePath === item.path })
          })
          var setupInfo = state.setup
          var tokenConfigured = setupInfo ? setupInfo.hasToken : false
          var passConfigured = setupInfo ? setupInfo.hasPassphrase : false
          var disabled = busy !== '' || formState.status !== 'ready' || !formState.writable
          var probeData = probeInfo.data
          var probeError = probeInfo.error
          var dotClass = probeInfo.loading ? 'warn' : probeData !== null ? 'ok' : probeError !== null ? 'bad' : ''
          var connStatusText = probeInfo.loading ? '检测中…' : probeData !== null ? '已连接' : probeError !== null ? '不可用' : '未检测'
          var adminBase = effectiveServerUrl().replace(/\/+$/u, '')
          var adminUrl = /^https?:\/\//iu.test(adminBase) ? adminBase + '/admin' : null
          var connStatus = h('span', { className: 'dssync-savebar-state' },
            h('i', { className: 'dssync-dot ' + dotClass }), h('span', null, connStatusText))
          var serverLocked = setupInfo !== null && setupInfo.serverUrlSource === 'env'
          var deviceLocked = setupInfo !== null && setupInfo.deviceNameSource === 'env'
          var tokenLocked = setupInfo !== null && setupInfo.tokenSource === 'env'
          var passLocked = setupInfo !== null && setupInfo.passphraseSource === 'env'
          var savebar = h('div', { className: 'dssync-savebar' },
            h('span', { className: 'dssync-savebar-state' },
              h('i', { className: 'dssync-dot ' + (dirty ? 'warn' : 'ok') }),
              h('span', { className: dirty ? 'dirty' : 'clean' },
                busy === 'save' ? '正在保存…' : dirty ? '有未保存修改' : '非敏感配置已保存')),
            h('span', { className: 'spacer' }),
            h('button', {
              className: 'dssync-pill', type: 'button', disabled: disabled,
              onClick: function () { if (fileInput.current) fileInput.current.click() },
            }, '导入配置'),
            h('button', {
              className: 'dssync-pill', type: 'button', disabled: disabled,
              onClick: exportConfig,
            }, '导出配置'),
            h('button', {
              className: 'dssync-pill', type: 'button',
              onClick: function () { forceOnboarding(); location.reload() },
            }, '重新运行引导'),
            h('button', {
              className: 'dssync-pill primary', type: 'button',
              disabled: disabled || busy === 'save' || !dirty,
              onClick: save,
            }, busy === 'save' ? '保存中…' : '保存配置'))

          return h('div', { className: 'dssync dssync-page' },
            h('input', {
              ref: fileInput, type: 'file', accept: '.json,application/json', style: { display: 'none' },
              onChange: function (event) {
                var file = event.target.files && event.target.files[0]
                if (file) void importConfig(file)
                event.target.value = ''
              },
            }),
            savebar,
            h('section', { className: 'dssync-sec' },
              h(SectionHead, { icon: 'plug', title: '连接', sub: '自部署服务端', right: connStatus }),
              h('div', { className: 'dssync-conncard' },
                h('div', { className: 'dssync-connhead' },
                  h('i', { className: 'dssync-dot ' + dotClass }),
                  h('b', null, connStatusText),
                  probeData && probeData.server
                    ? h('span', { className: 'dssync-note' }, 'v' + probeData.server.version + ' · 协议 v' + probeData.server.protocolVersion)
                    : null,
                  h('span', { className: 'spacer' }),
                  h('button', { className: 'dssync-pill', type: 'button', disabled: probeInfo.loading, onClick: refreshProbe }, probeInfo.loading ? '检测中…' : '重新检测'),
                  adminUrl !== null
                    ? h('a', { className: 'dssync-pill', href: adminUrl, target: '_blank', rel: 'noreferrer' }, '管理台')
                    : null),
                h('div', { className: 'dssync-connbody' },
                  h('div', { className: 'dssync-kv' }, h('span', null, '地址'), h('b', null, fields.serverUrl || '未填写')),
                  h('div', { className: 'dssync-kv' }, h('span', null, '设备'), h('b', null, (setupInfo && setupInfo.deviceName) || '未命名')),
                  probeData && probeData.counts
                    ? h('div', { className: 'dssync-kv' }, h('span', null, '远端'), h('b', null, probeData.counts.workspaces + ' 个工作区 · ' + probeData.counts.sessions + ' 个会话'))
                    : null,
                  probeData && probeData.server
                    ? h('div', { className: 'dssync-kv' }, h('span', null, '配额'),
                      h('b', null, fmtBytes(probeData.server.usedBytes) + ' / ' + fmtBytes(probeData.server.quotaBytes)),
                      h('div', { className: 'dssync-quota' },
                        h('i', { style: { width: Math.min(100, Math.round(probeData.server.usedBytes / Math.max(1, probeData.server.quotaBytes) * 100)) + '%' } })))
                    : null),
                probeError !== null ? h('div', { className: 'dssync-note bad' }, probeError) : null),
              h(Field, { id: 'dssync-server', label: '服务端地址', hint: serverLocked ? '由环境变量设置，设置页不可修改。' : '修改后点“测试连接”或保存配置。' },
                h('input', {
                  id: 'dssync-server', value: fields.serverUrl, spellCheck: false,
                  disabled: serverLocked,
                  placeholder: 'http://127.0.0.1:8787',
                  onChange: function (event) { set('serverUrl', event.target.value) },
                })),
              h('div', { className: 'dssync-btnrow' },
                h('button', { className: 'dssync-pill', type: 'button', disabled: disabled || busy === 'test', onClick: test }, busy === 'test' ? '测试中…' : '测试连接'),
                h('span', { className: 'spacer' }),
                setupInfo && setupInfo.configured ? h('span', { className: 'dssync-note' }, '已配置') : h('span', { className: 'dssync-note warn' }, setupInfo && setupInfo.reason ? setupInfo.reason : '尚未配置'))),

            h('section', { className: 'dssync-sec' },
              h(SectionHead, { icon: 'key', title: '凭据', sub: '保存到 DSH 凭据库，不写进普通配置' }),
              h('div', { className: 'dssync-credrow' },
                h('div', { className: 'dssync-rowtext' },
                  h('b', null, '设备 token'),
                  h('span', null, tokenLocked ? '由环境变量设置' : tokenConfigured ? '已保存在凭据库' : '由服务端管理台或 CLI 签发')),
                h('span', { className: 'dssync-chip ' + (tokenConfigured ? 'ok' : 'warn') }, tokenConfigured ? '已配置' : '未配置'),
                h('button', { className: 'dssync-pill', type: 'button', disabled: disabled || tokenLocked, onClick: function () { updateCred({ tokenOpen: !cred.tokenOpen }) } }, cred.tokenOpen ? '收起' : '更换'),
                h('button', { className: 'dssync-pill', type: 'button', disabled: probeInfo.loading || !tokenConfigured, onClick: refreshProbe }, probeInfo.loading ? '验证中…' : '验证')),
              cred.tokenOpen
                ? h(Field, { id: 'dssync-token', label: '新的设备 token', hint: '保存后生效；留空保持不变。' },
                  h('input', {
                    id: 'dssync-token', type: 'password', value: token, autoComplete: 'off',
                    disabled: tokenLocked, placeholder: '粘贴 token',
                    onChange: function (event) { setDirty(true); setToken(event.target.value) },
                  }))
                : null,
              h('div', { className: 'dssync-credrow' },
                h('div', { className: 'dssync-rowtext' },
                  h('b', null, '同步口令'),
                  h('span', null, passLocked ? '由环境变量设置' : passConfigured ? '已保存在凭据库' : '用于派生端到端加密密钥')),
                h('span', { className: 'dssync-chip ' + (passConfigured ? 'ok' : 'warn') }, passConfigured ? '已配置' : '未配置'),
                h('button', { className: 'dssync-pill', type: 'button', disabled: disabled || passLocked, onClick: function () { updateCred({ passOpen: !cred.passOpen, result: null }) } }, cred.passOpen ? '收起' : '更换'),
                h('button', { className: 'dssync-pill', type: 'button', disabled: disabled || cred.verifying, onClick: verifyPass }, cred.verifying ? '验证中…' : '验证口令')),
              cred.passOpen
                ? h(Field, { id: 'dssync-pass', label: '同步口令', hint: '要与云端其它设备一致；保存后生效。' },
                  h('input', {
                    id: 'dssync-pass', type: 'password', value: passphrase, autoComplete: 'new-password',
                    disabled: passLocked, placeholder: passConfigured ? '已配置；留空保持不变' : '设置同步口令',
                    onChange: function (event) { setDirty(true); setPassphrase(event.target.value) },
                  }))
                : null,
              cred.result
                ? h('div', { className: 'dssync-note' + (cred.result.good ? '' : ' bad') }, cred.result.text)
                : null,
              h('div', { className: 'dssync-note' }, '同步口令必须与其它设备一致；加解密参数还取决于服务端地址，建议各设备填写同一个规范地址（如 http://127.0.0.1:8787），不要混用 localhost/127.0.0.1 或省略 //。口令或地址不同都会导致加解密参数不符、无法解密。'),
              h('div', { className: 'dssync-note' }, '口令丢失后，云端内容无法解密。凭据引用：' + CREDENTIAL_REFS.token + ' / ' + CREDENTIAL_REFS.passphrase)),
            h('section', { className: 'dssync-sec' },
              h(SectionHead, {
                icon: 'upload', title: '上传范围', sub: '仅本地根会话；拉取由工作区绑定决定',
                right: h('div', { className: 'dssync-actions' },
                  h('span', null, includedCount + ' / ' + sessions.length + ' 个根会话'),
                  h('button', { className: 'dssync-mini', type: 'button', onClick: function () { setAllCollapsed(true) } }, '全部折叠'),
                  h('button', { className: 'dssync-mini', type: 'button', onClick: function () { setAllCollapsed(false) } }, '全部展开')),
              }),
              h('div', { className: 'dssync-btnrow' },
                h('button', {
                  className: 'dssync-pill', type: 'button', disabled: disabled || sessions.length === 0,
                  onClick: function () {
                    set('syncSessionIds', includedCount === sessions.length ? [] : sessions.map(function (session) { return session.sessionId }))
                  },
                }, includedCount === sessions.length && sessions.length > 0 ? '清空会话' : '全选会话'),
                h('span', { className: 'spacer' }),
                workspaces === null ? h('span', { className: 'dssync-note' }, '读取会话…') : null),
              sessions.length === 0 && workspaces !== null
                ? h('div', { className: 'dssync-mapempty' },
                  h('span', { className: 'dssync-rowicon' }, sectionIcon('upload')),
                  h('b', null, '还没有可同步的根会话'),
                  h('div', { className: 'dssync-note' }, '在 DSH 里新建会话后，这里会出现可勾选的根会话。'))
                : h('div', { className: 'dssync-sessionlist' }, sessionGroups.map(function (workspace) {
                  var workspaceSessions = sessions.filter(function (session) { return session.workspacePath === workspace.path })
                  var workspaceSelected = workspaceSessions.filter(function (session) { return selectedIds.indexOf(session.sessionId) >= 0 }).length
                  var isCollapsed = collapsedGroups[workspace.path] !== undefined
                    ? collapsedGroups[workspace.path] === true
                    : workspaceSessions.length > 8
                  return h('div', { className: 'dssync-sessiongroup', key: workspace.path },
                    h('div', {
                      className: 'dssync-sessiongroup-head',
                      onClick: function () { toggleGroup(workspace.path, workspaceSessions.length) },
                    },
                      h(TriToggle, {
                        state: workspaceSelected === 0 ? 'none' : workspaceSelected === workspaceSessions.length ? 'all' : 'some',
                        label: '选择 ' + (workspace.title || workspace.path),
                        onClick: function () { setSessionsSelected(workspaceSessions, workspaceSelected !== workspaceSessions.length) },
                      }),
                      h('b', null, workspace.title || workspace.path),
                      h('span', null, workspace.path),
                      h('span', null, workspaceSelected + ' / ' + workspaceSessions.length),
                      h('button', {
                        className: 'dssync-chev' + (isCollapsed ? ' closed' : ''), type: 'button',
                        'aria-label': isCollapsed ? '展开' : '折叠',
                        onClick: function (event) { event.stopPropagation(); toggleGroup(workspace.path, workspaceSessions.length) },
                      }, '▾')),
                    isCollapsed ? null : workspaceSessions.map(function (session) {
                      var checked = selectedIds.indexOf(session.sessionId) >= 0
                      return h('label', { className: 'dssync-session' + (checked ? '' : ' off'), key: session.sessionId },
                        h('input', { type: 'checkbox', checked: checked, onChange: function () { toggleSession(session.sessionId) } }),
                        h('span', { className: 'dssync-session-check' }, '✓'),
                        h('span', { className: 'dssync-session-main' },
                          h('b', { title: session.sessionId }, displaySessionTitle(props.titleOf, session.sessionId)),
                          h('span', null, shortDisplaySessionId(session.sessionId) + ' · ' + new Date(session.createdAt).toLocaleString())),
                        h('span', { className: 'dssync-session-meta' },
                          h('span', null, session.subagentSessions + ' 个子代理'),
                          h('span', { className: 'dssync-session-status' + (checked ? '' : ' off') }, checked ? '同步' : '未选中')))
                    }))
                })),
              h('div', { className: 'dssync-note' }, '默认不选中任何会话；勾选只决定本机上传，不决定拉取。绑定工作区后会自动拉取该工作区的远端会话，取消勾选不会删除远端历史。')),
            h('section', { className: 'dssync-sec' },
              h(SectionHead, { icon: 'map', title: '工作区映射', sub: '一次性绑定，不能改绑', right: h('button', {
                className: 'dssync-pill', type: 'button',
                disabled: workspaces === null,
                onClick: function () { model.refreshWorkspaces() },
              }, '刷新') }),
              h('div', { className: 'dssync-note' },
                '左侧本机工作区，右侧远端 workspaceKey；只有绑定或本机身份一致的会话才会落到本机。'),
              h(WorkspaceMappingPanel, {
                model: model,
                workspaces: workspaces,
                onRetry: function () { model.refreshWorkspaces() },
              })),

            h(PluginVersionsPanel, null),

            h('section', { className: 'dssync-sec' },
              h(SectionHead, { icon: 'sliders', title: '同步行为', sub: '自动同步与子代理闭包', right: h('span', null, '自动同步 ' + (fields.autoSync ? '开' : '关') + ' · ' + Math.round((Number(fields.intervalMs) || 60000) / 1000) + 's') }),
              h('div', { className: 'dssync-row' },
                h('span', { className: 'dssync-rowicon' }, sectionIcon('refresh')),
                h('div', { className: 'dssync-rowtext' },
                  h('b', null, '自动同步'),
                  h('span', null, '按间隔在后台推送并拉取')),
                h(Switch, { checked: fields.autoSync, disabled: disabled, label: '自动同步', onChange: function (value) { set('autoSync', value) } })),
              h('div', { className: 'dssync-row' },
                h('span', { className: 'dssync-rowicon' }, sectionIcon('gauge')),
                h('div', { className: 'dssync-rowtext' },
                  h('b', null, '同步间隔'),
                  h('span', null, '自动同步开启时生效')),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                h('input', {
                  type: 'number', min: 5, max: 86400, step: 5,
                  value: String(Math.round((Number(fields.intervalMs) || 60000) / 1000)),
                  disabled: disabled || !fields.autoSync,
                  onChange: function (event) { set('intervalMs', Math.max(0, Number(event.target.value) || 0) * 1000) },
                  style: { width: 96, height: 30, border: '1px solid var(--dssync-line-strong)', borderRadius: 8, background: 'transparent', color: 'inherit', padding: '0 8px' },
                }),
                h('span', { className: 'dssync-note' }, '秒'),
                [10, 30, 60, 300].map(function (seconds) {
                  return h('button', {
                    key: seconds, type: 'button', className: 'dssync-mini',
                    disabled: disabled || !fields.autoSync,
                    onClick: function () { set('intervalMs', seconds * 1000) },
                  }, seconds < 60 ? seconds + 's' : (seconds / 60) + 'm')
                }))),
              h('div', { className: 'dssync-row' },
                h('span', { className: 'dssync-rowicon' }, sectionIcon('link')),
                h('div', { className: 'dssync-rowtext' },
                  h('b', null, '同步子代理会话'),
                  h('span', null, '随根会话一起同步全部后代；关闭后只同步根会话')),
                h(Switch, { checked: fields.includeSubagents, disabled: disabled, label: '同步子代理会话', onChange: function (value) { set('includeSubagents', value) } }))),

            h(ToolchainSection, { fields: fields, set: set, disabled: disabled }),

            h(PerfPanel, { model: model }),

            h('div', { className: 'dssync-note' }, '导入/导出只包含非敏感配置（服务端地址、上传范围、同步行为），不含 token、同步口令与工作区绑定；换机后仍需重新填写凭据。'),
            h('div', { className: 'dssync-btnrow' },
              h('button', { className: 'dssync-pill', type: 'button', disabled: disabled || busy === 'sync', onClick: syncNow }, busy === 'sync' ? '同步中…' : '立即同步'),
              h('span', { className: 'spacer' }),
              message ? h('span', { className: 'dssync-note' + (message.bad ? ' bad' : '') }, message.text) : null),
            h(Toast, { model: model }))
        }

        return {
          SyncSettingsPage: SyncSettingsPage,
        }
      },
    }
  },
})
