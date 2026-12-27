/**
 * 上游身份铸造与转发原语：cookie 铸造、代次探测、头重写、HTTP 转发、升级隧道。
 *
 * 与 DSH 内部表面的接触点只有两处，都收在这里：
 * - 启动令牌：0.3.x 走 `webserver/entry-url` 事件拿 {label,url,open} 条目中的 token；
 * - 上游 cookie：拿带令牌的回环地址请求一次根路径，从 303 的 Set-Cookie 里取。
 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { CONTROL_PREFIX, TOKEN_HEADER } from './config.js'
import { sendText } from './respond.js'

/** 转发时必须丢掉的逐跳头：它们描述的是"我们这一跳"，不能带给上游。 */
const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
])

/** 普通请求重写时丢弃的头（Host/Origin/Cookie 单独重建）。 */
const REWRITE_DROP = new Set([
  ...HOP_HEADERS,
  'host',
  'origin',
  'cookie',
  'referer',
  'sec-fetch-site',
  TOKEN_HEADER,
])

/** WebSocket 透传时丢弃的头；connection / upgrade 必须保留，否则上游不认升级。 */
const TUNNEL_DROP = new Set([
  'host',
  'origin',
  'cookie',
  'referer',
  'sec-fetch-site',
  TOKEN_HEADER,
  'proxy-connection',
])

/** 上游 cookie 的缓存时长：cookie 本身有效期由 DSH 决定（默认 30 天），这里只做兜底刷新。 */
const COOKIE_TTL_MS = 6 * 60 * 60 * 1000

/** 代次探测的缓存时长：页面每 10 秒问一次，这里压到 8 秒，免得每次轮询都去拉一遍外壳。 */
const EPOCH_TTL_MS = 8 * 1000

/** 本机 DSH Web 宿主的协议（0.2.1 起支持 https 监听）。 */
export function localProtocol(ctx) {
  const protocol = ctx.webServer?.protocol
  return protocol === 'https:' ? 'https:' : 'http:'
}

/** 本机 DSH Web 宿主的回环地址，转发与 cookie 铸造都以它为身份。 */
export function loopbackBase(ctx) {
  const port = ctx.webServer?.port
  if (!Number.isInteger(port) || port <= 0) throw new Error('dsh-gateway: local webServer port is not ready')
  return `${localProtocol(ctx)}//127.0.0.1:${port}`
}

/**
 * 本进程的启动令牌缓存。
 *
 * DSH 0.3 把 `<base>/?token=<启动令牌>` 挂在 `webserver/entry-url` 事件上，
 * 令牌本身由 host-authentication-token 持有，插件只能从这里要。
 */
const launchTokenCache = new WeakMap()

/**
 * 向本进程要一枚启动令牌。
 *
 * DSH 0.2.x 的 `connection.authenticatedUrl()` 在 0.3 里已经没了；等价物是
 * `webserver/entry-url` 事件给出的入口地址，令牌就在它的 `token` 查询参数里。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {string} base - 本机回环地址（只用来对齐入口地址）。
 * @returns {string | undefined} 启动令牌。
 */
export function launchToken(ctx, base) {
  const cached = launchTokenCache.get(ctx)
  if (cached !== undefined) return cached
  const entries = []
  const collect = (call) => {
    try {
      call()
    } catch {
      // 事件缺失或 emit 签名不同：换一种调用再试，两次都失败就当拿不到。
    }
  }
  collect(() => ctx.emit(ctx.webServer, 'webserver/entry-url', base, entries))
  if (entries.length === 0) collect(() => ctx.emit('webserver/entry-url', base, entries))
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || typeof entry.url !== 'string') continue
    try {
      const token = new URL(entry.url).searchParams.get('token')
      if (typeof token === 'string' && token !== '') {
        launchTokenCache.set(ctx, token)
        return token
      }
    } catch {
      // 不是合法 URL，跳过这一条。
    }
  }
  return undefined
}

/**
 * 换一枚本机 DSH 认可的 `dsh-auth-*` cookie。
 *
 * 拿带启动令牌的地址请求一次根路径，从 303 响应里取 Set-Cookie。签名与
 * authority 绑定规则全部由 DSH 自己决定，这里不复制格式，所以跟着 DSH 升级
 * 也不会失效 —— 需要跟着变的只有"令牌从哪来"这一层。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {object} state - 本插件的可变状态（缓存 cookie）。
 * @returns {Promise<string | undefined>} `name=value` 形式的 Cookie 值。
 */
export async function upstreamCookie(ctx, state) {
  if (state.cookie !== undefined && Date.now() - state.cookieAt < COOKIE_TTL_MS) return state.cookie
  if (state.minting !== undefined) return state.minting
  state.minting = (async () => {
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    let url
    if (typeof connection?.authenticatedUrl === 'function') {
      // DSH 0.2.x：connection 服务直接给出带启动令牌的地址。
      url = connection.authenticatedUrl(loopbackBase(ctx))
    } else {
      // DSH 0.3+：令牌改从 webserver/entry-url 上取，地址自己拼。
      const base = loopbackBase(ctx)
      const token = launchToken(ctx, base)
      if (token === undefined) {
        if (!state.warnedNoConnection) {
          state.warnedNoConnection = true
          console.warn('[dsh-gateway] cannot discover the DSH launch token; forwarding without an upstream cookie')
        }
        return undefined
      }
      url = `${base}/?token=${encodeURIComponent(token)}`
    }
    const response = await fetch(url, { redirect: 'manual' })
    const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    const minted = cookies.find((value) => value.startsWith('dsh-auth-'))
    if (minted === undefined) {
      console.warn(`[dsh-gateway] upstream refused to mint a cookie (HTTP ${response.status})`)
      return undefined
    }
    state.cookie = minted.split(';')[0]
    state.cookieAt = Date.now()
    return state.cookie
  })()
    .catch((error) => {
      console.warn(`[dsh-gateway] cookie minting failed: ${error.message}`)
      return undefined
    })
    .finally(() => {
      state.minting = undefined
    })
  return state.minting
}

/**
 * 从 DSH 外壳 HTML 里抽这一代的代次标识。
 *
 * 外壳里的 `window.__DSH_BOOT__` 带一个 `rev` 字段，它就是这一代 bundle 清单的标识；
 * 桌面重启、插件装卸都会换一个值。抽不到就返回 undefined（宁可不动，也不要拿整页
 * 内容的哈希当代次——外壳里有每次请求都变的令牌，那样会一直误判成换代）。
 * @param {string} html - 上游根路径的 HTML。
 * @returns {string | undefined} 代次标识。
 */
export function extractEpoch(html) {
  // 外壳里的写法是 globalThis["__DSH_BOOT__"] = { "rev": … }，中间隔着引号和方括号，
  // 所以不能只匹配 `__DSH_BOOT__ =`。
  const match = /__DSH_BOOT__[\s\S]{0,40}?=\s*\{[\s\S]{0,600}?"rev"\s*:\s*"([0-9A-Za-z_.:-]{4,})"/.exec(html)
  return match === null ? undefined : match[1]
}

/**
 * 问一次上游当前这一代的代次标识。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {object} state - 本插件状态（缓存代次与 cookie）。
 * @returns {Promise<string | undefined>} 代次标识；探测失败时返回上一次的值。
 */
export async function currentEpoch(ctx, state) {
  if (state.epoch !== undefined && Date.now() - state.epochAt < EPOCH_TTL_MS) return state.epoch
  if (state.epochBusy !== undefined) return state.epochBusy
  state.epochBusy = (async () => {
    const base = loopbackBase(ctx)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cookie = await upstreamCookie(ctx, state)
      const headers = cookie === undefined ? {} : { cookie }
      let response
      try {
        response = await fetch(`${base}/`, { headers, redirect: 'manual' })
      } catch (error) {
        console.warn(`[dsh-gateway] epoch probe failed: ${error.message}`)
        return state.epoch
      }
      if (response.status === 401) {
        // 宿主重启后旧 cookie 失效：丢掉重铸，再来一次。
        state.cookie = undefined
        continue
      }
      if (response.status !== 200) return state.epoch
      const html = await response.text()
      const epoch = extractEpoch(html)
      if (epoch !== undefined) {
        state.epoch = epoch
        state.epochAt = Date.now()
        // 外壳里每个 bundle 脚本 URL 都带自己的 rev：收齐成白名单，
        // 客户端接管时按它分流 /plugins（本机 rev 留本机、外来 rev 转上游）。
        const revs = new Set()
        for (const m of html.matchAll(/[?&]rev=([0-9a-f]{6,})/gi)) revs.add(m[1])
        if (revs.size > 0) state.bundleRevs = revs
      }
      return state.epoch
    }
    return state.epoch
  })()
    .catch((error) => {
      console.warn(`[dsh-gateway] epoch probe failed: ${error.message}`)
      return state.epoch
    })
    .finally(() => {
      state.epochBusy = undefined
    })
  return state.epochBusy
}

/**
 * 由原始请求头重建转发给上游的头：Host 归一化到上游、Origin 对齐、Cookie 换成铸好的。
 * @param {string[]} rawHeaders - 原始头（扁平数组）。
 * @param {URL} target - 上游地址。
 * @param {string | undefined} cookie - 铸好的上游 cookie。
 * @param {string | undefined} token - 客户端模式要带给网关的令牌。
 * @returns {Record<string, string | string[]>} 可交给 http.request 的头表。
 */
export function rewriteHeaders(rawHeaders, target, cookie, token, authorization) {
  const out = {}
  const cookies = []
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i].toLowerCase()
    const value = rawHeaders[i + 1]
    if (REWRITE_DROP.has(key)) continue
    if (key === 'accept-encoding') {
      out[key] = value
      continue
    }
    if (out[key] === undefined) out[key] = value
    else if (Array.isArray(out[key])) out[key].push(value)
    else out[key] = [out[key], value]
  }
  out.host = target.host
  out.origin = target.origin
  out['sec-fetch-site'] = 'same-origin'
  if (cookie !== undefined) out.cookie = cookie
  if (token !== undefined && token !== '') out[TOKEN_HEADER] = token
  if (authorization !== undefined && authorization !== '') out.authorization = authorization
  return out
}

/**
 * 把上游返回的绝对回环地址改写成相对地址，免得远程客户端被指回自己的 127.0.0.1。
 * @param {string} location - 上游 Location 头。
 * @param {URL} target - 上游地址。
 * @returns {string} 改写后的 Location。
 */
export function rewriteLocation(location, target) {
  try {
    const parsed = new URL(location, target)
    if (parsed.origin !== target.origin) return location
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return location
  }
}

/**
 * 探一次上游网关的 `/_gateway/info`，用往返时间当延迟读数。
 * 走的是真实的客户端→网关链路（不是本机回环），所以数字对得上实际手感。
 * @param {object} cfg - 配置。
 * @param {number} [timeoutMs] - 超时。
 * @returns {Promise<{ ok: boolean, ms?: number, status?: number, error?: string }>} 探测结果。
 */
export function probeUpstream(cfg, timeoutMs = 4000) {
  return new Promise((resolve) => {
    // server 模式没有 cfg.upstream：`new URL(path, undefined)` 会同步抛 Invalid URL，
    // 而这个函数在请求处理器里是 `void probeUpstream(...)` 调的——一次 GET /_gateway/ping
    // 就能让整个宿主 `fatal load failure` 退出（2026-12-13 实测崩了两次）。这里绝不许抛。
    let target
    try {
      target = new URL(`${CONTROL_PREFIX}/info`, cfg.upstream)
    } catch (error) {
      resolve({ ok: false, error: cfg.upstream === undefined ? 'this host has no upstream (mode: server)' : `bad upstream: ${error.message}` })
      return
    }
    const client = target.protocol === 'https:' ? https : http
    const started = process.hrtime.bigint()
    const request = client.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port === '' ? undefined : target.port,
        method: 'GET',
        path: target.pathname,
        headers: {
          host: target.host,
          accept: 'application/json',
          ...(cfg.token === '' || cfg.token === undefined ? {} : { [TOKEN_HEADER]: cfg.token }),
          ...(cfg.authorization === undefined ? {} : { authorization: cfg.authorization }),
        },
        rejectUnauthorized: cfg.insecureTls !== true,
      },
      (response) => {
        response.resume()
        response.on('end', () => {
          const ms = Number(process.hrtime.bigint() - started) / 1e6
          resolve({ ok: response.statusCode === 200, status: response.statusCode, ms: Math.round(ms) })
        })
      },
    )
    request.setTimeout(timeoutMs, () => { request.destroy(new Error('timeout')) })
    request.on('error', (error) => { resolve({ ok: false, error: error.message }) })
    request.end()
  })
}

/** 401 重试时最多缓存多大的请求体；更大的上传直接流式转发，不做重试（免得重放空体）。 */
const RETRY_BODY_LIMIT = 8 * 1024 * 1024

/**
 * 请求是否确实带了请求体（有长度的体或 chunked）。
 * @param {import('node:http').IncomingMessage} req - 客户端请求。
 * @returns {boolean} 是否有体。
 */
function requestHasBody(req) {
  const length = Number(req.headers['content-length'])
  return (Number.isFinite(length) && length > 0) || req.headers['transfer-encoding'] !== undefined
}

/**
 * 普通 HTTP 转发（含 SSE：直接 pipe，不缓冲）。
 *
 * 上游回 401（宿主 cookie 过期/重启）时用 options.onUnauthorized 换新凭据并重试一次。
 * [fix-20261227] 重试必须重放请求体：第一次转发已经把 IncomingMessage 读干，直接再
 * pipe 会给上游送一个空体（实测 POST /api/post 变成 `POST:`，上游按缺参报错）。所以对
 * 声明了 content-length 且不超过 RETRY_BODY_LIMIT 的请求，先完整收进内存，重试时用
 * upstream.end(buffer) 原样重放；超限或 chunked 的上传保持流式、不重试，把 401 原样交给
 * 客户端（绝不把空体重试出去）。
 * @param {import('node:http').IncomingMessage} req - 客户端请求。
 * @param {import('node:http').ServerResponse} res - 客户端响应。
 * @param {URL} target - 目标地址（含 path 与 query）。
 * @param {Record<string, string | string[]>} headers - 已重写的头。
 * @param {object} options - { insecureTls, onUnauthorized, reheaders, retried?, replayBody? }。
 */
export function forwardHttp(req, res, target, headers, options) {
  const secure = target.protocol === 'https:'
  const client = secure ? https : http
  const replay = options.replayBody
  const declared = Number(req.headers['content-length'])
  const captureBody = replay === undefined
    && typeof options.onUnauthorized === 'function'
    && options.retried !== true
    && Number.isFinite(declared) && declared > 0 && declared <= RETRY_BODY_LIMIT
  if (captureBody) {
    const chunks = []
    let clientGone = false
    res.on('close', () => { if (!res.writableFinished) clientGone = true })
    req.on('error', () => { clientGone = true })
    req.on('data', (chunk) => { chunks.push(chunk) })
    req.on('end', () => {
      if (clientGone || res.writableEnded || res.destroyed) return
      const body = Buffer.concat(chunks)
      chunks.length = 0
      forwardHttp(req, res, target, headers, { ...options, replayBody: body })
    })
    return
  }
  const upstream = client.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? undefined : target.port,
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers,
      rejectUnauthorized: options.insecureTls !== true,
    },
    (upstreamRes) => {
      const status = upstreamRes.statusCode ?? 502
      const mayReplayBody = replay !== undefined || !requestHasBody(req)
      if (status === 401 && options.onUnauthorized !== undefined && options.retried !== true && mayReplayBody) {
        upstreamRes.resume()
        options.onUnauthorized(() => {
          forwardHttp(req, res, target, options.reheaders(), { ...options, retried: true, replayBody: replay })
        })
        return
      }
      const out = { ...upstreamRes.headers }
      // 逐跳头留给这一跳的 Node 自己决定；把上游的连接管理头原样透传给客户端会干扰 keep-alive/分块。
      delete out.connection
      delete out['keep-alive']
      delete out['proxy-connection']
      delete out.upgrade
      delete out['transfer-encoding']
      delete out.te
      delete out.trailer
      if (typeof out.location === 'string') out.location = rewriteLocation(out.location, target)
      res.writeHead(status, upstreamRes.statusMessage, out)
      upstreamRes.pipe(res)
    },
  )
  upstream.on('error', (error) => {
    if (res.headersSent) {
      res.destroy(error)
      return
    }
    sendText(res, 502, `dsh-gateway: upstream ${target.origin} failed: ${error.message}\n`)
  })
  // 客户端中途断开（关标签页/断网）时把上游请求也掐掉，别让它在后台空跑完。
  res.on('close', () => { if (!res.writableFinished) upstream.destroy() })
  req.on('aborted', () => { upstream.destroy() })
  if (replay !== undefined) upstream.end(replay)
  else req.pipe(upstream)
}

/**
 * WebSocket / 其它升级协议的透明隧道：原始 TCP 透传，只重写握手头。
 * 用原始 socket 而不是解析 101 握手，是为了让 Sec-WebSocket-* 与上游的扩展协商原样往返。
 *
 * [fix-20261227] HTTP 的 401 会自动换 cookie 重试，升级握手原先没有这条路：宿主 cookie
 * 过期后第一次 WS 升级拿着旧 cookie 被上游 401 顶回来，浏览器只看到 socket 被关。
 * 现在先窥探上游响应头（不消费对话内容）：401 且给了 refreshCookie 就换一枚 cookie
 * 重试一次；其它任何响应原样交给客户端。
 * @param {import('node:http').IncomingMessage} req - 升级请求。
 * @param {import('node:net').Socket} socket - 客户端 socket。
 * @param {Buffer | undefined} head - 握手后已读到的客户端字节。
 * @param {URL} target - 目标地址。
 * @param {object} options - { cookie, token, insecureTls, tunnels, refreshCookie? }。
 */
export function tunnelUpgrade(req, socket, head, target, options) {
  const secure = target.protocol === 'https:'
  const port = Number(target.port === '' ? (secure ? 443 : 80) : target.port)
  let closed = false
  let active = null
  let retried = false
  options.tunnels?.add(socket)

  const shutdown = () => {
    if (closed) return
    closed = true
    options.tunnels?.delete(socket)
    if (active !== null) {
      options.tunnels?.delete(active)
      active.destroy()
    }
    socket.destroy()
  }
  socket.on('error', shutdown)
  // http.Server 的 socket 是 allowHalfOpen 的：对端发 FIN 只会触发 end，不会触发 close，
  // 只挂 close 会让上游那条连接一直挂着，直到 TCP 超时。
  socket.on('end', shutdown)
  socket.on('close', shutdown)

  const connect = (cookie) => {
    if (closed || socket.destroyed) return
    const conn = secure
      ? tls.connect({
        host: target.hostname,
        port,
        servername: target.hostname,
        rejectUnauthorized: options.insecureTls !== true,
      })
      : net.connect({ host: target.hostname, port })
    active = conn
    options.tunnels?.add(conn)
    let passed = false
    let superseded = false
    const fail = () => {
      if (superseded || closed) return
      shutdown()
    }
    conn.on('error', fail)
    conn.on('end', fail)
    conn.on('close', fail)

    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      if (passed || superseded || closed) return
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
      const lineEnd = buf.indexOf('\r\n')
      if (lineEnd === -1) return
      const headerEnd = buf.indexOf('\r\n\r\n')
      if (headerEnd === -1) {
        if (buf.length > 65536) fail()
        return
      }
      const statusLine = buf.subarray(0, lineEnd).toString('latin1')
      if (!retried && /^HTTP\/1\.[01] 401\b/.test(statusLine) && typeof options.refreshCookie === 'function') {
        retried = true
        superseded = true
        conn.removeListener('data', onData)
        conn.destroy()
        if (active === conn) active = null
        options.tunnels?.delete(conn)
        Promise.resolve()
          .then(() => options.refreshCookie())
          .then((fresh) => { if (!closed) connect(fresh ?? cookie) })
          .catch(() => shutdown())
        return
      }
      passed = true
      conn.removeListener('data', onData)
      if (closed || socket.destroyed) return
      socket.write(buf)
      conn.pipe(socket)
      socket.pipe(conn)
    }
    conn.on('data', onData)
    conn.on(secure ? 'secureConnect' : 'connect', () => {
      if (closed || active !== conn) return
      const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`, `Host: ${target.host}`]
      const raw = req.rawHeaders ?? []
      for (let i = 0; i < raw.length; i += 2) {
        if (TUNNEL_DROP.has(raw[i].toLowerCase())) continue
        lines.push(`${raw[i]}: ${raw[i + 1]}`)
      }
      lines.push(`Origin: ${target.origin}`, 'Sec-Fetch-Site: same-origin')
      if (cookie !== undefined) lines.push(`Cookie: ${cookie}`)
      if (options.token !== undefined && options.token !== '') lines.push(`${TOKEN_HEADER}: ${options.token}`)
      if (options.authorization !== undefined && options.authorization !== '') lines.push(`Authorization: ${options.authorization}`)
      conn.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head !== undefined && head.length > 0) conn.write(head)
    })
  }
  connect(options.cookie)
}

/**
 * 取一次上游网关的 `/_gateway/info`（JSON）。
 *
 * switchControl 的 ping 端点靠它拿远端 DSH 版本显示在胶囊上；原实现误以为
 * 浏览器侧的同名函数在宿主也存在，一直被 try/catch 吞成 undefined。
 * @param {object} cfg - 配置（upstream/token/authorization/insecureTls）。
 * @param {number} [timeoutMs] - 超时。
 * @returns {Promise<object | undefined>} 解析后的 info 对象，拿不到就 undefined，绝不抛。
 */
export function fetchUpstreamInfo(cfg, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let target
    try {
      target = new URL(`${CONTROL_PREFIX}/info`, cfg.upstream)
    } catch {
      resolve(undefined)
      return
    }
    const client = target.protocol === 'https:' ? https : http
    const request = client.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port === '' ? undefined : target.port,
        method: 'GET',
        path: target.pathname,
        headers: {
          host: target.host,
          accept: 'application/json',
          ...(cfg.token === '' || cfg.token === undefined ? {} : { [TOKEN_HEADER]: cfg.token }),
          ...(cfg.authorization === undefined ? {} : { authorization: cfg.authorization }),
        },
        rejectUnauthorized: cfg.insecureTls !== true,
      },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          body += chunk
          if (body.length > 65536) request.destroy()
        })
        response.on('end', () => {
          if (response.statusCode !== 200) {
            resolve(undefined)
            return
          }
          try {
            const parsed = JSON.parse(body)
            resolve(parsed !== null && typeof parsed === 'object' ? parsed : undefined)
          } catch {
            resolve(undefined)
          }
        })
      },
    )
    request.setTimeout(timeoutMs, () => { request.destroy(new Error('timeout')) })
    request.on('error', () => resolve(undefined))
    request.end()
  })
}
