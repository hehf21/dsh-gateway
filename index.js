/**
 * dsh-gateway 宿主半边入口：只做装配与模式分发，业务逻辑在 lib/ 下。
 *
 * - `server`（主机/网关端）：在本机开一个自己的监听口（默认只给 WireGuard/局域网用），
 *   令牌认证通过后，把请求转发给本机 DSH 的 Web 宿主（127.0.0.1:<webServer.port>）。
 *   转发时把 Host / Origin / Cookie 归一化成上游回环身份，并从宿主的
 *   `webserver/entry-url` 事件换一枚本机 DSH 认可的 `dsh-auth-*` cookie。
 * - `client`（客户端）：只把本机 Web 宿主的 /api 请求与 WebSocket 转发到远端网关；
 *   桌面端窗口的静态资源仍由本机磁盘提供，所以窗口里看到的会话、工作区、插件合法地
 *   来自远端那台电脑。接管方式见 lib/attach.js 的说明。
 * - `switchable`：两种模式运行时来回切，选什么记在 switch.json 里。
 *
 * 模块地图：
 * - lib/config.js   配置解析、令牌与设备表、登录限流、地址工具
 * - lib/upstream.js cookie 铸造、代次探测、头重写、HTTP/WS 转发原语
 * - lib/control.js  /_gateway/* 控制面（登录、状态、设备、info/ping/epoch）
 * - lib/server.js   服务端监听与转发主循环
 * - lib/attach.js   客户端接管与可切换模式
 * - lib/pages.js    登录/状态页；lib/pill.js 注入界面的脚本正文（唯一真源）
 * - lib/respond.js  sendText/sendJson 小工具
 */
import { resolveConfig } from './lib/config.js'
import { startServer } from './lib/server.js'
import { attachClient, installSwitchable, waitForServer } from './lib/attach.js'
import { currentEpoch } from './lib/upstream.js'

/** 宿主半边在 Loader 里的标识。 */
export const name = 'gateway'

/** 依赖的宿主服务：本机 Web 宿主的端口与底层 http.Server。 */
export const inject = ['webServer']

/**
 * 安装插件。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主根上下文。
 * @param {object} [rawConfig] - cordis 配置。
 */
export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  if (cfg.mode === 'off') return

  if (cfg.mode === 'server') {
    ctx.effect(() => startServer(ctx, cfg), 'dsh-gateway: server')
    return
  }

  const local = new URL(`http://127.0.0.1:${ctx.webServer?.port ?? 0}`)
  if (cfg.upstream.hostname === local.hostname && cfg.upstream.port === String(ctx.webServer?.port)) {
    throw new Error('dsh-gateway: upstream points at this same host; that would loop forever')
  }

  if (cfg.mode === 'switchable') {
    installSwitchable(ctx, cfg)
    return
  }

  const abort = new AbortController()
  let detach
  ctx.effect(() => () => {
    abort.abort()
    detach?.()
  }, 'dsh-gateway: client')

  void (async () => {
    try {
      const server = await waitForServer(ctx, abort.signal)
      if (abort.signal.aborted) return
      const epochState = {}
      void currentEpoch(ctx, epochState)
      detach = attachClient(cfg, server, undefined, { localBundleRevs: () => epochState.bundleRevs })
    } catch (error) {
      if (!abort.signal.aborted) {
        console.error(`[dsh-gateway] client mode failed to attach: ${error.message}`)
      }
    }
  })()
}
