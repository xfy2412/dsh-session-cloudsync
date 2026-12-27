// dsh-session-cloudsync 浏览器分块：右侧栏笔记面板。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.notes.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h
        var React = _runtime.React
        var useEffect = _runtime.useEffect
        var useState = _runtime.useState
        var _helpers = imports.helpers
        var fetchJson = _helpers.fetchJson

        /* ---------- 插件入口 ---------- */

        /* ---------- 会话右侧栏笔记 ---------- */

        var NOTES_TAB_ID = 'dsh-session-cloudsync/notes'

        function NotesGuideIcon() {
          return h('span', { 'aria-hidden': 'true', style: { fontSize: '14px', lineHeight: 1 } }, '✎')
        }

        function NotesTitle() {
          return h('span', null, '笔记')
        }

        /**
         * 右侧栏笔记面板：三个 scope 分段 + 仅本机/同步切换。
         * 数据来自 Host API；不在浏览器里直接解 Vault。
         */
        function NotesPane(props) {
          var sessionId = props && props.sessionId
            ? String(props.sessionId)
            : props && props.session && props.session.sessionId
              ? String(props.session.sessionId)
              : ''
          var statePair = useState({ loading: sessionId !== '', data: null, error: sessionId === '' ? '没有当前会话' : null })
          var state = statePair[0]
          var setState = statePair[1]
          var scopePair = useState('session')
          var scope = scopePair[0]
          var setScope = scopePair[1]
          var localPair = useState(false)
          var local = localPair[0]
          var setLocal = localPair[1]
          var queryPair = useState('')
          var query = queryPair[0]
          var setQuery = queryPair[1]
          var selectedPair = useState('')
          var selectedId = selectedPair[0]
          var setSelectedId = selectedPair[1]
          var formPair = useState(null)
          var form = formPair[0]
          var setForm = formPair[1]
          var busyPair = useState(false)
          var busy = busyPair[0]
          var setBusy = busyPair[1]
          var messagePair = useState(null)
          var message = messagePair[0]
          var setMessage = messagePair[1]
          var closingPair = useState('')
          var closing = closingPair[0]
          var setClosing = closingPair[1]
          var closeTimer = React.useRef(null)

          function clearCloseTimer() {
            if (closeTimer.current !== null) {
              clearTimeout(closeTimer.current)
              closeTimer.current = null
            }
          }

          useEffect(function () {
            return function () { clearCloseTimer() }
          }, [])

          function load(showLoading) {
            if (sessionId === '') {
              setState({ loading: false, data: null, error: '没有当前会话' })
              return
            }
            if (showLoading) setState(function (previous) { return { loading: true, data: previous.data, error: null } })
            fetchJson('/notes?sessionId=' + encodeURIComponent(sessionId)).then(function (data) {
              setState({ loading: false, data: data, error: null })
            }, function (error) {
              setState(function (previous) { return { loading: false, data: previous.data, error: error.message } })
            })
          }

          useEffect(function () { load(true) }, [sessionId])

          useEffect(function () {
            setSelectedId('')
            setForm(null)
            setClosing('')
            setMessage(null)
            setQuery('')
            clearCloseTimer()
          }, [sessionId])

          var data = state.data
          var all = data && Array.isArray(data.threads) ? data.threads : []
          var threads = all.filter(function (thread) {
            if (thread.scope !== scope) return false
            if (thread.storage !== (local ? 'device' : 'vault')) return false
            if (query === '') return true
            var needle = query.toLowerCase()
            var latest = thread.latest || {}
            return String(latest.title || '').toLowerCase().indexOf(needle) >= 0
              || String(latest.summary || '').toLowerCase().indexOf(needle) >= 0
              || String(latest.text || '').toLowerCase().indexOf(needle) >= 0
          })
          var selected = null
          for (var index = 0; index < all.length; index += 1) {
            if (all[index].threadId === selectedId) { selected = all[index]; break }
          }

          // 上行完成、待同步计数归零后，清除“已保存，等待同步”这类成功提示。
          useEffect(function () {
            var pending = data !== null && typeof data.pending === 'number' ? data.pending : null
            if (pending === null) return undefined
            if (message === null || message.bad === true || pending !== 0) return undefined
            var timer = setTimeout(function () { setMessage(null) }, 300)
            return function () { clearTimeout(timer) }
          }, [data && data.pending, message])

          function threadOf(threadId) {
            for (var index = 0; index < all.length; index += 1) {
              if (all[index].threadId === threadId) return all[index]
            }
            return null
          }

          function draftDirty() {
            if (form === null) return false
            var text = String(form.text || '')
            var title = String(form.title || '')
            var summary = String(form.summary || '')
            if (form.threadId === '') {
              return text.trim() !== '' || title.trim() !== '' || summary.trim() !== '' || form.pinned === true
            }
            var thread = threadOf(form.threadId)
            var latest = thread && thread.latest ? thread.latest : {}
            return title !== String(latest.title || '')
              || summary !== String(latest.summary || '')
              || text !== String(latest.text || '')
              || form.pinned !== (latest.pinned === true)
          }

          function confirmDiscard() {
            if (!draftDirty()) return true
            return typeof window.confirm !== 'function' || window.confirm('放弃未保存的笔记修改？')
          }

          function animateClose(key, after) {
            if (closing !== '') return
            clearCloseTimer()
            setClosing(key)
            closeTimer.current = setTimeout(function () {
              closeTimer.current = null
              setClosing('')
              after()
            }, 170)
          }

          function closeEditor() {
            if (form === null) return
            if (!confirmDiscard()) return
            var wasNew = form.threadId === ''
            animateClose(wasNew ? 'new' : form.threadId, function () {
              setForm(null)
              if (wasNew) setSelectedId('')
            })
          }

          function closeCard(threadId) {
            if (selectedId !== threadId) return
            animateClose(threadId, function () { setSelectedId('') })
          }

          function openThread(thread) {
            if (form !== null) {
              if (form.threadId === thread.threadId) {
                closeEditor()
                return
              }
              if (!confirmDiscard()) return
              setForm(null)
            }
            if (selectedId === thread.threadId) closeCard(thread.threadId)
            else {
              setSelectedId(thread.threadId)
              setMessage(null)
            }
          }

          function startNew() {
            if (busy) return
            if (!confirmDiscard()) return
            setSelectedId('')
            setQuery('')
            setMessage(null)
            setClosing('')
            setForm({ threadId: '', title: '', summary: '', text: '', pinned: false })
          }

          function startEdit(thread) {
            if (busy || thread === null) return
            if (!confirmDiscard()) return
            var latest = thread.latest || {}
            setSelectedId(thread.threadId)
            setQuery('')
            setMessage(null)
            setClosing('')
            setForm({
              threadId: thread.threadId,
              title: String(latest.title || ''),
              summary: String(latest.summary || ''),
              text: String(latest.text || ''),
              pinned: latest.pinned === true,
            })
          }

          function switchScope(next) {
            if (next === scope) return
            if (busy) return
            if (!confirmDiscard()) return
            setScope(next)
            setSelectedId('')
            setForm(null)
            setClosing('')
          }

          function switchLocal() {
            if (busy) return
            if (!confirmDiscard()) return
            setLocal(!local)
            setSelectedId('')
            setForm(null)
            setClosing('')
          }

          function save() {
            if (form === null || busy) return
            if (String(form.text || '').trim() === '') { setMessage({ bad: true, text: '正文不能为空' }); return }
            var thread = form.threadId === '' ? null : threadOf(form.threadId)
            var editing = thread !== null
            var storage = editing ? thread.storage : (local ? 'device' : 'vault')
            var noteScope = editing ? thread.scope : scope
            setBusy(true)
            setMessage(null)
            fetchJson('/notes', {
              method: 'POST',
              body: JSON.stringify({
                sessionId: sessionId,
                action: 'write',
                storage: storage,
                scope: noteScope,
                title: form.title,
                summary: form.summary,
                text: form.text,
                pinned: form.pinned === true,
                ...(form.threadId === '' ? {} : { threadId: form.threadId }),
              }),
            }).then(function (note) {
              setForm(null)
              setSelectedId(note.threadId || note.id)
              setClosing('')
              setMessage({ bad: false, text: '已保存，等待同步' })
              load(false)
            }, function (error) {
              setMessage({ bad: true, text: '保存失败：' + error.message })
            }).then(function () { setBusy(false) })
          }

          function remove(thread) {
            if (thread === null || busy) return
            if (typeof window.confirm === 'function' && !window.confirm('删除这条笔记？')) return
            setBusy(true)
            fetchJson('/notes', {
              method: 'POST',
              body: JSON.stringify({ sessionId: sessionId, action: 'delete', id: thread.latest.id }),
            }).then(function () {
              setMessage({ bad: false, text: '已删除' })
              setSelectedId('')
              setForm(null)
              setClosing('')
              load(false)
            }, function (error) {
              setMessage({ bad: true, text: '删除失败：' + error.message })
            }).then(function () { setBusy(false) })
          }

          function stopEvent(event) {
            event.stopPropagation()
          }

          var scopeButtons = h('div', { className: 'dssync-notes-seg' },
            [['session', '本会话'], ['workspace', '本工作区'], ['global', '全局']].map(function (item) {
              var count = 0
              for (var index = 0; index < all.length; index += 1) {
                if (all[index].scope === item[0] && all[index].storage === (local ? 'device' : 'vault')) count += 1
              }
              return h('button', {
                key: item[0], type: 'button', className: scope === item[0] ? 'on' : '',
                title: '该范围共 ' + count + ' 条笔记',
                onClick: function () { switchScope(item[0]) },
              }, item[1], h('span', { className: 'dssync-notes-count' }, String(count)))
            }))

          function renderEditor(thread) {
            var isNew = thread === null
            var editorClosing = closing === (isNew ? 'new' : thread.threadId)
            var storageLabel = isNew
              ? (local ? '仅本机' : '同步')
              : (thread.storage === 'device' ? '本机' : '同步')
            var scopeLabel = isNew ? scope : thread.scope
            var scopeText = scopeLabel === 'workspace' ? '本工作区' : scopeLabel === 'global' ? '全局' : '本会话'
            return h('div', {
              className: 'dssync-notes-reveal' + (editorClosing ? ' closing' : ''),
            },
            h('div', {
              className: 'dssync-notes-editor' + (isNew ? ' is-new' : ''),
              onClick: stopEvent,
            },
              h('div', { className: 'dssync-notes-editor-head' },
                h('b', null, isNew ? '新建笔记' : '编辑笔记'),
                h('span', { className: 'dssync-notes-badge' }, scopeText),
                h('span', { className: 'dssync-notes-badge' }, storageLabel)),
              message !== null ? h('div', { className: 'dssync-notes-msg' + (message.bad ? ' bad' : '') }, message.text) : null,
              h('input', {
                value: form.title, placeholder: '标题（可选，≤80 字）', maxLength: 80,
                onChange: function (event) { setForm(Object.assign({}, form, { title: event.target.value })) },
              }),
              h('input', {
                value: form.summary, placeholder: '摘要（可选，≤200 字；不填从正文提取）', maxLength: 200,
                onChange: function (event) { setForm(Object.assign({}, form, { summary: event.target.value })) },
              }),
              h('textarea', {
                value: form.text, placeholder: '正文（markdown，≤8 KB）',
                onChange: function (event) { setForm(Object.assign({}, form, { text: event.target.value })) },
              }),
              h('div', { className: 'dssync-notes-actions' },
                h('label', { style: { display: 'flex', alignItems: 'center', gap: '5px', fontSize: '11px' } },
                  h('input', {
                    type: 'checkbox', checked: form.pinned === true,
                    onChange: function (event) { setForm(Object.assign({}, form, { pinned: event.target.checked })) },
                  }), '置顶'),
                h('span', { style: { flex: '1 1 auto' } }),
                h('button', { className: 'dssync-pill', type: 'button', disabled: busy, onClick: closeEditor }, '取消'),
                h('button', { className: 'dssync-pill primary', type: 'button', disabled: busy, onClick: save }, busy ? '保存中…' : '保存')),
              h('div', { className: 'dssync-notes-msg' },
                isNew ? '保存后先写本机，再后台同步。' : '编辑会更新这条笔记的当前内容。')))
          }

          function renderDetail(thread) {
            var latest = thread.latest || {}
            var detailClosing = closing === thread.threadId
            return h('div', {
              key: 'detail',
              className: 'dssync-notes-reveal' + (detailClosing ? ' closing' : ''),
              onClick: stopEvent,
            },
            h('div', { className: 'dssync-notes-detail' },
              h('div', { className: 'dssync-notes-text' }, latest.text || ''),
              thread.notes.length > 1
                ? h('div', { className: 'dssync-notes-thread' }, '共 ' + thread.notes.length + ' 个版本；最新在上。')
                : null,
              h('div', { className: 'dssync-notes-actions' },
                h('button', { className: 'dssync-pill', type: 'button', disabled: busy, onClick: function () { startEdit(thread) } }, '编辑'),
                h('button', { className: 'dssync-pill', type: 'button', disabled: busy, onClick: function () { remove(thread) } }, '删除'),
                h('button', { className: 'dssync-pill', type: 'button', disabled: busy, onClick: function () { closeCard(thread.threadId) } }, '收起'))))
          }

          function renderCard(thread) {
            var latest = thread.latest || {}
            var editing = form !== null && form.threadId === thread.threadId
            var expanded = form === null && selectedId === thread.threadId
            var className = 'dssync-notes-card'
              + (expanded ? ' on expanded' : '')
              + (editing ? ' editing' : '')
            if (editing) {
              return h('div', {
                key: thread.threadId, className: className, onClick: stopEvent,
              }, renderEditor(thread))
            }
            var children = [
              h('b', { key: 'title' }, latest.title || '未命名笔记'),
              h('p', { key: 'summary' }, String(latest.summary || latest.text || '').slice(0, 180)),
              h('div', { key: 'meta', className: 'dssync-notes-meta' },
                h('span', { className: 'dssync-notes-badge' }, latest.authorKind === 'agent' ? 'agent' : 'user'),
                latest.pinned === true ? h('span', { className: 'dssync-notes-badge' }, '置顶') : null,
                h('span', null, String(latest.at ? new Date(latest.at).toLocaleString() : ''))),
            ]
            if (expanded) children.push(renderDetail(thread))
            return h('div', {
              key: thread.threadId,
              className: className,
              onClick: expanded ? undefined : function () { openThread(thread) },
            }, children)
          }

          var newEditor = form !== null && form.threadId === ''
            ? h('div', { key: 'new-editor', className: 'dssync-notes-card dssync-notes-new' }, renderEditor(null))
            : null
          var viewThreads = threads
          if (form !== null && form.threadId !== '' && !threads.some(function (thread) { return thread.threadId === form.threadId })) {
            var editingThread = threadOf(form.threadId)
            if (editingThread !== null) viewThreads = [editingThread].concat(threads)
          }

          return h('div', { className: 'dssync dssync-notes' },
            h('div', { className: 'dssync-notes-head' },
              h('span', { className: 'dssync-notes-title' }, '笔记'),
              h('button', { className: 'dssync-mini', type: 'button', disabled: busy, onClick: function () { load(true) } }, '刷新'),
              h('button', { className: 'dssync-mini', type: 'button', disabled: busy || sessionId === '', onClick: startNew }, '新建')),
            h('div', { className: 'dssync-notes-tools' },
              scopeButtons,
              h('button', {
                className: 'dssync-pill' + (local ? ' primary' : ''), type: 'button',
                onClick: switchLocal,
              }, local ? '仅本机' : '同步'),
              h('input', {
                value: query, placeholder: '搜索标题/摘要/正文',
                onChange: function (event) { setQuery(event.target.value) },
              })),
            state.error !== null ? h('div', { className: 'dssync-notes-msg bad' }, state.error) : null,
            data !== null && data.pending > 0 ? h('div', { className: 'dssync-notes-msg' }, '有 ' + data.pending + ' 条笔记等待同步') : null,
            form === null && message !== null ? h('div', { className: 'dssync-notes-msg' + (message.bad ? ' bad' : '') }, message.text) : null,
            h('div', { className: 'dssync-notes-body' },
              newEditor,
              state.loading && data === null ? h('div', { className: 'dssync-notes-empty' }, '读取笔记…') : null,
              !state.loading && threads.length === 0 && form === null
                ? h('div', { className: 'dssync-notes-empty' }, sessionId === '' ? '打开一个会话后查看笔记' : '这个范围还没有笔记')
                : null,
              viewThreads.map(renderCard)))
        }

        return {
          NOTES_TAB_ID: NOTES_TAB_ID,
          NotesGuideIcon: NotesGuideIcon,
          NotesTitle: NotesTitle,
          NotesPane: NotesPane,
        }
      },
    }
  },
})
