/**
 * 服务端模式：自己的监听口 + 令牌门禁 + 归一化转发到本机 DSH。
 *
 * 同时向本机 Web 宿主注入胶囊脚本（index-inject）并注册控制面同源路由，
 * 让桌面端那边也能看到本机网关的地址、令牌与设备。
 */
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CONTROL_PREFIX, DSH_VERSION, GATEWAY_COOKIE, TOKEN_HEADER,
  authenticate, dshHome, findToken, loadDevices, loadOrCreateToken, publicDevice,
  saveDevices, shareAddresses, tokenList,
} from './config.js'
import { forwardHttp, loopbackBase, rewriteHeaders, tunnelUpgrade, upstreamCookie } from './upstream.js'
import { loginPage } from './pages.js'
import { handleControl } from './control.js'
import { EPOCH_SCRIPT, PILL_SCRIPT, POLYFILL_SCRIPT } from './pill.js'
import { sendText } from './respond.js'

/**
 * 服务端模式：起监听，认证后转发到本机 DSH。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {object} cfg - 配置。
 * @returns {() => void} 停止监听的清理函数。
 */
export function startServer(ctx, cfg, options = {}) {
  const tunnels = new Set()
  const state = {
    ctx,
    token: cfg.token ?? loadOrCreateToken(),
    cookie: undefined,
    cookieAt: 0,
    minting: undefined,
    warnedNoConnection: false,
    devices: loadDevices(),
    clients: 0,
    listenError: undefined,
    attempts: new Map(),
    epoch: undefined,
    epochAt: 0,
    epochBusy: undefined,
  }

  state.api = {
    snapshot: () => ({
      listen: `${cfg.listenHost}:${cfg.listenPort}`,
      addresses: shareAddresses(cfg),
      listenError: state.listenError,
      dsh: DSH_VERSION,
      hostToken: state.token,
      clients: state.clients,
      devices: state.devices.map(publicDevice),
    }),
    status: async () => {
      const clients = await new Promise((resolve) => {
        try {
          server.getConnections((error, count) => { resolve(error === null ? count : 0) })
        } catch {
          resolve(0)
        }
      })
      const snap = state.api.snapshot()
      return {
        mode: 'server',
        switchable: false,
        listen: snap.listen,
        addresses: snap.addresses,
        token: snap.hostToken,
        clients,
        devices: snap.devices,
        upstream: undefined,
      }
    },
    rotateToken: () => {
      state.token = crypto.randomBytes(24).toString('base64url')
      try {
        const file = join(dshHome(), 'dsh-gateway', 'token.txt')
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, `${state.token}\n`, { mode: 0o600 })
      } catch (error) {
        console.warn(`[dsh-gateway] cannot persist new token: ${error.message}`)
      }
      return state.token
    },
    addDevice: (name) => {
      const device = {
        id: crypto.randomBytes(6).toString('hex'),
        name: String(name ?? '').trim().slice(0, 40) || `device-${Date.now().toString(36)}`,
        token: crypto.randomBytes(24).toString('base64url'),
        createdAt: new Date().toISOString(),
      }
      state.devices.push(device)
      saveDevices(state.devices)
      return device
    },
    revokeDevice: (id) => {
      state.devices = state.devices.filter((device) => device.id !== id)
      saveDevices(state.devices)
    },
  }

  const standalone = options.standalone !== false
  // 服务器端也注入同一段胶囊脚本：本机界面右下角显示监听地址、连接数、令牌。
  if (standalone) ctx.effect(() => {
    const listener = (table) => {
      table.push({ kind: 'script', placement: 'body', text: POLYFILL_SCRIPT })
      table.push({ kind: 'script', placement: 'body', text: PILL_SCRIPT })
      // 网关页（远端浏览器）与桌面窗口拿到的是同一份外壳：把代次守望一起注进去，
      // 桌面重启或插件装卸后页面能自己整页重载，不用人工 Ctrl+Shift+R。
      if (cfg.mode === 'server' && cfg.autoReloadEpoch) {
        table.push({ kind: 'script', placement: 'body', text: EPOCH_SCRIPT })
      }
    }
    const off = ctx.on('webserver/index-inject', listener)
    return () => {
      if (typeof off === 'function') off()
    }
  }, 'dsh-gateway: server pill')

  // 让本机页面能同源访问管理面（网关监听在 10.0.0.2，页面在 127.0.0.1 的宿主上）。
  if (standalone) ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: CONTROL_PREFIX,
      auth: 'required',
      handler: (req, res) => {
        const url = new URL(req.url ?? '/', 'http://gateway.invalid')
        // 控制面出的任何异常都必须就地变成 500：漏出去会被宿主当成 fatal load failure 直接退进程。
        try {
          if (!handleControl(cfg, url, req, res, state, ctx.webServer?.port)) sendText(res, 404, 'not found\n')
        } catch (error) {
          console.error(`[dsh-gateway] control handler failed: ${error.message}`)
          if (!res.headersSent) sendText(res, 500, `dsh-gateway: ${error.message}\n`)
        }
      },
    }),
    'dsh-gateway: server control route',
  )

  const handleRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://gateway.invalid')
    try {
      if (handleControl(cfg, url, req, res, state, ctx.webServer?.port)) return
    } catch (error) {
      console.error(`[dsh-gateway] control handler failed: ${error.message}`)
      if (!res.headersSent) sendText(res, 500, `dsh-gateway: ${error.message}\n`)
      return
    }
    const via = authenticate(req, url, tokenList(state))
    if (via === null) {
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(loginPage('输入网关令牌。'))
        return
      }
      sendText(res, 401, 'dsh-gateway: missing or invalid gateway token\n', {
        [TOKEN_HEADER]: 'required',
      })
      return
    }
    if (via === 'query') {
      // 浏览器用 ?gw=<设备令牌> 首次进入时，cookie 记设备令牌本身，而不是主令牌。
      const issued = findToken(url.searchParams.get('gw'), tokenList(state)) ?? state.token
      url.searchParams.delete('gw')
      const target = `${url.pathname}${url.search}`
      res.writeHead(303, {
        location: target === '' ? '/' : target,
        'cache-control': 'no-store',
        'set-cookie': `${GATEWAY_COOKIE}=${issued}; Path=/; HttpOnly; SameSite=Lax${cfg.tls === undefined ? '' : '; Secure'}`,
      })
      res.end()
      return
    }
    void (async () => {
      const cookie = await upstreamCookie(ctx, state)
      const base = new URL(loopbackBase(ctx))
      const target = new URL(`${url.pathname}${url.search}`, base)
      const headers = rewriteHeaders(req.rawHeaders ?? [], target, cookie, undefined, undefined)
      forwardHttp(req, res, target, headers, {
        insecureTls: cfg.insecureTls,
        onUnauthorized: (retry) => {
          state.cookie = undefined
          void upstreamCookie(ctx, state).then((fresh) => {
            state.cookie = fresh
            retry()
          })
        },
        reheaders: () => rewriteHeaders(req.rawHeaders ?? [], target, state.cookie, undefined, undefined),
      })
    })().catch((error) => {
      if (!res.headersSent) sendText(res, 502, `dsh-gateway: ${error.message}\n`)
      else res.destroy(error)
    })
  }

  const handleUpgrade = (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://gateway.invalid')
    if (authenticate(req, url, tokenList(state)) === null) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n')
      return
    }
    void (async () => {
      const cookie = await upstreamCookie(ctx, state)
      const base = new URL(loopbackBase(ctx))
      const target = new URL(`${url.pathname}${url.search}`, base)
      tunnelUpgrade(req, socket, head, target, {
        cookie,
        insecureTls: cfg.insecureTls,
        tunnels,
        // 握手被上游 401 拒绝（cookie 过期/宿主换过签名）时换一枚再试一次。
        refreshCookie: async () => {
          state.cookie = undefined
          return upstreamCookie(ctx, state)
        },
      })
    })().catch((error) => {
      console.warn(`[dsh-gateway] upgrade failed: ${error.message}`)
      socket.destroy()
    })
  }

  const server = cfg.tls === undefined
    ? http.createServer(handleRequest)
    : https.createServer(cfg.tls, handleRequest)
  server.on('upgrade', handleUpgrade)
  // 长连接与 SSE：不要因为宿主默认的请求超时把正在生成的回答掐断。
  server.requestTimeout = 0
  server.headersTimeout = 60_000
  server.keepAliveTimeout = 65_000
  let disposed = false
  let retryTimer
  const listen = () => {
    server.listen(cfg.listenPort, cfg.listenHost, () => {
      state.listenError = undefined
      const address = server.address()
      const shown = typeof address === 'object' && address !== null ? `${address.address}:${address.port}` : String(address)
      console.log(`[dsh-gateway] serving ${cfg.tls === undefined ? 'http' : 'https'}://${shown} -> 127.0.0.1:${ctx.webServer?.port}`)
    })
  }
  server.on('error', (error) => {
    if (disposed) return
    state.listenError = error.message
    console.error(`[dsh-gateway] listen ${cfg.listenHost}:${cfg.listenPort} failed: ${error.message}; retrying in 15s`)
    // WireGuard 网卡可能比 DSH 起得晚（EADDRNOTAVAIL），端口也可能被上一个实例占着。
    // 不重试的话插件会一直哑着，直到用户手动重启应用。
    retryTimer = setTimeout(() => {
      try {
        server.close()
      } catch {
        // 没在监听时 close 会抛 ERR_SERVER_NOT_RUNNING，忽略即可。
      }
      listen()
    }, 15_000)
    retryTimer.unref?.()
  })
  listen()

  const countTimer = setInterval(() => {
    try {
      server.getConnections((error, count) => { if (error === null) state.clients = count })
    } catch { /* 服务器还没 listening */ }
  }, 5000)
  countTimer.unref?.()
  const dispose = () => {
    disposed = true
    clearInterval(countTimer)
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    // 升级过的 socket 不受 server.closeAllConnections() 管，必须自己掐。
    for (const socket of tunnels) socket.destroy()
    tunnels.clear()
    try {
      server.closeAllConnections?.()
      server.close()
    } catch (error) {
      console.warn(`[dsh-gateway] close failed: ${error.message}`)
    }
  }
  dispose.state = state
  return dispose
}
