// dsh-session-cloudsync 浏览器分块：首启向导与协议面板。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.onboarding.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h
        var useEffect = _runtime.useEffect
        var useRef = _runtime.useRef
        var useState = _runtime.useState
        var _helpers = imports.helpers
        var AGREEMENT_DOC_BASE = _helpers.AGREEMENT_DOC_BASE
        var assertServerUrl = _helpers.assertServerUrl
        var clearOnboardingForce = _helpers.clearOnboardingForce
        var clearOnboardProgress = _helpers.clearOnboardProgress
        var CREDENTIAL_REFS = _helpers.CREDENTIAL_REFS
        var dismissed = _helpers.dismissed
        var displaySessionTitle = _helpers.displaySessionTitle
        var errorText = _helpers.errorText
        var fmtBytes = _helpers.fmtBytes
        var onboardingForced = _helpers.onboardingForced
        var readAcceptedAgreement = _helpers.readAcceptedAgreement
        var readOnboardProgress = _helpers.readOnboardProgress
        var saveAcceptedAgreement = _helpers.saveAcceptedAgreement
        var saveOnboardProgress = _helpers.saveOnboardProgress
        var setDismissed = _helpers.setDismissed
        var shieldIcon = _helpers.shieldIcon
        var shortDisplaySessionId = _helpers.shortDisplaySessionId
        var _model = imports.model
        var useModel = _model.useModel
        var _ui = imports.ui
        var Field = _ui.Field
        var Toast = _ui.Toast
        var _workspace = imports.workspace
        var WorkspaceMappingPanel = _workspace.WorkspaceMappingPanel

        /** 协议里的轻量内联格式：粗体、代码、链接。 */
        function agreementInline(text) {
          var parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g)
          return parts.map(function (part, index) {
            if (part === '') return null
            if (part.slice(0, 2) === '**' && part.slice(-2) === '**') {
              return h('strong', { key: index }, part.slice(2, -2))
            }
            if (part.charAt(0) === '`' && part.charAt(part.length - 1) === '`') {
              return h('code', { key: index }, part.slice(1, -1))
            }
            var link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part)
            if (link) {
              var href = link[2]
              if (!/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(href)) {
                try { href = new URL(href, AGREEMENT_DOC_BASE).toString() } catch (ignored) { /* 保留原文 */ }
              }
              return h('a', { key: index, href: href, target: '_blank', rel: 'noreferrer' }, link[1])
            }
            return part
          }).filter(function (part) { return part !== null })
        }

        /** 只覆盖使用协议用到的 Markdown 子集，避免引入渲染依赖。 */
        function AgreementContent(props) {
          var lines = String(props.markdown || '').split('\n')
          var blocks = []
          var paragraph = []
          var list = []
          var code = []
          var inCode = false

          function flushParagraph() {
            if (paragraph.length === 0) return
            blocks.push(h('p', { key: 'agreement-p-' + blocks.length }, agreementInline(paragraph.join(' '))))
            paragraph = []
          }
          function flushList() {
            if (list.length === 0) return
            blocks.push(h('ul', { key: 'agreement-ul-' + blocks.length }, list.map(function (item, index) {
              return h('li', { key: index }, agreementInline(item))
            })))
            list = []
          }
          function flushCode() {
            if (code.length === 0) return
            blocks.push(h('pre', { key: 'agreement-pre-' + blocks.length }, code.join('\n')))
            code = []
          }

          lines.forEach(function (raw) {
            var line = String(raw)
            if (line.trim().indexOf('```') === 0) {
              if (inCode) { flushCode(); inCode = false } else { flushParagraph(); flushList(); inCode = true }
              return
            }
            if (inCode) { code.push(line); return }
            var trimmed = line.trim()
            if (trimmed === '') { flushParagraph(); flushList(); return }
            var heading = /^(#{1,4})\s+(.*)$/.exec(trimmed)
            if (heading) {
              flushParagraph(); flushList()
              var level = heading[1].length
              blocks.push(h(level <= 2 ? 'h3' : 'h4', { key: 'agreement-h-' + blocks.length }, agreementInline(heading[2])))
              return
            }
            if (/^>\s?/.test(trimmed)) {
              flushParagraph(); flushList()
              blocks.push(h('blockquote', { key: 'agreement-q-' + blocks.length }, agreementInline(trimmed.replace(/^>\s?/, ''))))
              return
            }
            var item = /^[-*]\s+(.*)$/.exec(trimmed)
            if (item) { flushParagraph(); list.push(item[1]); return }
            if (list.length > 0 && /^\s+/.test(line)) {
              list[list.length - 1] += ' ' + trimmed
              return
            }
            flushList()
            paragraph.push(trimmed)
          })
          flushParagraph(); flushList(); flushCode()
          return h('div', { className: 'dssync-agreement' }, blocks)
        }

        function AgreementPanel(props) {
          if (!props.agreement) {
            return h('div', { className: 'dssync-note warn' }, props.error || '正在读取使用须知…')
          }
          var version = props.agreement.version || String(props.agreement.hash || '').slice(0, 12)
          return h('div', { className: 'dssync-agreement-wrap' },
            h('div', { className: 'dssync-note' }, '生效日期 ' + version + ' · 内容版本 ' + String(props.agreement.hash || '').slice(0, 12)),
            h(AgreementContent, { markdown: props.agreement.markdown }))
        }

        function AgreementUpdateDialog(props) {
          return h('div', { className: 'dssync dssync-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '使用须知已更新' },
            h('div', { className: 'dssync-wizard' },
              h('div', { className: 'dssync-wizard-head' },
                h('div', { className: 'dssync-wizard-icon' }, shieldIcon()),
                h('div', null, h('h2', null, '使用须知已更新'), h('p', null, '开始同步前，请重新阅读并确认当前版本。')),
                h('button', { className: 'dssync-close', type: 'button', 'aria-label': '稍后', onClick: props.onLater }, '×')),
              h('div', { className: 'dssync-wizard-body' }, h(AgreementPanel, { agreement: props.agreement })),
              h('div', { className: 'dssync-wizard-foot' },
                h('button', { className: 'dssync-pill', type: 'button', onClick: props.onLater }, '稍后'),
                h('span', { className: 'spacer' }),
                h('button', { className: 'dssync-pill primary', type: 'button', onClick: props.onAccept }, '我已阅读并同意'))))
        }

        function Onboarding(props) {
          var model = props.model
          var state = useModel(model)
          var setup = state.setup
          var restored = useRef(readOnboardProgress())
          var start = restored.current || {}
          var startStep = Number.isSafeInteger(start.step) && start.step >= 0 && start.step <= 1 ? start.step : 0
          var stepState = useState(startStep)
          var step = stepState[0]
          var setStep = stepState[1]
          var personaState = useState(start.persona === 'upload' || start.persona === 'adopt' ? start.persona : null)
          var persona = personaState[0]
          var setPersona = personaState[1]
          var serverUrlState = useState(typeof start.serverUrl === 'string' ? start.serverUrl : '')
          var serverUrl = serverUrlState[0]
          var setServerUrl = serverUrlState[1]
          var tokenState = useState('')
          var token = tokenState[0]
          var setToken = tokenState[1]
          var passState = useState('')
          var passphrase = passState[0]
          var setPassphrase = passState[1]
          var passConfirmState = useState('')
          var passConfirm = passConfirmState[0]
          var setPassConfirm = passConfirmState[1]
          var probeState = useState(null)
          var probe = probeState[0]
          var setProbe = probeState[1]
          var selectedState = useState(function () {
            return Array.isArray(setup && setup.syncSessionIds) ? setup.syncSessionIds.slice() : []
          })
          var selectedIds = selectedState[0]
          var setSelectedIds = selectedState[1]
          var hiddenState = useState(dismissed)
          var hidden = hiddenState[0]
          var setHidden = hiddenState[1]
          var forcedState = useState(onboardingForced)
          var forced = forcedState[0]
          var activeState = useState(false)
          var active = activeState[0]
          var setActive = activeState[1]
          var busyState = useState('')
          var busy = busyState[0]
          var setBusy = busyState[1]
          var messageState = useState(null)
          var message = messageState[0]
          var setMessage = messageState[1]
          var agreementState = useState(null)
          var agreement = agreementState[0]
          var setAgreement = agreementState[1]
          var agreementErrorState = useState(null)
          var agreementError = agreementErrorState[0]
          var setAgreementError = agreementErrorState[1]
          var acceptedState = useState(readAcceptedAgreement)
          var accepted = acceptedState[0]
          var setAccepted = acceptedState[1]
          var agreedState = useState(false)
          var agreed = agreedState[0]
          var setAgreed = agreedState[1]
          var updateDismissedState = useState(false)
          var updateDismissed = updateDismissedState[0]
          var setUpdateDismissed = updateDismissedState[1]
          var mappingRefreshed = useRef(false)

          useEffect(function () { model.refreshAll() }, [model])
          useEffect(function () {
            var live = true
            model.agreement().then(function (value) {
              if (live) setAgreement(value)
            }, function (error) {
              if (live) setAgreementError(errorText(error))
            })
            return function () { live = false }
          }, [model])
          useEffect(function () {
            if (setup === null) return
            // 一旦以“未配置”姿态打开，后续步骤保存让 setup 变成已配置时也不能
            // 把向导抽掉；只有首次加载就是已配置才不显示。
            setActive(function (previous) { return previous || forced || !setup.configured })
          }, [setup && setup.configured])
          useEffect(function () {
            if (setup && setup.configured) setDismissed()
          }, [setup && setup.configured])
          useEffect(function () {
            if (!active) return
            saveOnboardProgress({ step: Math.min(step, 1), persona: persona, serverUrl: serverUrl })
          }, [active, step, persona, serverUrl])

          if (setup === null) return null
          if (!active) {
            if (updateDismissed || agreement === null || accepted === agreement.hash) return null
            return h(AgreementUpdateDialog, {
              agreement: agreement,
              onAccept: acceptAgreement,
              onLater: function () { setUpdateDismissed(true) },
            })
          }
          if (hidden) return null

          function choosePersona(value) {
            setPersona(value)
            setStep(1)
            setMessage(null)
          }

          function toggleSession(sessionId) {
            setSelectedIds(function (previous) {
              var list = previous.slice()
              var index = list.indexOf(sessionId)
              if (index >= 0) list.splice(index, 1)
              else list.push(sessionId)
              return list
            })
          }

          function acceptAgreement() {
            if (!agreement || !agreement.hash) return
            saveAcceptedAgreement(agreement.hash)
            setAccepted(agreement.hash)
            setAgreed(true)
          }

          function close() {
            setDismissed()
            setHidden(true)
            clearOnboardProgress()
            clearOnboardingForce()
          }

          async function connect() {
            var url = String(serverUrl || '').trim()
            if (url === '') {
              setMessage({ bad: true, text: '先填写服务端地址' })
              return
            }
            try { assertServerUrl(url) } catch (error) { setMessage({ bad: true, text: errorText(error) }); return }
            if (String(token).trim() === '') {
              setMessage({ bad: true, text: '先填写设备 token' })
              return
            }
            setBusy('probe')
            setMessage(null)
            try {
              var result = await model.probe(url, String(token).trim())
              if (!result || result.ok !== true) {
                setMessage({ bad: true, text: (result && result.message) || '连接失败' })
                return
              }
              if (!result.probe || !result.probe.me || result.probe.me.role !== 'device') {
                setMessage({ bad: true, text: '这是管理 token，不是设备 token；请在管理台签发一个设备 token。' })
                return
              }
              setProbe(result.probe)
              setStep(2)
            } catch (error) {
              setMessage({ bad: true, text: errorText(error) })
            } finally {
              setBusy('')
            }
          }

          async function confirmDevice() {
            if (probe === null) return
            setBusy('save')
            setMessage(null)
            try {
              var label = probe.me && probe.me.device ? String(probe.me.device.label || '') : ''
              var ops = [
                { op: 'set', path: ['serverUrl'], value: String(serverUrl).trim() },
                ...label === '' ? [] : [{ op: 'set', path: ['deviceName'], value: label }],
              ]
              var acceptedOps = await props.writeSettings(ops)
              if (!acceptedOps.ok) throw new Error(acceptedOps.message)
              var saved = await props.setCredential(CREDENTIAL_REFS.token, String(token).trim())
              if (!saved.ok) throw new Error(saved.message)
              await model.refreshSetup()
              setStep(3)
            } catch (error) {
              setMessage({ bad: true, text: errorText(error) })
            } finally {
              setBusy('')
            }
          }

          async function confirmPassphrase() {
            if (String(passphrase).trim() === '') {
              setMessage({ bad: true, text: '同步口令不能为空' })
              return
            }
            if (persona === 'upload' && passphrase !== passConfirm) {
              setMessage({ bad: true, text: '两次输入的口令不一致' })
              return
            }
            setBusy('pass')
            setMessage(null)
            try {
              if (persona === 'adopt') {
                var check = await model.verifyPassphrase(String(serverUrl).trim(), String(token).trim(), passphrase)
                if (!check || check.ok !== true) {
                  setMessage({ bad: true, text: (check && check.message) || '口令验证失败' })
                  return
                }
                if (check.verified !== true) {
                  setMessage({ bad: true, text: check.message || '云端还没有可验证的数据，请确认口令后继续' })
                  return
                }
              }
              var saved = await props.setCredential(CREDENTIAL_REFS.passphrase, passphrase)
              if (!saved.ok) throw new Error(saved.message)
              await model.refreshSetup()
              setPassphrase('')
              setPassConfirm('')
              setStep(4)
            } catch (error) {
              setMessage({ bad: true, text: errorText(error) })
            } finally {
              setBusy('')
            }
          }

          async function saveSelection() {
            var result = await props.writeSettings([
              { op: 'set', path: ['syncSessionIds'], value: selectedIds.slice() },
            ])
            if (!result.ok) throw new Error(result.message)
          }

          async function next() {
            setMessage(null)
            if (step === 1) {
              await connect()
              return
            }
            if (step === 2) {
              await confirmDevice()
              return
            }
            if (step === 3) {
              await confirmPassphrase()
              return
            }
            if (step === 4) {
              if (persona !== 'upload') {
                setStep(5)
                return
              }
              setBusy('save')
              try {
                await saveSelection()
                setStep(5)
              } catch (error) {
                setMessage({ bad: true, text: errorText(error) })
              } finally {
                setBusy('')
              }
              return
            }
            if (step === 5) {
              if (!agreement || !agreement.hash) {
                setMessage({ bad: true, text: agreementError || '使用须知尚未加载，请稍后重试' })
                return
              }
              if (!agreed) {
                setMessage({ bad: true, text: '请先阅读并勾选同意使用协议' })
                return
              }
              acceptAgreement()
              setStep(6)
              return
            }
            setBusy('finish')
            try {
              var result = await model.syncNow()
              if (!result || result.ok !== true) {
                setMessage({ bad: true, text: (result && (result.message || result.code)) || '同步未执行' })
                return
              }
              clearOnboardProgress()
              clearOnboardingForce()
              close()
              model.toast('同步已启动')
            } catch (error) {
              setMessage({ bad: true, text: errorText(error) })
            } finally {
              setBusy('')
            }
          }

          function back() {
            setMessage(null)
            setStep(step - 1)
          }

          var workspaces = state.workspaces
          var candidates = workspaces ? workspaces.workspaces : []
          var sessions = workspaces && Array.isArray(workspaces.sessions) ? workspaces.sessions : []
          var includedCount = sessions.filter(function (session) { return selectedIds.indexOf(session.sessionId) >= 0 }).length
          var labels = persona === 'adopt'
            ? ['场景', '连接', '确认', '口令', '映射', '须知', '完成']
            : ['场景', '连接', '确认', '口令', '会话', '须知', '完成']
          var body
          if (step === 0) {
            body = [
              h('div', { className: 'dssync-note' }, '先选一个场景；下一步会连服务器核对，选错也能在确认页改。'),
              h('div', { className: 'dssync-choice' },
                h('button', { className: 'dssync-choice-card', type: 'button', onClick: function () { choosePersona('upload') } },
                  h('b', null, '第一次使用'),
                  h('span', null, '把本机会话上传到云端；')),
                h('button', { className: 'dssync-choice-card', type: 'button', onClick: function () { choosePersona('adopt') } },
                  h('b', null, '接入已有云端'),
                  h('span', null, '把云端已有的会话接到这台电脑；'))),
              message ? h('div', { className: 'dssync-note' + (message.bad ? ' bad' : '') }, message.text) : null,
            ]
          } else if (step === 1) {
            body = [
              h(Field, { id: 'ob-server', label: '服务端地址', hint: '自部署服务端地址形如 http://127.0.0.1:8787。' },
                h('input', { id: 'ob-server', value: serverUrl, placeholder: 'http://127.0.0.1:8787', onChange: function (e) { setServerUrl(e.target.value) } })),
              h(Field, { id: 'ob-token', label: '设备 token', hint: '由服务端管理台或 CLI 签发；只显示一次。' },
                h('input', { id: 'ob-token', type: 'password', value: token, placeholder: '粘贴 token', autoComplete: 'off', onChange: function (e) { setToken(e.target.value) } })),
              message ? h('div', { className: 'dssync-note' + (message.bad ? ' bad' : '') }, message.text) : null,
            ]
          } else if (step === 2) {
            // 0.1.2 及更早的服务端没有 counts：统计未知，不能按“空”处理。
            var counts = probe && probe.counts ? probe.counts : null
            var remoteEmpty = counts !== null && counts.sessions === 0 && counts.workspaces === 0
            var conflict = counts === null ? null : persona === 'upload' && !remoteEmpty
              ? '云端已经有 ' + counts.workspaces + ' 个工作区 / ' + counts.sessions + ' 个会话，这更像“接入已有云端”。'
              : persona === 'adopt' && remoteEmpty
                ? '云端还没有任何会话，这更像“第一次使用”。'
                : null
            var serverInfo = probe && probe.server ? probe.server : null
            var device = probe && probe.me && probe.me.device ? probe.me.device : null
            body = [
              h('div', { className: 'dssync-note' }, '确认一下服务器与设备信息；确认后会保存地址和 token。'),
              h('div', { className: 'dssync-summary' },
                h('div', null, h('span', null, '服务器'), h('b', null, String(serverUrl).trim())),
                h('div', null, h('span', null, '版本'), h('b', null, (serverInfo ? serverInfo.version : (probe.health.version || '未知')) + ' · 协议 v' + (serverInfo ? serverInfo.protocolVersion : (probe.health.protocols[0] || '?')))),
                h('div', null, h('span', null, '设备'), h('b', null, device ? device.label : '未知')),
                h('div', null, h('span', null, '设备 ID'), h('b', null, device ? String(device.deviceId).slice(0, 12) : '—')),
                h('div', null, h('span', null, '远端'), h('b', null, counts === null ? '统计不可用（服务端版本较旧）' : counts.workspaces + ' 个工作区 · ' + counts.sessions + ' 个会话')),
                serverInfo ? h('div', null, h('span', null, '配额'), h('b', null, fmtBytes(serverInfo.usedBytes) + ' / ' + fmtBytes(serverInfo.quotaBytes))) : null),
              conflict ? h('div', { className: 'dssync-note warn' }, conflict) : null,
              conflict && persona === 'upload'
                ? h('button', { className: 'dssync-pill', type: 'button', onClick: function () { setPersona('adopt') } }, '改走“接入已有云端”')
                : conflict && persona === 'adopt'
                  ? h('button', { className: 'dssync-pill', type: 'button', onClick: function () { setPersona('upload') } }, '改走“第一次使用”')
                  : null,
              message ? h('div', { className: 'dssync-note' + (message.bad ? ' bad' : '') }, message.text) : null,
            ]
          } else if (step === 3) {
            body = [
              h(Field, { id: 'ob-pass', label: '同步口令', hint: persona === 'adopt' ? '必须与云端其他设备一致；下一步会验证。' : '用于派生端到端加密密钥；所有设备必须一致，丢失后云端内容无法解密。' },
                h('input', { id: 'ob-pass', type: 'password', value: passphrase, placeholder: persona === 'adopt' ? '输入云端使用的口令' : '设置同步口令', autoComplete: 'new-password', onChange: function (e) { setPassphrase(e.target.value) } })),
              persona === 'upload'
                ? h(Field, { id: 'ob-pass2', label: '再输一次' },
                  h('input', { id: 'ob-pass2', type: 'password', value: passConfirm, placeholder: '确认口令', autoComplete: 'new-password', onChange: function (e) { setPassConfirm(e.target.value) } }))
                : null,
              message ? h('div', { className: 'dssync-note' + (message.bad ? ' bad' : '') }, message.text) : null,
            ]
          } else if (step === 4) {
            if (persona === 'adopt') {
              body = [
                h('div', { className: 'dssync-note' }, '远端工作区按 workspaceKey 一次性绑定；未映射的会话不会写入本机。'),
                h(WorkspaceMappingPanel, { model: model, workspaces: workspaces, compact: true, onRetry: function () { model.refreshWorkspaces() } }),
                message ? h('div', { className: 'dssync-note' + (message.bad ? ' bad' : '') }, message.text) : null,
              ]
            } else {
              body = [
                h('div', { className: 'dssync-btnrow' },
                  h('button', {
                    className: 'dssync-pill', type: 'button',
                    onClick: function () { setSelectedIds(includedCount === sessions.length ? [] : sessions.map(function (session) { return session.sessionId })) },
                  }, includedCount === sessions.length && sessions.length > 0 ? '清空会话' : '全选会话'),
                  h('span', { className: 'dssync-note' }, '同步 ' + includedCount + ' / ' + sessions.length + ' 个根会话')),
                sessions.length === 0
                  ? h('div', { className: 'dssync-note warn' }, '还没有可同步的根会话；可以稍后在设置里处理。')
                  : h('div', { className: 'dssync-sessionlist' }, candidates.map(function (workspace) {
                    var workspaceSessions = sessions.filter(function (session) { return session.workspacePath === workspace.path })
                    if (workspaceSessions.length === 0) return null
                    var workspaceSelected = workspaceSessions.filter(function (session) { return selectedIds.indexOf(session.sessionId) >= 0 }).length
                    return h('div', { className: 'dssync-sessiongroup', key: workspace.path },
                      h('div', { className: 'dssync-sessiongroup-head' },
                        h('b', null, workspace.title || workspace.path),
                        h('span', null, workspace.path),
                        h('span', null, workspaceSelected + ' / ' + workspaceSessions.length)),
                      workspaceSessions.map(function (session) {
                        var checked = selectedIds.indexOf(session.sessionId) >= 0
                        return h('label', { className: 'dssync-session' + (checked ? '' : ' off'), key: session.sessionId },
                          h('input', { type: 'checkbox', checked: checked, onChange: function () { toggleSession(session.sessionId) } }),
                          h('span', { className: 'dssync-session-main' },
                            h('b', { title: session.sessionId }, displaySessionTitle(props.titleOf, session.sessionId)),
                            h('span', null, shortDisplaySessionId(session.sessionId) + ' · ' + new Date(session.createdAt).toLocaleString())),
                          h('span', { className: 'dssync-session-meta' },
                            h('span', null, session.subagentSessions + ' 个子代理'),
                            h('span', { className: 'dssync-session-status' + (checked ? '' : ' off') }, checked ? '同步' : '未选中')))
                      }))
                  })),
                h('div', { className: 'dssync-note' }, '默认不选中任何会话；勾选只决定本机上传；绑定工作区后会自动拉取该工作区的远端会话。'),
                message ? h('div', { className: 'dssync-note' + (message.bad ? ' bad' : '') }, message.text) : null,
              ]
            }
          } else if (step === 5) {
            body = [
              h('div', { className: 'dssync-note' }, '开始同步前请阅读以下使用协议；它说明插件会修改什么、服务端能看到什么，以及跨设备恢复的风险。'),
              h(AgreementPanel, { agreement: agreement, error: agreementError }),
              h('label', { className: 'dssync-agree' },
                h('input', { type: 'checkbox', checked: agreed, disabled: !agreement, onChange: function (event) { setAgreed(event.target.checked) } }),
                h('span', null, '我已阅读并同意使用协议，理解同步不是备份、跨设备恢复和分叉风险。')),
              message ? h('div', { className: 'dssync-note' + (message.bad ? ' bad' : '') }, message.text) : null,
            ]
          } else {
            body = [
              h('div', { className: 'dssync-note' }, '配置已就绪。点“开始同步”会立即触发一轮同步，之后在 Plugins 设置页随时调整。'),
              message ? h('div', { className: 'dssync-note' + (message.bad ? ' bad' : '') }, message.text) : null,
            ]
          }

          return h('div', { className: 'dssync dssync-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '连接会话同步' },
            h('div', { className: 'dssync-wizard' },
              h('div', { className: 'dssync-wizard-head' },
                h('div', { className: 'dssync-wizard-icon' }, shieldIcon()),
                h('div', null, h('h2', null, '连接会话同步'), h('p', null, '把会话端到端加密备份到你自己的服务端。')),
                h('button', { className: 'dssync-close', type: 'button', 'aria-label': '稍后配置', onClick: close }, '×')),
              h('ol', { className: 'dssync-steps' }, labels.map(function (label, index) {
                return h('li', { className: 'dssync-step' + (index === step ? ' on' : '') + (index < step ? ' done' : ''), key: label },
                  h('i', null, index < step ? '✓' : String(index + 1)), label)
              })),
              h('div', { className: 'dssync-wizard-body', key: 'step-' + step }, body),
              h('div', { className: 'dssync-wizard-foot' },
                step > 0 && step < 6 ? h('button', { className: 'dssync-pill', type: 'button', disabled: busy !== '', onClick: back }, '上一步') : null,
                h('button', { className: 'dssync-pill', type: 'button', onClick: close }, '稍后'),
                h('span', { className: 'spacer' }),
                h('button', {
                  className: 'dssync-pill primary', type: 'button', disabled: busy !== '' || step === 0,
                  onClick: next,
                }, busy === 'finish' ? '同步中…' : step === 0 ? '先选场景' : step === 5 ? '开始同步' : '下一步')),
            ),
            h(Toast, { model: model }))
        }

        return {
          Onboarding: Onboarding,
        }
      },
    }
  },
})
