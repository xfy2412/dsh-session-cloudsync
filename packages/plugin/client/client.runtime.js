// dsh-session-cloudsync 浏览器分块：React 绑定与 hooks 别名。
// 不自带兄弟分块依赖：宿主不支持同步分块 require 时由入口用 require.async 装载后组装。
window.__ModuleLoader__.load({
  id: 'dsh-session-cloudsync',
  chunk: 'client.runtime.js',
  factory: function (require) {
    return {
      create: function (imports) {

        var React = require('react')
        var h = React.createElement
        var useCallback = React.useCallback
        var useEffect = React.useEffect
        var useLayoutEffect = React.useLayoutEffect || React.useEffect
        var useRef = React.useRef
        var useState = React.useState

        return {
          React: React,
          h: h,
          useEffect: useEffect,
          useLayoutEffect: useLayoutEffect,
          useRef: useRef,
          useState: useState,
        }
      },
    }
  },
})
