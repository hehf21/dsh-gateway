/**
 * dsh-gateway 浏览器半边：侧栏底部的「网关」入口。
 *
 * 入口本身显示两件事：当前是「本机」还是「网关」，以及到主机的连通性
 * （绿=通、红=连不上、灰=本机模式）。点击打开宿主注入的完整面板。
 * 面板由注入脚本渲染（可拖可缩放），这里只做原生入口。
 */
window.__ModuleLoader__.load({
  // 模块 id 必须等于 npm 包名（scoped 包也一样），DSH 按包名挂载浏览器半边。
  id: 'dsh-gateway-relay',
  factory(require) {
    // [pdf-polyfill-20261226] 与 lib/pill.js 的 POLYFILL_SCRIPT 同源同构：
    // DSH 0.4.0-alpha.2 的 documentpreview 用 pdfjs-dist 6.3.289，其 EventBus.on
    // 调 Map.prototype.getOrInsertComputed——Chromium（含桌面端 Electron 与 Edge 141）
    // 尚未实现该方法，PDF 预览槽位直接崩 TypeError；Markdown 不走 pdf.js 所以正常。
    // 本插件 immediately 加载，早于任何懒加载 chunk，这里兜底补上。
    // [fix-20261226] 外层条件原先写成 `typeof Map.prototype.getOrInsertComputed !== 'function'`，
    // 等于把下面 Uint8Array 的 toHex/toBase64/fromHex/fromBase64 一起关进了 Map 的条件里：
    // 只要某版 Chromium 先实现了 getOrInsertComputed 而 toHex 仍缺，这四项就被连带跳过，
    // pdf.js 算文档指纹时照样崩，而且只在 client.js 这条路上崩、注入脚本那条路正常，
    // 两份「同源」副本行为悄悄分叉。改成与 pill.js 一致的幂等标记当外层闸门，
    // 每个方法各自用 typeof 独立判定（def() 内部本就有「存在即跳」的保护）。
    if (!globalThis.__DSH_UPSERT_POLYFILL__) {
      globalThis.__DSH_UPSERT_POLYFILL__ = true
      const def = (proto, name, value) => {
        if (typeof proto[name] === 'function') return
        try { Object.defineProperty(proto, name, { configurable: true, writable: true, value }) } catch (e) { /* 冻结原型 */ }
      }
      def(Map.prototype, 'getOrInsertComputed', function (key, createFn) {
        if (typeof createFn !== 'function') throw new TypeError('createFn must be callable')
        if (!this.has(key)) this.set(key, createFn(key, this))
        return this.get(key)
      })
      def(Map.prototype, 'getOrInsert', function (key, value) {
        if (!this.has(key)) this.set(key, value)
        return this.get(key)
      })
      def(Set.prototype, 'getOrInsertComputed', function (key, createFn) {
        if (typeof createFn !== 'function') throw new TypeError('createFn must be callable')
        if (this.has(key)) return key
        const value = createFn(key, this)
        this.add(value)
        return value
      })
      def(Set.prototype, 'getOrInsert', function (key, value) {
        if (this.has(key)) return key
        this.add(value)
        return value
      })
      // 同族提案：pdf.js 6 算文档指纹时对 Uint8Array 调 toHex/toBase64（Chromium 未实现）。
      if (typeof Uint8Array.prototype.toHex !== 'function') {
        try { Object.defineProperty(Uint8Array.prototype, 'toHex', { configurable: true, writable: true, value: function () {
          let out = ''
          for (let i = 0; i < this.length; i++) out += (this[i] < 16 ? '0' : '') + this[i].toString(16)
          return out
        } }) } catch (e) { /* 冻结原型 */ }
      }
      if (typeof Uint8Array.prototype.toBase64 !== 'function') {
        try { Object.defineProperty(Uint8Array.prototype, 'toBase64', { configurable: true, writable: true, value: function () {
          let bin = ''
          for (let i = 0; i < this.length; i++) bin += String.fromCharCode(this[i])
          return btoa(bin)
        } }) } catch (e) { /* 冻结原型 */ }
      }
      if (typeof Uint8Array.fromHex !== 'function') {
        try { Object.defineProperty(Uint8Array, 'fromHex', { configurable: true, writable: true, value: function (hex) {
          const len = hex.length >> 1, arr = new Uint8Array(len)
          for (let i = 0; i < len; i++) arr[i] = parseInt(hex.substr(i * 2, 2), 16)
          return arr
        } }) } catch (e) { /* 冻结构造器 */ }
      }
      if (typeof Uint8Array.fromBase64 !== 'function') {
        try { Object.defineProperty(Uint8Array, 'fromBase64', { configurable: true, writable: true, value: function (b64) {
          const bin = atob(b64), arr = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
          return arr
        } }) } catch (e) { /* 冻结构造器 */ }
      }
    }
    const React = require('react')
    const h = React.createElement

    /** 注入脚本暴露的打开函数名。 */
    const OPEN_GLOBAL = '__DSH_GATEWAY_OPEN__'
    const POLL_MS = 10000
    /**
     * 单次探测的上限。
     *
     * [keepalive-20261115] 这里原来没有超时，是「网关 离线」挂着不走的第一原因：
     * 隧道空闲一段时间后（设备睡眠、切网、NAT 映射老化）TCP 会变成半开，请求既
     * 不失败也不返回，一直挂到浏览器/系统自己的超时（几十秒到两分钟）。readState()
     * 的 Promise 不 settle，setState 就不更新，界面冻结在最后一次判定上——如果那
     * 次正好是红点，就一直红着，只有刷新页面能把挂起的请求 abort 掉才恢复。
     */
    const FETCH_TIMEOUT_MS = 5000
    /**
     * 连续几次探不到才改判红点。
     *
     * [keepalive-20261115] 一次采样失败就翻红，等于把「每 10 秒一次的瞬时抖动」直接
     * 画成「离线」。真实链路抖一次不该红，连续两次（约 20 秒）没答话才算断。
     */
    const FAIL_THRESHOLD = 2

    /**
     * 带超时地取一个 JSON 端点。
     * @param {string} path - 端点路径。
     * @returns {Promise<object|null>} 解析后的对象；非 2xx、解析失败、超时、断网一律 null。
     */
    async function fetchJson(path) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller === null ? null : setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      try {
        const response = await fetch(path, {
          headers: { accept: 'application/json' },
          cache: 'no-store',
          ...(controller === null ? {} : { signal: controller.signal }),
        })
        return response.ok ? await response.json() : null
      } catch {
        return null
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    /**
     * 读一次网关状态；网关模式下顺带量一次延迟。
     *
     * `attempted: false` 表示这一次根本没探到（网络层没答话）。调用方遇到它应当保留
     * 上一次判定，而不是把它当成「离线」——原来的实现把「状态接口拿不到」直接写成
     * `{ ok: false }`，既丢掉 target 让界面翻成「本机」，又在网关模式下凭空造红点。
     * @param {object} previous - 上一次成功拿到的判定。
     * @returns {Promise<{ target?: string, ok?: boolean, ms?: number, upstream?: string, attempted?: boolean }>} 状态。
     */
    async function readState(previous) {
      const status = await fetchJson('/_gateway/status')
      if (status === null) return { ...previous, attempted: false }
      if (status.target !== 'gateway') return { target: 'local', ok: true, attempted: true }
      const ping = await fetchJson('/_gateway/ping')
      if (ping === null || ping.ok !== true) {
        return { target: 'gateway', ok: false, upstream: status.upstream, attempted: true }
      }
      return { target: 'gateway', ok: true, ms: ping.ms, upstream: status.upstream, attempted: true }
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
        let fails = 0
        let last = {}
        const run = () => {
          if (typeof document !== 'undefined' && document.hidden) return
          void readState(last).then((next) => {
            if (!alive) return
            const clean = next.attempted !== false && next.ok !== false
            if (clean) {
              fails = 0
              last = next
              setState(next)
              return
            }
            fails += 1
            // 只有连续失败到阈值才让界面翻红/翻灰，单次抖动保留上一次的读数。
            if (fails >= FAIL_THRESHOLD) {
              last = next
              setState(next)
            }
          })
        }
        // 回到前台立刻补一次：原来的实现只在 10 秒节拍上跑，切回来时卡片上挂着的是
        // 几分钟前的旧状态，「看起来离线、等一会儿/刷一下才好」就是这么来的。
        const onVisible = () => { run() }
        run()
        const timer = setInterval(run, POLL_MS)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive = false
          clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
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
