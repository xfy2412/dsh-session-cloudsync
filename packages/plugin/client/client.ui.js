// dsh-session-cloudsync 浏览器分块：跨视图复用的基础控件。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.ui.js',
  factory: function (require) {
    return {
      create: function (imports) {
        var _runtime = imports.runtime
        var h = _runtime.h
        var _model = imports.model
        var useToast = _model.useToast

        function Toast(props) {
          var toast = useToast(props.model)
          return h('div', {
            className: 'dssync dssync-toast' + (toast ? ' on' : '') + (toast && toast.bad ? ' bad' : ''),
            role: 'status', 'aria-live': 'polite',
          }, toast ? toast.text : '')
        }

        function Field(props) {
          return h('div', { className: 'dssync-field' },
            h('label', { htmlFor: props.id }, props.label),
            props.children,
            props.hint ? h('div', { className: 'hint' }, props.hint) : null)
        }

        function TriToggle(props) {
          var state = props.state
          return h('button', {
            type: 'button',
            className: 'dssync-tri' + (state === 'all' ? ' all' : state === 'some' ? ' some' : ''),
            'aria-label': props.label || '全选',
            onClick: function (event) { event.stopPropagation(); props.onClick() },
          }, state === 'all' ? '✓' : state === 'some' ? '–' : '')
        }

        function Switch(props) {
          return h('span', { className: 'dssync-switch' },
            h('input', {
              type: 'checkbox', checked: props.checked, disabled: props.disabled,
              'aria-label': props.label,
              onChange: function (event) { props.onChange(event.target.checked) },
            }),
            h('i'))
        }

        function shortMapKey(key) {
          return key === null || key === undefined ? '' : String(key).slice(0, 12) + '…'
        }

        /** 内联线性图标：16px、1.5px、currentColor。 */
        function lineIcon(paths) {
          return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', 'aria-hidden': 'true' },
            paths.map(function (path, index) {
              return h('path', Object.assign({
                key: index, stroke: 'currentColor', strokeWidth: 1.5,
                strokeLinecap: 'round', strokeLinejoin: 'round',
              }, path))
            }))
        }

        var SECTION_ICONS = {
          plug: [{ d: 'M5.5 2v3' }, { d: 'M10.5 2v3' }, { d: 'M3.5 5h9v2a4.5 4.5 0 0 1-9 0z' }, { d: 'M8 11.5V14' }],
          key: [{ d: 'M10.3 5.7a2.9 2.9 0 1 1-2.1 5l-4.4 4.3H2v-2l4.3-4.3a2.9 2.9 0 0 1 4-3z' }],
          upload: [{ d: 'M8 10V3' }, { d: 'M5.5 5.5 8 3l2.5 2.5' }, { d: 'M3 10.5v2A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5v-2' }],
          map: [{ d: 'M2 4l4-1.5 4 1.5 4-1.5v9.5L10 13.5 6 12l-4 1.5z' }, { d: 'M6 2.5v9.5' }, { d: 'M10 4v9.5' }],
          sliders: [{ d: 'M3 5.5h10' }, { d: 'M3 10.5h10' }, { d: 'M6 3.5v4' }, { d: 'M10 8.5v4' }],
          gauge: [{ d: 'M3 12a5.5 5.5 0 1 1 10 0' }, { d: 'M8 12l2.5-3' }],
          refresh: [{ d: 'M13 8a5 5 0 1 1-1.5-3.5' }, { d: 'M13 3.5v2.5h-2.5' }],
          external: [{ d: 'M6.5 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V9.5' }, { d: 'M9 2h5v5' }, { d: 'M14 2 7.5 8.5' }],
          link: [{ d: 'M6.5 9.5l3-3' }, { d: 'M7 5.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1' }, { d: 'M9 10.5l-1 1A2.5 2.5 0 0 1 4.5 8l1-1' }],
          check: [{ d: 'M3.5 8.5l2.5 2.5 6-6' }],
        }

        function sectionIcon(name) {
          var paths = SECTION_ICONS[name]
          return paths === undefined ? null : lineIcon(paths)
        }

        function SectionHead(props) {
          return h('div', { className: 'dssync-sechead' },
            h('span', { className: 'dssync-secicon' }, sectionIcon(props.icon)),
            h('div', { className: 'dssync-sectext' },
              h('h3', null, props.title),
              props.sub ? h('span', null, props.sub) : null),
            props.right ? h('div', { className: 'dssync-secright' }, props.right) : null)
        }

        return {
          Toast: Toast,
          Field: Field,
          TriToggle: TriToggle,
          Switch: Switch,
          shortMapKey: shortMapKey,
          lineIcon: lineIcon,
          SECTION_ICONS: SECTION_ICONS,
          sectionIcon: sectionIcon,
          SectionHead: SectionHead,
        }
      },
    }
  },
})
