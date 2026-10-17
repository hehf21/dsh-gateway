/**
 * dsh-gateway 浏览器半边：侧栏底部的「网关」入口。
 *
 * 入口本身显示两件事：当前是「本机」还是「网关」，以及到主机的连通性
 * （绿=通、红=连不上、灰=本机模式）。点击打开宿主注入的完整面板。
 * 面板由注入脚本渲染（可拖可缩放），这里只做原生入口。
 */
window.__ModuleLoader__.load({
  id: 'dsh-gateway',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 注入脚本暴露的打开函数名。 */
    const OPEN_GLOBAL = '__DSH_GATEWAY_OPEN__'
    const POLL_MS = 10000

    /**
     * 读一次网关状态；网关模式下顺带量一次延迟。
     * @returns {Promise<{ target?: string, ok?: boolean, ms?: number, upstream?: string }>} 状态。
     */
    async function readState() {
      const status = await fetch('/_gateway/status', { headers: { accept: 'application/json' } })
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null)
      if (status === null) return { ok: false }
      if (status.target !== 'gateway') return { target: 'local', ok: true }
      const ping = await fetch('/_gateway/ping', { headers: { accept: 'application/json' } })
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null)
      if (ping === null || ping.ok !== true) return { target: 'gateway', ok: false, upstream: status.upstream }
      return { target: 'gateway', ok: true, ms: ping.ms, upstream: status.upstream }
    }

    /** 本机模式：显示器图标（自己的机器）。 */
    function IconLocal() {
      return h('svg', {
        width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('rect', { key: 'r', x: 3, y: 4, width: 18, height: 12, rx: 2.5 }),
      h('path', { key: 'b', d: 'M9 20h6M12 16v4' }))
    }

    /** 网关模式：云 + 箭头（连到远端那台）。 */
    function IconGateway() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('path', {
        key: 'cloud',
        d: 'M7 18h9.5a3.8 3.8 0 0 0 .4-7.58A5.3 5.3 0 0 0 6.9 9.2 4.3 4.3 0 0 0 7 18z',
      }),
      h('path', { key: 'a', d: 'M9.5 13.4h5.2' }),
      h('path', { key: 'b', d: 'M12.3 10.9 14.8 13.4 12.3 15.9' }))
    }

    /**
     * 侧栏入口：状态点 +「本机/网关」+ 延迟。
     * @param {{ wide?: boolean }} props - shell 传的列宽状态。
     * @returns {object} React 元素。
     */
    function GatewayEntry(props) {
      const wide = props !== null && props !== undefined && props.wide === true
      const [state, setState] = React.useState({})
      React.useEffect(() => {
        let alive = true
        const run = () => {
          if (typeof document !== 'undefined' && document.hidden) return
          void readState().then((next) => { if (alive) setState(next) })
        }
        run()
        const timer = setInterval(run, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])
      const gateway = state.target === 'gateway'
      const color = gateway ? (state.ok ? '#2ea043' : '#f85149') : '#9aa4b2'
      const label = gateway
        ? (state.ok && typeof state.ms === 'number' ? `网关 ${state.ms}ms` : '网关 离线')
        : '本机'
      const open = React.useCallback(() => {
        const fn = globalThis[OPEN_GLOBAL]
        if (typeof fn === 'function') fn()
      }, [])
      return h(
        'button',
        {
          type: 'button',
          onClick: open,
          title: gateway ? `网关 → ${state.upstream ?? ''}` : '本机模式',
          'aria-label': '网关设置',
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: wide ? 'flex-start' : 'center',
            gap: '5px',
            width: '100%',
            padding: wide ? '2px 6px' : '2px',
            border: 0,
            borderRadius: '6px',
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            font: 'inherit',
          },
        },
        h('span', {
          key: 'dot',
          style: {
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            background: color,
            flex: 'none',
            transition: 'background .2s',
          },
        }),
        h('span', {
          key: 'icon',
          style: { display: 'inline-flex', alignItems: 'center', flex: 'none', color },
        }, gateway ? h(IconGateway) : h(IconLocal)),
        wide ? h('span', { key: 'label', style: { opacity: 0.85, fontSize: '11px', lineHeight: '1.2' } }, label) : null,
      )
    }

    return {
      inject: ['slots'],
      /**
       * 注册侧栏入口；槽位不存在就安静跳过。
       * @param {object} ctx - 客户端上下文。
       */
      apply(ctx) {
        try {
          ctx.slots.inject('sidebar.footer.action', () =>
            ctx.slots.register({ name: 'sidebar.footer.action', id: 'dsh-gateway' }, GatewayEntry),
          )
        } catch (error) {
          console.warn('[dsh-gateway] sidebar entry unavailable:', error && error.message)
        }
      },
    }
  },
})
