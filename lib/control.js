/**
 * 控制面（`/_gateway/*`）：登录、状态、设备令牌、info/ping/epoch。
 *
 * 服务器端由本插件自己的监听口处理；switchable 模式在本机路由注册同一前缀，
 * 两边共用这一份处理器（switchControl 在 attach.js）。
 */
import http from 'node:http'
import https from 'node:https'
import {
  CONTROL_PREFIX, DSH_VERSION, GATEWAY_COOKIE, TOKEN_HEADER,
  authenticate, isLoopbackPeer, publicDevice, recordAttempt, tokenEquals, tokenList,
} from './config.js'
import { currentEpoch, fetchUpstreamInfo, probeUpstream } from './upstream.js'
import { clientStatusPage, loginPage, serverStatusPage } from './pages.js'
import { sendJson, sendText } from './respond.js'

/**
 * 处理控制面请求。
 * @param {object} cfg - 配置。
 * @param {URL} url - 请求地址。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @param {object} state - 运行状态。
 * @param {number | undefined} port - 本机 DSH 端口。
 * @returns {boolean} 是否已经处理完毕。
 */
export function handleControl(cfg, url, req, res, state, port) {
  if (!url.pathname.startsWith(CONTROL_PREFIX)) return false
  const secure = cfg.tls !== undefined
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`

  if (url.pathname === `${CONTROL_PREFIX}/login`) {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(loginPage('输入网关令牌。'))
      return true
    }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 4096) req.destroy()
    })
    req.on('end', () => {
      const submitted = new URLSearchParams(body).get('token') ?? ''
      const ok = tokenList(state).some((token) => tokenEquals(submitted, token))
      recordAttempt(state, req, ok)
      if (!ok) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(loginPage('令牌不对，再试一次。'))
        return
      }
      res.writeHead(303, {
        location: './',
        'cache-control': 'no-store',
        'set-cookie': `${GATEWAY_COOKIE}=${state.token}; ${cookieFlags}`,
      })
      res.end()
    })
    return true
  }

  if (url.pathname === `${CONTROL_PREFIX}/logout`) {
    res.writeHead(303, {
      location: `${CONTROL_PREFIX}/`,
      'cache-control': 'no-store',
      'set-cookie': `${GATEWAY_COOKIE}=; ${cookieFlags}; Max-Age=0`,
    })
    res.end()
    return true
  }

  if (url.pathname === `${CONTROL_PREFIX}/probe`) {
    if (cfg.mode !== 'client') {
      sendText(res, 404, 'only available in client mode\n')
      return true
    }
    const started = Date.now()
    const target = new URL('/', cfg.upstream)
    const client = target.protocol === 'https:' ? https : http
    const probe = client.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port === '' ? undefined : target.port,
        method: 'GET',
        path: '/',
        headers: {
          host: target.host,
          origin: target.origin,
          'sec-fetch-site': 'same-origin',
          ...(cfg.token === '' ? {} : { [TOKEN_HEADER]: cfg.token }),
        },
        rejectUnauthorized: cfg.insecureTls !== true,
      },
      (upstreamRes) => {
        upstreamRes.resume()
        sendText(res, 200, `upstream ${target.origin} answered HTTP ${upstreamRes.statusCode} in ${Date.now() - started}ms\n`)
      },
    )
    probe.on('error', (error) => {
      sendText(res, 502, `upstream ${target.origin} unreachable: ${error.message}\n`)
    })
    probe.end()
    return true
  }

  const authenticated = cfg.mode === 'server'
    ? authenticate(req, url, tokenList(state)) !== null || isLoopbackPeer(req)
    : true
  if (!authenticated) {
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(loginPage('先登录。'))
    return true
  }

  // 服务器端的管理面：状态、主令牌、设备令牌。只给本机页面与持有令牌的人用。
  if (cfg.mode === 'server' && state.api !== undefined) {
    const wantsJson = String(req.headers.accept ?? '').includes('application/json')
    if (url.pathname === `${CONTROL_PREFIX}/status` && wantsJson) {
      void state.api.status().then((value) => { sendJson(res, value) })
      return true
    }
    if (url.pathname === `${CONTROL_PREFIX}/devices`) {
      sendJson(res, { devices: state.devices.map(publicDevice) })
      return true
    }
    if (req.method === 'POST' && (url.pathname === `${CONTROL_PREFIX}/token`
      || url.pathname === `${CONTROL_PREFIX}/device`
      || url.pathname === `${CONTROL_PREFIX}/device/revoke`)) {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        body += chunk
        if (body.length > 8192) req.destroy()
      })
      req.on('end', () => {
        let input = {}
        try {
          input = body.trim() === '' ? {} : JSON.parse(body)
        } catch {
          sendText(res, 400, 'body must be JSON\n')
          return
        }
        try {
          if (url.pathname === `${CONTROL_PREFIX}/token`) {
            sendJson(res, { ok: true, token: state.api.rotateToken() })
            return
          }
          if (url.pathname === `${CONTROL_PREFIX}/device`) {
            sendJson(res, { ok: true, device: publicDevice(state.api.addDevice(input.name)) })
            return
          }
          state.api.revokeDevice(input.id)
          sendJson(res, { ok: true, devices: state.devices.map(publicDevice) })
        } catch (error) {
          sendText(res, 400, `${error.message}\n`)
        }
      })
      return true
    }
  }

  // 客户端用来量延迟的轻量端点：只回元信息，不碰 DSH。
  if (url.pathname === `${CONTROL_PREFIX}/info`) {
    sendJson(res, {
      ok: true,
      dsh: DSH_VERSION,
      mode: cfg.mode,
      host: cfg.listenHost,
      port: cfg.listenPort,
      node: process.version,
      pid: process.pid,
    })
    return true
  }

  // 客户端模式下的延迟探测：本机量一次到上游网关的往返。
  if (url.pathname === `${CONTROL_PREFIX}/ping`) {
    if (cfg.upstream === undefined) {
      // 网关自己是上游（mode: server），没有上一跳可量；直接给个明确的答案，不许往下走。
      sendJson(res, { ok: false, error: 'this host has no upstream (mode: server)', mode: cfg.mode })
      return true
    }
    const upstreamOrigin = cfg.upstream.origin
    void probeUpstream(cfg).then((result) => { sendJson(res, { ...result, upstream: upstreamOrigin }) })
    return true
  }

  // 页面代次：页面脚本拿外壳自带的 rev 与这里比对，不等就整页重载。
  if (url.pathname === `${CONTROL_PREFIX}/epoch`) {
    if (cfg.mode !== 'server' || state.ctx === undefined) {
      sendJson(res, { epoch: null })
      return true
    }
    void currentEpoch(state.ctx, state).then((epoch) => {
      sendJson(res, {
        epoch: epoch ?? null,
        pid: process.pid,
        port: state.ctx.webServer?.port ?? null,
      })
    }).catch((error) => {
      // 控制端点永远不许把异常交回请求处理器：那会让宿主当成 fatal 退出。
      sendJson(res, { epoch: null, error: error.message })
    })
    return true
  }

  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(cfg.mode === 'server' ? serverStatusPage(cfg, state, port ?? 0) : clientStatusPage(cfg))
  return true
}
