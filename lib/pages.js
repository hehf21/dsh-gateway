/** 登录与状态页（服务端/客户端/可切换三种形态共用一个样式）。 */
import { CONTROL_PREFIX } from './config.js'
import { localProtocol } from './upstream.js'

/** 登录/状态页共用的样式：只跟随系统明暗，不引外部资源。 */
const PAGE_STYLE = `
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 14px/1.6 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
    background: Canvas; color: CanvasText; }
  main { width: min(560px, 92vw); padding: 28px 30px; border: 1px solid color-mix(in srgb, CanvasText 18%, transparent);
    border-radius: 14px; }
  h1 { margin: 0 0 6px; font-size: 17px; }
  p { margin: 8px 0; color: color-mix(in srgb, CanvasText 72%, transparent); }
  code { font-family: ui-monospace, Consolas, monospace; background: color-mix(in srgb, CanvasText 8%, transparent);
    padding: 1px 5px; border-radius: 5px; }
  input { width: 100%; box-sizing: border-box; padding: 9px 11px; margin: 14px 0 10px; border-radius: 8px;
    border: 1px solid color-mix(in srgb, CanvasText 24%, transparent); background: transparent; color: inherit; font: inherit; }
  button { padding: 9px 18px; border-radius: 8px; border: 0; background: #3b6ef6; color: #fff; font: inherit; cursor: pointer; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 14px 0 0; }
  dt { color: color-mix(in srgb, CanvasText 60%, transparent); }
  dd { margin: 0; word-break: break-all; }
`

/**
 * 渲染一个最小页面。
 * @param {string} title - 标题。
 * @param {string} body - 正文 HTML。
 * @returns {string} 完整 HTML。
 */
export function renderPage(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${PAGE_STYLE}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`
}

/**
 * 登录页。
 * @param {string} message - 提示行。
 * @returns {string} HTML。
 */
export function loginPage(message) {
  return renderPage(
    'DSH 网关',
    `<p>${message}</p>
     <form method="post" action="${CONTROL_PREFIX}/login">
       <input name="token" type="password" autocomplete="off" placeholder="网关令牌" autofocus>
       <button type="submit">进入</button>
     </form>
     <p>令牌在主机端 <code>$DSH_HOME/dsh-gateway/token.txt</code>，或在主机端打开 <code>${CONTROL_PREFIX}/</code> 查看。</p>`,
  )
}

/**
 * 服务端模式的状态页。
 * @param {object} cfg - 配置。
 * @param {object} state - 运行状态。
 * @param {number} port - 本机 DSH 端口。
 * @returns {string} HTML。
 */
export function serverStatusPage(cfg, state, port) {
  const cookie = state.cookie === undefined ? '尚未铸造' : `已铸造（${new Date(state.cookieAt).toLocaleString('zh-CN')}）`
  return renderPage(
    'DSH 网关（服务端）',
    `<p>这台电脑的 DSH 已对外提供网关。其他电脑装同一个插件、切 <code>client</code> 模式指向本机即可。</p>
     <dl>
       <dt>监听</dt><dd><code>${cfg.listenHost}:${cfg.listenPort}</code></dd>
       <dt>本机 DSH</dt><dd><code>${localProtocol({ webServer: { protocol: cfg.tls === undefined ? 'http:' : 'https:' } })}//127.0.0.1:${port}</code></dd>
       <dt>上游凭据</dt><dd>${cookie}</dd>
     </dl>
     <p>客户端配置：<code>mode: client</code> + <code>upstream: ${cfg.tls === undefined ? 'http' : 'https'}://&lt;本机地址&gt;:${cfg.listenPort}</code>
        + <code>upstreamToken: &lt;令牌&gt;</code>。</p>`,
  )
}

/**
 * 客户端模式的状态页。
 * @param {object} cfg - 配置。
 * @returns {string} HTML。
 */
export function clientStatusPage(cfg) {
  return renderPage(
    'DSH 网关（客户端）',
    `<p>本机桌面端已接管：所有请求转发到远端网关，窗口里的会话/工作区/插件都来自远端。</p>
     <dl>
       <dt>上游</dt><dd><code>${cfg.upstream.origin}</code></dd>
       <dt>令牌</dt><dd>${cfg.token === '' ? '未配置（上游会拒绝）' : '已配置'}</dd>
       <dt>连通性</dt><dd><a href="${CONTROL_PREFIX}/probe">点此探测</a></dd>
     </dl>`,
  )
}

/**
 * 浏览器里直接打开 /_gateway/ 时的状态页。
 * @param {object} cfg - 配置。
 * @param {object} state - { target }。
 * @returns {string} HTML。
 */
export function switchPage(cfg, state) {
  const target = state.target === 'gateway' ? '网关' : '本机'
  return renderPage(
    'DSH 网关（可切换）',
    `<p>当前：<strong>${target}</strong> 模式。桌面端右下角的小胶囊也能切。</p>
     <dl>
       <dt>上游</dt><dd><code>${cfg.upstream.origin}</code></dd>
       <dt>切换</dt><dd><a href="#" onclick="fetch('/_gateway/switch',{method:'POST',headers:{'content-type':'application/json'},body:'{\\'target\\':\\'local\\'}'}).then(()=>location.reload())">回本机</a>
         · <a href="#" onclick="fetch('/_gateway/switch',{method:'POST',headers:{'content-type':'application/json'},body:'{\\'target\\':\\'gateway\\'}'}).then(()=>location.reload())">去网关</a></dd>
     </dl>`,
  )
}
