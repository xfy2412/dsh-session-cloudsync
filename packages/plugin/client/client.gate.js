// dsh-session-cloudsync 浏览器分块：DSH 运行时兼容性闸门。
// 只依赖宿主提供的 React 与 slots，不加载任何业务分块或业务样式。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.gate.js',
  factory: function (require) {
    return {
      create: function () {
        var React = require('react')
        var h = React.createElement

        function versionOf(status) {
          return typeof status.dshVersion === 'string' && status.dshVersion !== '' ? status.dshVersion : '未知'
        }

        function pluginVersionOf(status) {
          return typeof status.pluginVersion === 'string' && status.pluginVersion !== '' && status.pluginVersion !== 'unknown'
            ? status.pluginVersion
            : '未知'
        }

        function rangeOf(status) {
          return typeof status.supportedRange === 'string' && status.supportedRange !== '' ? status.supportedRange : '未知'
        }

        function titleOf(status) {
          if (status.reason === 'below-minimum') return 'DSH 版本过低'
          if (status.reason === 'above-maximum') return 'DSH 版本过高'
          return '无法确认 DSH 兼容性'
        }

        function linesOf(status) {
          if (status.reason === 'below-minimum') {
            return [
              '当前 DSH 版本 ' + versionOf(status) + ' 低于 dsh-session-cloudsync ' + pluginVersionOf(status) + ' 支持的版本范围 ' + rangeOf(status) + '。',
              '为避免会话同步中写入错误或不支持的事件，本插件已停止加载。',
              '请升级 DSH；或改用支持当前 DSH 版本的旧版同步插件。',
            ]
          }
          if (status.reason === 'above-maximum') {
            return [
              '当前 DSH 版本 ' + versionOf(status) + ' 高于 dsh-session-cloudsync ' + pluginVersionOf(status) + ' 支持的版本范围 ' + rangeOf(status) + '。',
              '为避免会话同步中写入错误或不支持的事件，本插件已停止加载。',
              '请升级同步插件，或降级到受支持的 DSH 版本。',
            ]
          }
          return [
            'dsh-session-cloudsync 无法确认当前 DSH 版本或插件兼容性信息。',
            '为避免会话同步中写入错误或不支持的事件，本插件已停止加载。',
            '请确认 DSH 安装完整并重启；如果仍然无法确认，请升级或重新安装同步插件。',
          ]
        }

        function messageCard(status) {
          return [
            h('div', { key: 'title', style: { fontSize: '16px', fontWeight: 700, marginBottom: '10px' } }, titleOf(status)),
            linesOf(status).map(function (line, index) {
              return h('div', { key: index, style: { marginBottom: '8px' } }, line)
            }),
          ]
        }

        function gateOverlayFor(status) {
          return function GateOverlay() {
          var closedPair = React.useState(false)
          var closed = closedPair[0]
          var setClosed = closedPair[1]
          if (closed) return null
          return h('div', {
            role: 'dialog',
            'aria-modal': 'true',
            style: {
              position: 'fixed', inset: '0', zIndex: 2147483000,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              padding: '24px', background: 'rgba(0,0,0,.58)',
              color: 'var(--dsw-alias-label-primary, #e6e8ec)',
              font: '13px/1.65 ui-sans-serif, system-ui, sans-serif',
            },
          }, h('div', {
            style: {
              width: '100%', maxWidth: '460px', boxSizing: 'border-box',
              padding: '18px 20px', borderRadius: '12px',
              background: 'var(--dsw-alias-bg-layer-1, #1b1b20)',
              border: '1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.3))',
              boxShadow: '0 18px 48px rgba(0,0,0,.5)',
            },
          },
          messageCard(status),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginTop: '14px' } },
            h('button', {
              type: 'button',
              onClick: function () { setClosed(true) },
              style: {
                height: '28px', padding: '0 12px', borderRadius: '7px', cursor: 'pointer',
                border: '1px solid rgba(127,127,127,.35)', background: 'transparent',
                color: 'inherit', font: '12px/1 ui-sans-serif, system-ui, sans-serif',
              },
            }, '关闭'))))
          }
        }

        function gateSettingsFor(status) {
          return function GateSettings() {
            return h('div', {
              style: {
                padding: '14px 16px', borderRadius: '10px',
                border: '1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.3))',
                background: 'var(--dsw-alias-bg-layer-1, #1b1b20)',
                color: 'var(--dsw-alias-label-primary, #e6e8ec)',
                font: '13px/1.65 ui-sans-serif, system-ui, sans-serif',
              },
            },
            h('div', { style: { opacity: 0.65, fontSize: '12px', marginBottom: '8px' } }, 'dsh-session-cloudsync · 运行时兼容性说明'),
            messageCard(status),
            h('div', {
              style: { opacity: 0.7, fontSize: '12px', marginTop: '4px' },
            }, '兼容性检查通过前，此页面只读，不显示或编辑同步配置；升级到受支持版本后重新打开插件设置。'))
          }
        }

        function show(ctx, status) {
          try {
            ctx.slots.inject('plugins.bundle.config', function () {
              return ctx.slots.register({
                name: 'plugins.bundle.config', key: 'dsh-session-cloudsync',
                inject: function () { return {} },
              }, gateSettingsFor(status))
            })
          } catch (error) {
            console.warn('dsh-session-cloudsync: 兼容性只读设置页不可用', error)
          }
          try {
            ctx.slots.inject('shell.overlay', function* () {
              yield ctx.slots.register({
                name: 'shell.overlay', id: 'session-cloudsync-compatibility-gate', order: 60,
                inject: function () { return {} },
              }, gateOverlayFor(status))
            })
          } catch (error) {
            console.warn('dsh-session-cloudsync: 兼容性说明弹窗不可用', error)
          }
        }

        return { show: show }
      },
    }
  },
})
