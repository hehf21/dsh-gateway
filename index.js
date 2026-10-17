/**
 * dsh-gateway 宿主半边。
 *
 * 两种角色，同一个插件：
 *
 * - `server`（主机/网关端）：在本机开一个自己的监听口（默认只给 WireGuard/局域网用），
 *   令牌认证通过后，把请求转发给本机 DSH 的 Web 宿主（127.0.0.1:<webServer.port>）。
 *   转发时把 Host / Origin / Cookie 归一化成上游回环身份，并用 `ctx.connection.authenticatedUrl`
 *   换一枚本机 DSH 认可的 `dsh-auth-*` cookie —— 不自己实现签名，避免跟着版本改格式。
 *
 * - `client`（客户端）：不动 DSH 的业务逻辑，只把本机 Web 宿主收到的全部请求
 *   （HTTP + WebSocket upgrade）转发到远端网关。桌面端窗口的静态资源仍由本机磁盘提供，
 *   所以窗口里看到的会话、工作区、插件全部来自远端那台电脑。
 *
 * 客户端模式必须接管本机 http.Server 的 request / upgrade 监听器：DSH 的路由表按
 * exact → 最长前缀 → fallback 匹配，没有"整站接管"的注册位，`registerFallback` 也
 * 抢不过 `/api` 这类具名路由。接管是可逆的：卸载时把原监听器按原顺序装回去。
 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'

/** 宿主半边在 Loader 里的标识。 */
export const name = 'gateway'

/** 依赖的宿主服务：本机 Web 宿主的端口与底层 http.Server。 */
export const inject = ['webServer']

/** 客户端/服务端用来带令牌的请求头。 */
const TOKEN_HEADER = 'x-dsh-gateway-token'

/** 浏览器登录后落盘的 cookie 名。 */
const GATEWAY_COOKIE = 'dsh_gw'

/** 插件自己的控制面路径前缀（不转发到上游）。 */
const CONTROL_PREFIX = '/_gateway'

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

/** 读一个非空环境变量（用于从启动快捷方式覆盖 profile 配置）。 */
function envValue(name) {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * 解析并校验插件配置。配置错了直接抛，让 Loader 把插件标红，而不是静默半残。
 *
 * 环境变量优先于 profile 里的 config，这样"本机模式 / 网关模式"可以从两个快捷方式启动，
 * 不用每次改 YAML 再 pnpm install：
 *   DSH_GATEWAY_MODE=off|server|client
 *   DSH_GATEWAY_UPSTREAM / DSH_GATEWAY_TOKEN
 *   DSH_GATEWAY_LISTEN_HOST / DSH_GATEWAY_LISTEN_PORT
 * @param {object | undefined} raw - cordis.patch.yml 里这一行的 config。
 * @returns {object} 规范化后的配置。
 */
function resolveConfig(raw) {
  const cfg = withFileConfig(raw ?? {})
  const mode = envValue('DSH_GATEWAY_MODE') ?? cfg.mode ?? 'off'
  if (!['off', 'server', 'client', 'switchable'].includes(mode)) {
    throw new Error(`dsh-gateway: mode must be off | server | client | switchable, got ${JSON.stringify(mode)}`)
  }
  if (mode === 'off') return { mode }

  const insecureTls = cfg.insecureTls === true

  if (mode === 'server') {
    const listenPort = Number(envValue('DSH_GATEWAY_LISTEN_PORT') ?? cfg.listenPort ?? 18899)
    if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
      throw new Error(`dsh-gateway: listenPort must be 0-65535, got ${JSON.stringify(cfg.listenPort)}`)
    }
    const rawToken = envValue('DSH_GATEWAY_TOKEN') ?? cfg.token
    return {
      mode,
      insecureTls,
      listenHost: String(envValue('DSH_GATEWAY_LISTEN_HOST') ?? cfg.listenHost ?? '127.0.0.1'),
      listenPort,
      token: typeof rawToken === 'string' && rawToken.trim() !== '' ? rawToken.trim() : undefined,
      tls: resolveTls(cfg.tls),
    }
  }

  const upstreamRaw = envValue('DSH_GATEWAY_UPSTREAM') ?? cfg.upstream
  if (typeof upstreamRaw !== 'string' || upstreamRaw.trim() === '') {
    throw new Error('dsh-gateway: client mode requires config.upstream (e.g. http://10.0.0.2:18899)')
  }
  let upstream
  try {
    upstream = new URL(upstreamRaw.trim())
  } catch {
    throw new Error(`dsh-gateway: upstream is not a URL: ${upstreamRaw}`)
  }
  if (!['http:', 'https:'].includes(upstream.protocol)) {
    throw new Error(`dsh-gateway: upstream must be http(s), got ${upstream.protocol}`)
  }
  const token = envValue('DSH_GATEWAY_TOKEN') ?? cfg.upstreamToken ?? cfg.token
  return {
    mode,
    insecureTls,
    upstream,
    token: typeof token === 'string' ? token.trim() : '',
    serveLocal: cfg.serveLocal !== false,
    // 可选：给上游带的固定 Authorization（例如走已有的 HTTPS 代理时用 Basic）。
    authorization: envValue('DSH_GATEWAY_UPSTREAM_AUTHORIZATION')
      ?? (typeof cfg.upstreamAuthorization === 'string' && cfg.upstreamAuthorization.trim() !== ''
        ? cfg.upstreamAuthorization.trim()
        : undefined),
  }
}

/**
 * 读 TLS 证书配置；不配就返回 undefined（走明文，交给 WireGuard / 前置代理加密）。
 * @param {object | undefined} raw - { cert, key } 路径。
 * @returns {{ cert: Buffer, key: Buffer } | undefined} 证书与私钥。
 */
function resolveTls(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw.cert !== 'string' || typeof raw.key !== 'string') {
    throw new Error('dsh-gateway: tls needs { cert, key } file paths')
  }
  return { cert: readFileSync(raw.cert), key: readFileSync(raw.key) }
}

/** 读 `~/.dsh/dsh-gateway/config.json`；读不到或坏掉就当空配置。 */
function readConfigFile() {
  try {
    const file = join(dshHome(), 'dsh-gateway', 'config.json')
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 合并配置来源：cordis 里的 config 优先，但 **mode 为 off/缺省时** 用配置文件里的整套设置。
 *
 * 桌面版在某些操作下会把 profile 的 cordis.patch.yml 整体重写成它自己管的几项，
 * 插件的 config 会跟着消失。所以持久配置放在 `~/.dsh/dsh-gateway/config.json`，
 * patch 只负责把这一行插件挂上。
 * @param {object} raw - cordis 配置。
 * @returns {object} 合并后的配置。
 */
function withFileConfig(raw) {
  const file = readConfigFile()
  if (file.mode === undefined) return raw
  const rawMode = raw.mode
  if (rawMode !== undefined && rawMode !== 'off') return raw
  const merged = { ...file, ...raw }
  merged.mode = file.mode
  for (const key of ['upstream', 'upstreamToken', 'insecureTls', 'upstreamAuthorization', 'listenHost', 'listenPort', 'token', 'tls']) {
    if (raw[key] === undefined && file[key] !== undefined) merged[key] = file[key]
  }
  return merged
}

/** 本机 DSH 的持久化目录（与 DSH 自身同源）。 */
function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/**
 * 读或生成网关令牌。配置文件里给了就用配置的，否则第一次生成后落盘，重启不变。
 * @returns {string} 令牌。
 */
function loadOrCreateToken() {
  const dir = join(dshHome(), 'dsh-gateway')
  const file = join(dir, 'token.txt')
  try {
    if (existsSync(file)) {
      const saved = readFileSync(file, 'utf8').trim()
      if (saved !== '') return saved
    }
  } catch {
    // 读不到就当没有：下面重新生成，落盘失败也只是重启换令牌。
  }
  const token = crypto.randomBytes(24).toString('base64url')
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, `${token}\n`, { mode: 0o600 })
  } catch (error) {
    console.warn(`[dsh-gateway] cannot persist token (${error.message}); it changes on restart`)
  }
  return token
}

/** 定长比较，避免把令牌比较做成计时侧信道。 */
function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false
  const left = crypto.createHash('sha256').update(a).digest()
  const right = crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(left, right)
}

/**
 * 解析 Cookie 头。
 * @param {string | undefined} header - 原始 Cookie 头。
 * @returns {Record<string, string>} 名值表。
 */
function parseCookies(header) {
  const out = {}
  if (typeof header !== 'string') return out
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    if (at === -1) continue
    const key = part.slice(0, at).trim()
    if (key !== '') out[key] = part.slice(at + 1).trim()
  }
  return out
}

/**
 * 判断请求是否带合法网关凭据。三种携带方式：请求头、cookie、首次访问的查询串。
 * 主令牌与每台设备的令牌都算数，撤销设备只要把它从列表里删掉。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {URL} url - 已解析的请求地址。
 * @param {string | string[]} tokens - 一个或多个可用令牌。
 * @returns {'header' | 'cookie' | 'query' | null} 凭据来源，未通过为 null。
 */
function authenticate(req, url, tokens) {
  const accepted = Array.isArray(tokens) ? tokens : [tokens]
  const header = req.headers[TOKEN_HEADER]
  const cookie = parseCookies(req.headers.cookie)[GATEWAY_COOKIE]
  const query = url.searchParams.get('gw')
  for (const token of accepted) {
    if (typeof header === 'string' && tokenEquals(header, token)) return 'header'
    if (cookie !== undefined && tokenEquals(cookie, token)) return 'cookie'
    if (query !== null && tokenEquals(query, token)) return 'query'
  }
  return null
}

/** 主令牌 + 全部设备令牌。 */
function tokenList(state) {
  const tokens = [state.token]
  for (const device of state.devices ?? []) {
    if (typeof device.token === 'string' && device.token !== '') tokens.push(device.token)
  }
  return tokens
}

/** 登录失败计数：同一 IP 10 分钟内 5 次失败就挡住。 */
const LOGIN_WINDOW_MS = 10 * 60 * 1000
const LOGIN_MAX_FAILURES = 5

function loginKey(req) {
  return req.socket?.remoteAddress ?? 'unknown'
}

/** @param {object} state - 服务端状态。 @param {object} req - 请求。 @returns {boolean} 是否应拒绝。 */
function loginBlocked(state, req) {
  const record = state.attempts?.get(loginKey(req))
  if (record === undefined) return false
  if (Date.now() - record.since > LOGIN_WINDOW_MS) {
    state.attempts.delete(loginKey(req))
    return false
  }
  return record.failures >= LOGIN_MAX_FAILURES
}

/** @param {object} state - 服务端状态。 @param {object} req - 请求。 @param {boolean} ok - 本次是否成功。 */
function recordAttempt(state, req, ok) {
  if (state.attempts === undefined) return
  const key = loginKey(req)
  if (ok) {
    state.attempts.delete(key)
    return
  }
  const record = state.attempts.get(key)
  if (record === undefined || Date.now() - record.since > LOGIN_WINDOW_MS) {
    state.attempts.set(key, { since: Date.now(), failures: 1 })
    return
  }
  record.failures += 1
}

/**
 * 读当前 DSH 版本：先看环境变量，再从 Electron 的 resources/app.asar 里读 dsh/package.json。
 * 读不到就返回 undefined（面板会显示“未知”，不会报错）。
 * @returns {string | undefined} 版本号。
 */
function readDshVersion() {
  if (typeof process.env.DSH_VERSION === 'string' && process.env.DSH_VERSION !== '') return process.env.DSH_VERSION
  try {
    const resources = process.platform === 'win32'
      ? `${dirname(process.execPath)}\\resources`
      : `${dirname(dirname(process.execPath))}/resources`
    const file = `${resources}/app.asar/dsh/package.json`
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed.version === 'string') return parsed.version
  } catch {
    /* 不是桌面版就跳过 */
  }
  return undefined
}

const DSH_VERSION = readDshVersion()

/** 请求是否来自本机回环（服务器端管理面允许本机免令牌访问）。 */
function isLoopbackPeer(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * 默认监听地址：优先本机的 WireGuard 地址（10.x），否则只绑回环。
 * 想对整个局域网开放就在配置里显式写 listenHost: '0.0.0.0'。
 * @returns {string} 监听地址。
 */
function defaultBindAddress() {
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const item of list ?? []) {
        if (item.family === 'IPv4' && !item.internal && item.address.startsWith('10.')) return item.address
      }
    }
  } catch { /* 读不到网卡就回环 */ }
  return '127.0.0.1'
}

/**
 * 列出可分享给其他机器的地址（本机所有非回环 IPv4 + 监听端口），监听 0.0.0.0 时尤其有用。
 * @param {object} cfg - 配置。
 * @returns {string[]} `ip:port` 列表。
 */
function shareAddresses(cfg) {
  const port = cfg.listenPort
  if (cfg.listenHost !== '0.0.0.0') return [`${cfg.listenHost}:${port}`]
  try {
    const entries = []
    for (const list of Object.values(networkInterfaces())) {
      for (const item of list ?? []) {
        if (item.family === 'IPv4' && !item.internal) entries.push(`${item.address}:${port}`)
      }
    }
    return entries
  } catch {
    return []
  }
}

/** 对外暴露的设备信息：不带令牌。 */
function publicDevice(device) {
  return { id: device.id, name: device.name, createdAt: device.createdAt }
}

/** 设备令牌表的位置。 */
function devicesPath() {
  return join(dshHome(), 'dsh-gateway', 'devices.json')
}

/**
 * 读设备令牌表；坏文件当作空表。
 * @returns {Array<{ id: string, name: string, token: string, createdAt: string }>} 设备列表。
 */
function loadDevices() {
  try {
    const parsed = JSON.parse(readFileSync(devicesPath(), 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry) => entry !== null && typeof entry === 'object'
      && typeof entry.id === 'string' && typeof entry.token === 'string')
  } catch {
    return []
  }
}

/**
 * 写设备令牌表。
 * @param {Array<object>} devices - 设备列表。
 */
function saveDevices(devices) {
  const file = devicesPath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(devices, null, 2)}\n`, { mode: 0o600 })
}

/** 本机 DSH Web 宿主的协议（0.2.1 起支持 https 监听）。 */
function localProtocol(ctx) {
  const protocol = ctx.webServer?.protocol
  return protocol === 'https:' ? 'https:' : 'http:'
}

/** 本机 DSH Web 宿主的回环地址，转发与 cookie 铸造都以它为身份。 */
function loopbackBase(ctx) {
  const port = ctx.webServer?.port
  if (!Number.isInteger(port) || port <= 0) throw new Error('dsh-gateway: local webServer port is not ready')
  return `${localProtocol(ctx)}//127.0.0.1:${port}`
}

/**
 * 换一枚本机 DSH 认可的 `dsh-auth-*` cookie。
 *
 * 用 `ctx.connection.authenticatedUrl()` 拿带启动令牌的地址，请求一次根路径，
 * 从 303 响应里取 Set-Cookie。签名与 authority 绑定规则全部由 DSH 自己决定，
 * 这里不复制格式，所以跟着 DSH 升级也不会失效。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {object} state - 本插件的可变状态（缓存 cookie）。
 * @returns {Promise<string | undefined>} `name=value` 形式的 Cookie 值。
 */
async function upstreamCookie(ctx, state) {
  if (state.cookie !== undefined && Date.now() - state.cookieAt < COOKIE_TTL_MS) return state.cookie
  if (state.minting !== undefined) return state.minting
  state.minting = (async () => {
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    if (typeof connection?.authenticatedUrl !== 'function') {
      if (!state.warnedNoConnection) {
        state.warnedNoConnection = true
        console.warn('[dsh-gateway] connection service unavailable; forwarding without an upstream cookie')
      }
      return undefined
    }
    const url = connection.authenticatedUrl(loopbackBase(ctx))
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
 * 由原始请求头重建转发给上游的头：Host 归一化到上游、Origin 对齐、Cookie 换成铸好的。
 * @param {string[]} rawHeaders - 原始头（扁平数组）。
 * @param {URL} target - 上游地址。
 * @param {string | undefined} cookie - 铸好的上游 cookie。
 * @param {string | undefined} token - 客户端模式要带给网关的令牌。
 * @returns {Record<string, string | string[]>} 可交给 http.request 的头表。
 */
function rewriteHeaders(rawHeaders, target, cookie, token, authorization) {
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
function rewriteLocation(location, target) {
  try {
    const parsed = new URL(location, target)
    if (parsed.origin !== target.origin) return location
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return location
  }
}

/** 统一的错误页（纯文本，够用且不引入模板）。 */
function sendText(res, status, text, headers = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(text)
}

/**
 * 探一次上游网关的 `/_gateway/info`，用往返时间当延迟读数。
 * 走的是真实的客户端→网关链路（不是本机回环），所以数字对得上实际手感。
 * @param {object} cfg - 配置。
 * @param {number} [timeoutMs] - 超时。
 * @returns {Promise<{ ok: boolean, ms?: number, status?: number, error?: string }>} 探测结果。
 */
function probeUpstream(cfg, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const target = new URL(`${CONTROL_PREFIX}/info`, cfg.upstream)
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

/**
 * 普通 HTTP 转发（含 SSE：直接 pipe，不缓冲）。
 * @param {import('node:http').IncomingMessage} req - 客户端请求。
 * @param {import('node:http').ServerResponse} res - 客户端响应。
 * @param {URL} target - 目标地址（含 path 与 query）。
 * @param {Record<string, string | string[]>} headers - 已重写的头。
 * @param {object} options - { insecureTls, onUnauthorized }。
 */
function forwardHttp(req, res, target, headers, options) {
  const secure = target.protocol === 'https:'
  const client = secure ? https : http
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
      if (status === 401 && options.onUnauthorized !== undefined && options.retried !== true) {
        upstreamRes.resume()
        options.onUnauthorized(() => {
          forwardHttp(req, res, target, options.reheaders(), { ...options, retried: true })
        })
        return
      }
      const out = { ...upstreamRes.headers }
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
  req.on('aborted', () => { upstream.destroy() })
  req.pipe(upstream)
}

/**
 * WebSocket / 其它升级协议的透明隧道：原始 TCP 透传，只重写握手头。
 * 用原始 socket 而不是解析 101 握手，是为了让 Sec-WebSocket-* 与上游的扩展协商原样往返。
 * @param {import('node:http').IncomingMessage} req - 升级请求。
 * @param {import('node:net').Socket} socket - 客户端 socket。
 * @param {Buffer | undefined} head - 握手后已读到的客户端字节。
 * @param {URL} target - 目标地址。
 * @param {object} options - { cookie, token, insecureTls }。
 */
function tunnelUpgrade(req, socket, head, target, options) {
  const secure = target.protocol === 'https:'
  const port = Number(target.port === '' ? (secure ? 443 : 80) : target.port)
  const conn = secure
    ? tls.connect({
      host: target.hostname,
      port,
      servername: target.hostname,
      rejectUnauthorized: options.insecureTls !== true,
    })
    : net.connect({ host: target.hostname, port })

  let closed = false
  const shutdown = () => {
    if (closed) return
    closed = true
    options.tunnels?.delete(socket)
    options.tunnels?.delete(conn)
    conn.destroy()
    socket.destroy()
  }
  options.tunnels?.add(socket)
  options.tunnels?.add(conn)
  conn.on('error', shutdown)
  conn.on('end', shutdown)
  conn.on('close', shutdown)
  socket.on('error', shutdown)
  // http.Server 的 socket 是 allowHalfOpen 的：对端发 FIN 只会触发 end，不会触发 close，
  // 只挂 close 会让上游那条连接一直挂着，直到 TCP 超时。
  socket.on('end', shutdown)
  socket.on('close', shutdown)

  conn.on(secure ? 'secureConnect' : 'connect', () => {
    const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`, `Host: ${target.host}`]
    const raw = req.rawHeaders ?? []
    for (let i = 0; i < raw.length; i += 2) {
      if (TUNNEL_DROP.has(raw[i].toLowerCase())) continue
      lines.push(`${raw[i]}: ${raw[i + 1]}`)
    }
    lines.push(`Origin: ${target.origin}`, 'Sec-Fetch-Site: same-origin')
    if (options.cookie !== undefined) lines.push(`Cookie: ${options.cookie}`)
    if (options.token !== undefined && options.token !== '') lines.push(`${TOKEN_HEADER}: ${options.token}`)
    if (options.authorization !== undefined && options.authorization !== '') lines.push(`Authorization: ${options.authorization}`)
    conn.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (head !== undefined && head.length > 0) conn.write(head)
    conn.pipe(socket)
    socket.pipe(conn)
  })
}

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
function renderPage(title, body) {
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
function loginPage(message) {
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
function serverStatusPage(cfg, state, port) {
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
function clientStatusPage(cfg) {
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
 * 处理控制面请求。
 * @param {object} cfg - 配置。
 * @param {URL} url - 请求地址。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @param {object} state - 运行状态。
 * @param {number | undefined} port - 本机 DSH 端口。
 * @returns {boolean} 是否已经处理完毕。
 */
function handleControl(cfg, url, req, res, state, port) {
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
    void probeUpstream(cfg).then((result) => { sendJson(res, { ...result, upstream: cfg.upstream.origin }) })
    return true
  }

  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(cfg.mode === 'server' ? serverStatusPage(cfg, state, port ?? 0) : clientStatusPage(cfg))
  return true
}

/**
 * 服务端模式：起监听，认证后转发到本机 DSH。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {object} cfg - 配置。
 * @returns {() => void} 停止监听的清理函数。
 */
function startServer(ctx, cfg, options = {}) {
  const tunnels = new Set()
  const state = {
    token: cfg.token ?? loadOrCreateToken(),
    cookie: undefined,
    cookieAt: 0,
    minting: undefined,
    warnedNoConnection: false,
    devices: loadDevices(),
    clients: 0,
    listenError: undefined,
    attempts: new Map(),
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
      table.push({ kind: 'script', placement: 'body', text: PILL_SCRIPT })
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
      handler: (req, res) => {
        const url = new URL(req.url ?? '/', 'http://gateway.invalid')
        if (!handleControl(cfg, url, req, res, state, ctx.webServer?.port)) sendText(res, 404, 'not found\n')
      },
    }),
    'dsh-gateway: server control route',
  )

  const handleRequest = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://gateway.invalid')
    if (handleControl(cfg, url, req, res, state, ctx.webServer?.port)) return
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
      url.searchParams.delete('gw')
      const target = `${url.pathname}${url.search}`
      res.writeHead(303, {
        location: target === '' ? '/' : target,
        'cache-control': 'no-store',
        'set-cookie': `${GATEWAY_COOKIE}=${state.token}; Path=/; HttpOnly; SameSite=Lax${cfg.tls === undefined ? '' : '; Secure'}`,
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
      tunnelUpgrade(req, socket, head, target, { cookie, insecureTls: cfg.insecureTls, tunnels })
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

/**
 * 在 webServer 服务实例上找到底层 node:http Server。
 *
 * `WebServer.server` 是 TypeScript 私有字段（运行时就是普通属性）；这里仍做一次
 * 结构扫描兜底，避免 DSH 改字段名后插件彻底失效。
 * @param {object} webServer - ctx.webServer。
 * @returns {import('node:http').Server | undefined} 底层服务器。
 */
function findHttpServer(webServer) {
  const looksLikeServer = (value) => value !== null && typeof value === 'object'
    && typeof value.on === 'function' && typeof value.listen === 'function'
    && typeof value.address === 'function' && typeof value.close === 'function'
  if (looksLikeServer(webServer?.server)) return webServer.server
  for (const key of Object.getOwnPropertyNames(webServer ?? {})) {
    const value = webServer[key]
    if (looksLikeServer(value)) return value
  }
  return undefined
}

/**
 * 等本机 Web 宿主把端口和服务器准备好（服务可能刚注册、init 还没跑完）。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {AbortSignal} signal - 卸载时中止。
 * @returns {Promise<import('node:http').Server>} 底层服务器。
 */
async function waitForServer(ctx, signal) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (signal.aborted) throw new Error('aborted')
    const server = findHttpServer(ctx.webServer)
    if (server !== undefined && Number.isInteger(ctx.webServer?.port) && ctx.webServer.port > 0) return server
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('dsh-gateway: cannot locate the local HTTP server (WebServer.server not found)')
}

/**
 * 客户端模式：接管本机 http.Server 的 request / upgrade 监听器，全部转发到上游网关。
 * @param {object} cfg - 配置。
 * @param {import('node:http').Server} server - 本机底层服务器。
 * @returns {() => void} 还原监听器的清理函数。
 */
function attachClient(cfg, server, control) {
  const tunnels = new Set()
  const originalRequest = server.listeners('request')
  const originalUpgrade = server.listeners('upgrade')

  /**
   * 只有 API 走远端，其余（index、/assets、/plugins、图片…）全留本机。
   *
   * 这是 ds-harness-remote / remote-web-ui 的共同做法：桌面壳的 index 与插件 bundle
   * 永远来自本机磁盘，两端的 rev 才会一致；整站代理必然撞上 rev 错配导致白屏。
   * @param {string} pathname - 请求路径。
   * @returns {boolean} 是否交给远端。
   */
  const isRemotePath = (pathname) => pathname === '/api' || pathname.startsWith('/api/')

  const onRequest = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://gateway.invalid')
    const handled = control === undefined
      ? handleControl(cfg, url, req, res, { token: cfg.token }, undefined)
      : control(req, res, url)
    if (handled) return
    if (!isRemotePath(url.pathname)) {
      // 本机资源：交回给原先的监听器，行为与没装插件时完全一致。
      for (const listener of originalRequest) listener.call(server, req, res)
      return
    }
    const forwarded = new URL(req.url ?? '/', 'http://gateway.invalid')
    const target = new URL(`${forwarded.pathname}${forwarded.search}`, cfg.upstream)
    const headers = rewriteHeaders(req.rawHeaders ?? [], target, undefined, cfg.token, cfg.authorization)
    forwardHttp(req, res, target, headers, {
      insecureTls: cfg.insecureTls,
      reheaders: () => rewriteHeaders(req.rawHeaders ?? [], target, undefined, cfg.token, cfg.authorization),
    })
  }

  const onUpgrade = (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://gateway.invalid')
    if (url.pathname.startsWith(CONTROL_PREFIX)) {
      socket.destroy()
      return
    }
    if (!isRemotePath(url.pathname)) {
      for (const listener of originalUpgrade) listener.call(server, req, socket, head)
      return
    }
    const target = new URL(`${url.pathname}${url.search}`, cfg.upstream)
    tunnelUpgrade(req, socket, head, target, { token: cfg.token, authorization: cfg.authorization, insecureTls: cfg.insecureTls, tunnels })
  }

  server.removeAllListeners('request')
  server.removeAllListeners('upgrade')
  server.on('request', onRequest)
  server.on('upgrade', onUpgrade)
  console.log(`[dsh-gateway] client mode: forwarding this host to ${cfg.upstream.origin}`)

  return () => {
    server.removeListener('request', onRequest)
    server.removeListener('upgrade', onUpgrade)
    for (const socket of tunnels) socket.destroy()
    tunnels.clear()
    for (const listener of originalRequest) server.on('request', listener)
    for (const listener of originalUpgrade) server.on('upgrade', listener)
  }
}

/** 发一个 JSON 响应。 */
function sendJson(res, value, status = 200) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/** 切换状态的落盘位置：重启后记住上次选的是本机还是网关。 */
function switchStatePath() {
  return join(dshHome(), 'dsh-gateway', 'switch.json')
}

/**
 * 读上次选择的模式。
 * @returns {'local' | 'gateway'} 上次的目标。
 */
function readSwitchTarget() {
  try {
    const parsed = JSON.parse(readFileSync(switchStatePath(), 'utf8'))
    return parsed.target === 'gateway' ? 'gateway' : 'local'
  } catch {
    return 'local'
  }
}

/**
 * 记下当前模式。
 * @param {'local' | 'gateway'} target - 目标模式。
 */
function writeSwitchTarget(target) {
  const file = switchStatePath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ target, updatedAt: new Date().toISOString() }, null, 2)}\n`)
}

/**
 * 浏览器里直接打开 /_gateway/ 时的状态页。
 * @param {object} cfg - 配置。
 * @param {object} state - { target }。
 * @returns {string} HTML。
 */
function switchPage(cfg, state) {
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

/**
 * 可切换模式的控制面：状态、切换、状态页。
 * @param {object} cfg - 配置。
 * @param {object} state - { target }。
 * @param {object} api - { switch(target) }。
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL) => boolean} 处理器。
 */
function switchControl(getCfg, state, api) {
  return (req, res, url) => {
    if (!url.pathname.startsWith(CONTROL_PREFIX)) return false
    if (url.pathname === `${CONTROL_PREFIX}/status`) {
      const cfg = getCfg()
      const base = {
        switchable: true,
        target: state.target,
        upstream: cfg.upstream.origin,
        insecureTls: cfg.insecureTls === true,
        authorization: cfg.authorization ?? '',
        dsh: DSH_VERSION,
      }
      const host = api.hostState
      if (host?.api?.snapshot !== undefined) {
        sendJson(res, { ...base, ...host.api.snapshot() })
        return true
      }
      sendJson(res, base)
      return true
    }
    if (url.pathname === `${CONTROL_PREFIX}/config`) {
      const cfg = getCfg()
      if (req.method === 'GET') {
        sendJson(res, { upstream: cfg.upstream.origin, token: cfg.token, target: state.target })
        return true
      }
      if (req.method !== 'POST') {
        sendText(res, 405, 'POST only\n')
        return true
      }
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        body += chunk
        if (body.length > 8192) req.destroy()
      })
      req.on('end', () => {
        try {
          const next = api.applyConfig(JSON.parse(body))
          sendJson(res, { ok: true, upstream: next.upstream.origin })
        } catch (error) {
          sendText(res, 400, `config rejected: ${error.message}\n`)
        }
      })
      return true
    }
    if (url.pathname === `${CONTROL_PREFIX}/probe-url` && req.method === 'POST') {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        body += chunk
        if (body.length > 8192) req.destroy()
      })
      req.on('end', () => {
        let input = {}
        try { input = JSON.parse(body) } catch { sendText(res, 400, 'body must be JSON\n'); return }
        let probeCfg
        try {
          probeCfg = {
            upstream: new URL(String(input.upstream ?? '').trim()),
            token: typeof input.token === 'string' ? input.token.trim() : '',
            authorization: typeof input.authorization === 'string' && input.authorization.trim() !== '' ? input.authorization.trim() : undefined,
            insecureTls: input.insecureTls === true,
          }
        } catch {
          sendJson(res, { ok: false, error: 'upstream is not a URL' })
          return
        }
        void probeUpstream(probeCfg).then((result) => { sendJson(res, { ...result, upstream: probeCfg.upstream.origin }) })
      })
      return true
    }
    if (url.pathname === `${CONTROL_PREFIX}/reconnect` && req.method === 'POST') {
      api.reconnect?.()
      sendJson(res, { ok: true, target: state.target })
      return true
    }
    if (url.pathname === `${CONTROL_PREFIX}/switch`) {
      if (req.method !== 'POST') {
        sendText(res, 405, 'POST only\n')
        return true
      }
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        body += chunk
        if (body.length > 4096) req.destroy()
      })
      req.on('end', () => {
        let target
        try {
          target = JSON.parse(body).target
        } catch {
          target = new URLSearchParams(body).get('target')
        }
        if (target !== 'local' && target !== 'gateway') {
          sendText(res, 400, 'target must be local or gateway\n')
          return
        }
        try {
          api.switch(target)
          sendJson(res, { ok: true, target })
        } catch (error) {
          sendText(res, 500, `switch failed: ${error.message}\n`)
        }
      })
      return true
    }
    if (api.hostState?.api !== undefined && req.method === 'POST'
      && (url.pathname === `${CONTROL_PREFIX}/device`
        || url.pathname === `${CONTROL_PREFIX}/device/revoke`
        || url.pathname === `${CONTROL_PREFIX}/token`)) {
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
        const host = api.hostState.api
        try {
          if (url.pathname === `${CONTROL_PREFIX}/token`) {
            sendJson(res, { ok: true, token: host.rotateToken() })
            return
          }
          if (url.pathname === `${CONTROL_PREFIX}/device`) {
            sendJson(res, { ok: true, device: publicDevice(host.addDevice(input.name)) })
            return
          }
          api.hostState.api.revokeDevice(input.id)
          sendJson(res, { ok: true, devices: api.hostState.devices.map(publicDevice) })
        } catch (error) {
          sendText(res, 400, `${error.message}\n`)
        }
      })
      return true
    }
    if (url.pathname === `${CONTROL_PREFIX}/ping`) {
      const cfg = getCfg()
      void probeUpstream(cfg).then(async (result) => {
        let remote
        if (result.ok) {
          try {
            const info = await fetchUpstreamInfo(cfg)
            if (info !== undefined) remote = info.dsh
          } catch { /* 远端没实现 info 就不显示 */ }
        }
        sendJson(res, { ...result, upstream: cfg.upstream.origin, remoteDsh: remote })
      })
      return true
    }
    if (url.pathname === CONTROL_PREFIX || url.pathname === `${CONTROL_PREFIX}/`) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(switchPage(getCfg(), state))
      return true
    }
    return false
  }
}

/**
 * 注入到桌面端界面的小胶囊：右下角两个按钮，点了立刻切模式并刷新。
 *
 * 用注入而不是 client 插件，是因为网关模式下界面已经是远端那台的了，本机没有落点放按钮；
 * 而宿主插件贡献的 index 注入行会被桌面版放进 boot 载荷，两种模式下都会执行。
 */
const PILL_SCRIPT = String.raw`(function () {
  if (globalThis.__DSH_GATEWAY_PILL__) return
  globalThis.__DSH_GATEWAY_PILL__ = true
  var BASE = 'font:12px/1.4 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif'
  var PILL_KEY = 'dsh-gateway-pill-box'
  var PANEL_KEY = 'dsh-gateway-panel'
  var HOSTS_KEY = 'dsh-gateway-hosts'
  function read(key) {
    try {
      if (typeof localStorage === 'undefined') return null
      return JSON.parse(localStorage.getItem(key) || 'null')
    } catch (error) { return null }
  }
  function write(key, value) {
    try {
      if (typeof localStorage === 'undefined') return
      localStorage.setItem(key, JSON.stringify(value))
    } catch (error) { /* 隐私模式忽略 */ }
  }
  function jsonFetch(url, init) {
    return fetch(url, init).then(function (response) {
      return response.text().then(function (text) {
        if (!response.ok) throw new Error(text.trim() || ('HTTP ' + response.status))
        return text ? JSON.parse(text) : null
      })
    })
  }

  function mount(state) {
    var server = state.mode === 'server'
    var host = document.createElement('div')
    host.id = 'dsh-gateway-pill'
    // 固定在顶部，不再允许拖动。
    host.style.cssText = 'position:fixed;left:-9999px;top:0;width:0;height:0;z-index:2147483000;' + BASE
    var root = host.attachShadow({ mode: 'open' })
    var pillBox = read(PILL_KEY)
    if (pillBox && pillBox.v !== 2) pillBox = { scale: pillBox.scale, v: 2 }
    if (pillBox) {
      if (typeof pillBox.left === 'number') { host.style.left = pillBox.left + 'px'; host.style.right = 'auto' }
      if (typeof pillBox.top === 'number') { host.style.top = pillBox.top + 'px'; host.style.bottom = 'auto' }
    }
    var collapsed = (read('dsh-gateway-collapsed') ?? false) === true
    root.innerHTML = buildMarkup(state, server)
    var wrapEl = null
    document.body.appendChild(host)

    var wrap = root.querySelector('.wrap')
    if (wrap) wrap.style.display = 'none'
    if (wrap) {
      wrap.style.cssText = 'display:flex;flex-direction:row;flex-wrap:nowrap;align-items:center;gap:4px;' +
        'padding:3px 4px;border-radius:999px;width:max-content;white-space:nowrap;position:relative;' +
        'transform-origin:right bottom;background:rgba(127,127,127,.12);' +
        'border:1px solid rgba(127,127,127,.28);box-shadow:0 2px 10px rgba(0,0,0,.18);color:CanvasText'
    }
    var applyScale = function (value) {
      if (wrap) wrap.style.transform = 'scale(' + value + ')'
    }
    if (pillBox && typeof pillBox.scale === 'number') applyScale(pillBox.scale)

    var handle = root.querySelector('.handle')
    if (handle) {
      handle.style.cssText = 'cursor:move;flex:none;opacity:.5;padding:0 3px;user-select:none;font-size:13px;line-height:16px'
      handle.addEventListener('mousedown', function (event) {
        event.preventDefault()
        event.stopPropagation()
        var rect = host.getBoundingClientRect()
        host.style.left = rect.left + 'px'
        host.style.top = rect.top + 'px'
        host.style.right = 'auto'
        var dx = event.clientX - rect.left
        var dy = event.clientY - rect.top
        var move = function (next) {
          host.style.left = Math.max(0, Math.min(window.innerWidth - 40, next.clientX - dx)) + 'px'
          host.style.top = Math.max(0, Math.min(window.innerHeight - 24, next.clientY - dy)) + 'px'
        }
        var up = function () {
          document.removeEventListener('mousemove', move)
          document.removeEventListener('mouseup', up)
          var now = host.getBoundingClientRect()
          var saved = read(PILL_KEY) || {}
          saved.left = now.left
          saved.top = now.top
          saved.v = 2
          write(PILL_KEY, saved)
        }
        document.addEventListener('mousemove', move)
        document.addEventListener('mouseup', up)
      })
    }
    var dot = root.querySelector('.dot')
    var setDot = function (color) {
      if (!dot) return
      dot.style.background = color
      dot.title = color === '#2ea043' ? '网关连接正常' : color === '#f85149' ? '连不上网关' : '本机模式'
    }
    if (dot) dot.style.cssText = 'width:7px;height:7px;border-radius:50%;flex:none;margin:0 4px 0 2px;transition:background .2s'
    setDot(server || state.target === 'gateway' ? '#d29922' : '#9aa4b2')
    wrapEl = root.querySelector('.wrap')
    var applyCollapsed = function (value) {
      collapsed = value
      write('dsh-gateway-collapsed', value)
      var kids = wrapEl !== null && typeof wrapEl.querySelectorAll === 'function'
        ? wrapEl.querySelectorAll(':scope > :not(.dot)')
        : []
      for (var c = 0; c < kids.length; c += 1) kids[c].style.display = value ? 'none' : ''
      if (wrapEl && wrapEl.style) wrapEl.style.paddingRight = value ? '0' : ''
    }
    if (dot && dot.style) dot.style.cursor = 'pointer'
    if (dot && typeof dot.addEventListener === 'function') {
      dot.addEventListener('click', function (event) { event.stopPropagation(); applyCollapsed(!collapsed) })
    }
    applyCollapsed(collapsed)
    var label = root.querySelector('.label-text')
    if (label) {
      label.style.cssText = 'flex:none;opacity:.85;margin:0 4px 0 0'
      if (server) label.textContent = '服务端 ' + (state.listen || '') + ' · ' + (state.clients || 0) + ' 连接'
    }
    var msEl = root.querySelector('.ms')
    if (msEl) msEl.style.cssText = 'font-variant-numeric:tabular-nums;opacity:.85;flex:none;margin:0 6px 0 2px;min-width:38px;text-align:right'

    var buttons = root.querySelectorAll('button')
    for (var index = 0; index < buttons.length; index += 1) {
      var button = buttons[index]
      if (button.className !== '' && button.className !== 'on') continue
      var active = button.className === 'on'
      button.style.cssText = 'border:0;border-radius:999px;padding:4px 10px;font:inherit;cursor:pointer;' +
        'flex:none;background:' + (active ? '#3b6ef6' : 'transparent') + ';' +
        'color:' + (active ? '#fff' : 'inherit') + ';opacity:' + (active ? '1' : '.62')
      button.addEventListener('click', function (event) {
        var target = event.currentTarget
        if (target.className === 'on') return
        for (var j = 0; j < buttons.length; j += 1) buttons[j].disabled = true
        jsonFetch('/_gateway/switch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target: target.getAttribute('data-t') })
        }).then(function () { location.reload() }).catch(function () { location.reload() })
      })
    }

    var panel = root.querySelector('.panel')
    var gear = root.querySelector('.gear')
    if (panel) {
      if (gear) {
        gear.style.cssText = 'cursor:pointer;flex:none;opacity:.85;padding:3px 7px;user-select:none;' +
          'font-size:15px;line-height:16px;border-radius:999px'
        gear.addEventListener('mouseenter', function () { gear.style.background = 'rgba(127,127,127,.18)' })
        gear.addEventListener('mouseleave', function () { gear.style.background = 'transparent' })
      }
      panel.style.cssText = 'position:fixed;right:14px;bottom:58px;width:320px;min-width:260px;min-height:180px;' +
        'padding:10px 12px;border-radius:12px;background:Canvas;border:1px solid rgba(127,127,127,.35);' +
        'box-shadow:0 8px 28px rgba(0,0,0,.28);color:CanvasText;z-index:2147483001;text-align:left;' +
        'resize:both;overflow:auto;max-height:calc(100vh - 120px)'
      panel.style.display = 'none'
      stylePanel(panel)
      var savedPanel = read(PANEL_KEY)
      if (savedPanel && savedPanel.v !== 2) savedPanel = null
      if (savedPanel) {
        if (typeof savedPanel.left === 'number') { panel.style.left = savedPanel.left + 'px'; panel.style.right = 'auto' }
        if (typeof savedPanel.top === 'number') { panel.style.top = savedPanel.top + 'px'; panel.style.bottom = 'auto' }
        if (typeof savedPanel.width === 'number') panel.style.width = savedPanel.width + 'px'
        if (typeof savedPanel.height === 'number') panel.style.height = savedPanel.height + 'px'
      }
      var justDragged = false
      var open = function (visible) {
        panel.style.display = visible ? 'block' : 'none'
        if (!visible) return
        var rect = panel.getBoundingClientRect()
        var width = Math.min(Math.max(rect.width || 320, 240), window.innerWidth - 24)
        var left = savedPanel && typeof savedPanel.left === 'number' ? savedPanel.left : window.innerWidth - width - 16
        var top = savedPanel && typeof savedPanel.top === 'number' ? savedPanel.top : 96
        left = Math.max(8, Math.min(window.innerWidth - width - 8, left))
        top = Math.max(8, Math.min(window.innerHeight - 80, top))
        panel.style.width = width + 'px'
        if (savedPanel && typeof savedPanel.height === 'number') {
          panel.style.height = Math.min(Math.max(savedPanel.height, 160), window.innerHeight - 120) + 'px'
        }
        panel.style.left = left + 'px'
        panel.style.top = top + 'px'
        panel.style.right = 'auto'
        panel.style.bottom = 'auto'
      }
      if (gear) {
        gear.addEventListener('click', function (event) {
          event.stopPropagation()
          open(panel.style.display === 'none')
        })
      }
      // 供侧栏入口（client.js）调用。
      globalThis.__DSH_GATEWAY_OPEN__ = function () { open(true) }
      var closeButton = panel.querySelector('.close')
      if (closeButton) {
        closeButton.style.cssText = 'position:absolute;top:6px;right:8px;cursor:pointer;opacity:.6;' +
          'font-size:14px;line-height:1;padding:2px 5px;border-radius:6px'
        closeButton.addEventListener('mouseenter', function () { closeButton.style.background = 'rgba(127,127,127,.18)' })
        closeButton.addEventListener('mouseleave', function () { closeButton.style.background = 'transparent' })
        closeButton.addEventListener('click', function (event) {
          event.stopPropagation()
          open(false)
        })
      }
      installPanelDrag(panel, function () {
        var rect = panel.getBoundingClientRect()
        write(PANEL_KEY, { left: rect.left, top: rect.top, width: rect.width, height: rect.height, v: 2 })
        savedPanel = true
      }, function () { justDragged = true })
      if (typeof ResizeObserver === 'function') {
        var resizeTimer = 0
        var observer = new ResizeObserver(function () {
          clearTimeout(resizeTimer)
          resizeTimer = setTimeout(function () {
            var rect = panel.getBoundingClientRect()
            write(PANEL_KEY, { left: rect.left, top: rect.top, width: rect.width, height: rect.height, v: 2 })
            savedPanel = true
          }, 300)
        })
        observer.observe(panel)
      }
      document.addEventListener('click', function (event) {
        if (panel.style.display === 'none') return
        if (justDragged) { justDragged = false; return }
        var path = typeof event.composedPath === 'function' ? event.composedPath() : []
        if (path.indexOf(host) === -1) open(false)
      }, true)
      document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') open(false)
      }, true)
      if (server) wireServerPanel(panel, state)
      else wireClientPanel(panel, state, applyScale, pillBox)
    }

    document.addEventListener('keydown', function (event) {
      if (event.ctrlKey && event.shiftKey && (event.key === 'G' || event.key === 'g')) {
        event.preventDefault()
        var opener = globalThis.__DSH_GATEWAY_OPEN__
        if (typeof opener === 'function') opener()
      }
    }, true)
    if (server) {
      pollServer(root, state, function (ok) { setDot(ok ? '#2ea043' : '#f85149') })
      return
    }
  }

  function buildMarkup(state, server) {
    var head = '<div class="wrap"><span class="handle" title="拖动">⠿</span><span class="dot"></span>'
    var body = server
      ? '<span class="label-text"></span>'
      : '<button data-t="local" class="' + (state.target === 'local' ? 'on' : '') + '">本机</button>' +
        '<button data-t="gateway" class="' + (state.target === 'gateway' ? 'on' : '') + '">网关</button>' +
        '<span class="ms">' + (state.target === 'gateway' ? '…' : '') + '</span>'
    var tail = '<span class="gear" title="网关设置">⚙</span></div>'
    var panel = server
      ? '<div class="panel" hidden><div class="title">网关（服务端）</div><span class="close" title="关闭">✕</span>' +
        '<label class="label">主令牌</label>' +
        '<input class="token-read" readonly>' +
        '<div class="row"><button class="copy">复制令牌</button><button class="rotate">换新主令牌</button></div>' +
        '<label class="label">新建设备令牌</label>' +
        '<input class="device-name" placeholder="设备名，例如 办公室电脑">' +
        '<div class="row"><button class="add-device">生成</button><span class="msg"></span></div>' +
        '<label class="label">已授权设备</label><div class="devices"></div>' +
        '</div>'
      : '<div class="panel" hidden><div class="title">网关设置</div><span class="close" title="关闭">✕</span>' +
        '<div class="mode-line"></div>' +
        '<div class="row"><button class="to-local">本机</button><button class="to-gateway">网关</button></div>' +
        '<label class="label">本机网关（给别的电脑用）</label>' +
        '<div class="host-info"></div>' +
        '<label class="label">上游地址（连到哪台）</label>' +
        '<input class="upstream" spellcheck="false" placeholder="https://dsh.example.com 或 http://10.0.0.2:8445">' +
        '<label class="label">令牌（留空=不改）</label>' +
        '<input class="token" type="password" spellcheck="false" placeholder="主机端 token.txt">' +
        '<label class="label">反代认证 Authorization（可留空）</label>' +
        '<input class="auth" spellcheck="false" placeholder="Basic xxx（nginx 前置认证时用）">' +
        '<label class="check"><input class="tls-skip" type="checkbox"> 接受自签证书</label>' +
        '<div class="row"><button class="save">保存</button><button class="test">测试</button><button class="reconnect">重连</button><button class="reset">复位</button><span class="msg"></span></div>' +
        '<label class="label">本机已授权设备</label><div class="devices"></div>' +
        '<div class="row"><input class="device-name" placeholder="设备名"><button class="add-device">生成令牌</button><span class="dev-msg"></span></div>' +
        '<label class="label">收藏的主机</label><div class="hosts"></div>' +
        '<div class="row"><button class="fav">收藏当前</button><span class="fav-msg"></span></div>' +
        '</div>'
    // 胶囊已移除：只渲染面板，由侧栏入口 / Ctrl+Shift+G 唤起。
    return panel
  }

  function stylePanel(panel) {
    var title = panel.querySelector('.title')
    if (title) {
      title.style.cssText = 'font-weight:600;margin:-4px -6px 8px;padding:4px 6px;cursor:move;' +
        'user-select:none;border-radius:6px;background:rgba(127,127,127,.12)'
    }
    var labels = panel.querySelectorAll('.label')
    for (var i = 0; i < labels.length; i += 1) labels[i].style.cssText = 'display:block;opacity:.7;margin:6px 0 2px'
    var checks = panel.querySelectorAll('.check')
    for (var c = 0; c < checks.length; c += 1) {
      checks[c].style.cssText = 'display:flex;align-items:center;gap:6px;margin:8px 0 0;opacity:.85'
    }
    var inputs = panel.querySelectorAll('input')
    for (var k = 0; k < inputs.length; k += 1) {
      if (inputs[k].className === 'scale' || inputs[k].type === 'checkbox') continue
      inputs[k].style.cssText = 'width:100%;box-sizing:border-box;padding:5px 7px;border-radius:7px;' +
        'border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;font:inherit'
    }
    var buttons = panel.querySelectorAll('button')
    for (var b = 0; b < buttons.length; b += 1) {
      buttons[b].style.cssText = 'border:0;border-radius:7px;padding:5px 12px;font:inherit;cursor:pointer;' +
        'background:#3b6ef6;color:#fff;flex:none'
    }
    var msgs = panel.querySelectorAll('.msg, .fav-msg')
    for (var m = 0; m < msgs.length; m += 1) msgs[m].style.cssText = 'opacity:.75'
    var devices = panel.querySelector('.devices')
    if (devices) devices.style.cssText = 'margin-top:4px'
    var hosts = panel.querySelector('.hosts')
    if (hosts) hosts.style.cssText = 'margin-top:4px'
  }

  function installPanelDrag(panel, commit, markDragged) {
    var title = panel.querySelector('.title')
    var drag = null
    if (title) {
      title.addEventListener('mousedown', function (event) {
        event.preventDefault()
        var rect = panel.getBoundingClientRect()
        panel.style.left = rect.left + 'px'
        panel.style.top = rect.top + 'px'
        panel.style.right = 'auto'
        panel.style.bottom = 'auto'
        drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top }
        document.body.style.userSelect = 'none'
      })
    }
    document.addEventListener('mousemove', function (event) {
      if (!drag) return
      panel.style.left = Math.max(4, Math.min(window.innerWidth - 80, event.clientX - drag.dx)) + 'px'
      panel.style.top = Math.max(4, Math.min(window.innerHeight - 40, event.clientY - drag.dy)) + 'px'
    })
    document.addEventListener('mouseup', function () {
      if (!drag) return
      drag = null
      document.body.style.userSelect = ''
      markDragged()
      commit()
    })
  }

  function pollServer(root, state, onStatus) {
    var label = root.querySelector('.label-text')
    var refresh = function () {
      jsonFetch('/_gateway/status', { headers: { accept: 'application/json' } })
        .then(function (next) {
          if (!next) return
          state.listen = next.listen || state.listen
          if (label) label.textContent = '服务端 ' + state.listen + ' · ' + (next.clients || 0) + ' 连接'
          if (onStatus) onStatus(true)
        })
        .catch(function () { if (onStatus) onStatus(false) })
    }
    refresh()
    setInterval(refresh, 5000)
  }

  function wireServerPanel(panel, state) {
    var tokenInput = panel.querySelector('.token-read')
    var copy = panel.querySelector('.copy')
    var rotate = panel.querySelector('.rotate')
    var nameInput = panel.querySelector('.device-name')
    var addButton = panel.querySelector('.add-device')
    var secondary = [panel.querySelector('.test'), panel.querySelector('.reconnect'), panel.querySelector('.reset'), panel.querySelector('.copy')]
    for (var si = 0; si < secondary.length; si += 1) {
      if (secondary[si]) {
        secondary[si].style.background = 'rgba(127,127,127,.18)'
        secondary[si].style.color = 'inherit'
      }
    }
    var msg = panel.querySelector('.msg')
    var list = panel.querySelector('.devices')
    if (tokenInput) tokenInput.value = state.token || ''
    var render = function (devices) {
      if (!list) return
      list.innerHTML = ''
      if (!devices || devices.length === 0) {
        var empty = document.createElement('div')
        empty.textContent = '（还没有单独授权的设备）'
        empty.style.cssText = 'opacity:.6'
        list.appendChild(empty)
        return
      }
      devices.forEach(function (device) {
        var row = document.createElement('div')
        row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:4px 0'
        var name = document.createElement('span')
        name.textContent = device.name
        name.style.cssText = 'flex:1'
        var revoke = document.createElement('button')
        revoke.textContent = '撤销'
        revoke.style.cssText = 'border:0;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer;' +
          'background:rgba(248,81,73,.15);color:#f85149'
        revoke.addEventListener('click', function () {
          jsonFetch('/_gateway/device/revoke', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: device.id })
          }).then(function (result) { render(result.devices) }).catch(function (error) {
            if (msg) msg.textContent = String(error.message || error)
          })
        })
        row.appendChild(name)
        row.appendChild(revoke)
        list.appendChild(row)
      })
    }
    render(state.devices || [])
    if (copy) {
      copy.addEventListener('click', function () {
        var value = state.token || ''
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(value)
          else if (tokenInput) { tokenInput.select(); document.execCommand('copy') }
          if (msg) msg.textContent = '已复制'
        } catch (error) { if (msg) msg.textContent = '复制失败' }
      })
    }
    if (rotate) {
      rotate.addEventListener('click', function () {
        if (!window.confirm('换新主令牌会让所有用主令牌的客户端失效，继续？')) return
        jsonFetch('/_gateway/token', { method: 'POST' }).then(function (result) {
          state.token = result.token
          if (tokenInput) tokenInput.value = result.token
          if (msg) msg.textContent = '已换新，记得同步给客户端'
        }).catch(function (error) { if (msg) msg.textContent = String(error.message || error) })
      })
    }
    if (addButton) {
      addButton.addEventListener('click', function () {
        var name = (nameInput && nameInput.value || '').trim()
        jsonFetch('/_gateway/device', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: name })
        }).then(function (result) {
          if (msg) msg.textContent = '已生成设备令牌：' + result.device.id
          if (nameInput) nameInput.value = ''
          jsonFetch('/_gateway/devices').then(function (all) { render(all.devices) })
        }).catch(function (error) { if (msg) msg.textContent = String(error.message || error) })
      })
    }
  }

  function wireClientPanel(panel, state, applyScale, pillBox) {
    var modeLine = panel.querySelector('.mode-line')
    if (modeLine) {
      modeLine.style.cssText = 'opacity:.8;margin:-2px 0 6px'
      modeLine.textContent = state.target === 'gateway' ? ('当前：网关 → ' + (state.upstream || '')) : '当前：本机'
    }
    var toLocal = panel.querySelector('.to-local')
    var toGateway = panel.querySelector('.to-gateway')
    var switchTo = function (target) {
      if (modeLine) modeLine.textContent = '切换中…'
      jsonFetch('/_gateway/switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: target })
      }).then(function () { location.reload() })
        .catch(function (error) { if (modeLine) modeLine.textContent = String(error.message || error) })
    }
    if (toLocal) {
      var activeLocal = state.target !== 'gateway'
      toLocal.style.background = activeLocal ? '#3b6ef6' : 'rgba(127,127,127,.18)'
      toLocal.style.color = activeLocal ? '#fff' : 'inherit'
      if (activeLocal) toLocal.disabled = true
      toLocal.addEventListener('click', function () { switchTo('local') })
    }
    if (toGateway) {
      var activeGateway = state.target === 'gateway'
      toGateway.style.background = activeGateway ? '#3b6ef6' : 'rgba(127,127,127,.18)'
      toGateway.style.color = activeGateway ? '#fff' : 'inherit'
      if (activeGateway) toGateway.disabled = true
      toGateway.addEventListener('click', function () { switchTo('gateway') })
    }
    var reset = panel.querySelector('.reset')
    if (reset) {
      reset.addEventListener('click', function () {
        try { localStorage.removeItem('dsh-gateway-panel') } catch (e) { /* 忽略 */ }
        var r = panel.getBoundingClientRect()
        panel.style.width = '320px'
        panel.style.height = ''
        panel.style.left = Math.max(8, window.innerWidth - 336) + 'px'
        panel.style.top = '96px'
        panel.style.right = 'auto'
        panel.style.bottom = 'auto'
        if (modeLine) modeLine.textContent = '已复位'
      })
    }
    var reconnect = panel.querySelector('.reconnect')
    if (reconnect) {
      reconnect.addEventListener('click', function () {
        if (modeLine) modeLine.textContent = '重连中…'
        jsonFetch('/_gateway/reconnect', { method: 'POST' })
          .then(function () { location.reload() })
          .catch(function (error) { if (modeLine) modeLine.textContent = String(error.message || error) })
      })
    }
    var hostInfo = panel.querySelector('.host-info')
    if (hostInfo) {
      hostInfo.style.cssText = 'margin:2px 0 6px;opacity:.85;display:flex;align-items:center;gap:8px;flex-wrap:wrap'
      hostInfo.textContent = ''
      var addr = document.createElement('span')
      var share = state.addresses && state.addresses.length > 0 ? state.addresses.join(' / ') : (state.listen || '')
      if (state.listenError) {
        addr.textContent = '监听失败：' + state.listenError
        addr.style.color = '#f85149'
      } else {
        addr.textContent = share === '' ? '（未监听）' : (share + ' · ' + (state.clients || 0) + ' 连接')
      }
      var copyButton = document.createElement('button')
      copyButton.textContent = '复制令牌'
      copyButton.style.cssText = 'border:0;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer;background:rgba(59,110,246,.15);color:#3b6ef6'
      copyButton.addEventListener('click', function () {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(state.hostToken || '')
          copyButton.textContent = '已复制'
        } catch (error) { copyButton.textContent = '复制失败' }
      })
      hostInfo.appendChild(addr)
      hostInfo.appendChild(copyButton)
    }
    var upstreamInput = panel.querySelector('.upstream')
    var tokenInput = panel.querySelector('.token')
    var authInput = panel.querySelector('.auth')
    var tlsSkip = panel.querySelector('.tls-skip')
    var save = panel.querySelector('.save')
    var test = panel.querySelector('.test')
    var msg = panel.querySelector('.msg')
    var hosts = panel.querySelector('.hosts')
    var fav = panel.querySelector('.fav')
    var favMsg = panel.querySelector('.fav-msg')
    var scaleInput = panel.querySelector('.scale')
    if (upstreamInput) upstreamInput.value = state.upstream || ''
    if (authInput && state.authorization) authInput.value = state.authorization
    if (tlsSkip) tlsSkip.checked = state.insecureTls === true
    if (scaleInput) {
      scaleInput.value = String((pillBox && pillBox.scale) || 1)
      scaleInput.addEventListener('input', function () {
        var value = parseFloat(scaleInput.value) || 1
        applyScale(value)
        var saved = read(PILL_KEY) || {}
        saved.scale = value
        write(PILL_KEY, saved)
      })
    }
    var deviceList = panel.querySelector('.devices')
    var deviceName = panel.querySelector('.device-name')
    var addDevice = panel.querySelector('.add-device')
    var devMsg = panel.querySelector('.dev-msg')
    var renderDevices = function (devices) {
      if (!deviceList) return
      deviceList.textContent = ''
      if (!devices || devices.length === 0) {
        var empty = document.createElement('div')
        empty.textContent = '（还没有，所有客户端共用主令牌）'
        empty.style.cssText = 'opacity:.6'
        deviceList.appendChild(empty)
        return
      }
      devices.forEach(function (device) {
        var row = document.createElement('div')
        row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:4px 0'
        var name = document.createElement('span')
        name.textContent = device.name
        name.style.cssText = 'flex:1'
        var revoke = document.createElement('button')
        revoke.textContent = '撤销'
        revoke.style.cssText = 'border:0;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer;background:rgba(248,81,73,.15);color:#f85149'
        revoke.addEventListener('click', function () {
          jsonFetch('/_gateway/device/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: device.id }) })
            .then(function (result) { renderDevices(result.devices) })
            .catch(function (error) { if (devMsg) devMsg.textContent = String(error.message || error) })
        })
        row.appendChild(name)
        row.appendChild(revoke)
        deviceList.appendChild(row)
      })
    }
    renderDevices(state.devices)
    if (addDevice) {
      addDevice.addEventListener('click', function () {
        jsonFetch('/_gateway/device', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: (deviceName && deviceName.value || '').trim() }) })
          .then(function () {
            if (devMsg) devMsg.textContent = '已生成，重启桌面版后在主机端设备表里可见'
            if (deviceName) deviceName.value = ''
            jsonFetch('/_gateway/status', { headers: { accept: 'application/json' } }).then(function (next) { renderDevices(next && next.devices) })
          })
          .catch(function (error) { if (devMsg) devMsg.textContent = String(error.message || error) })
      })
    }
    var renderHosts = function () {
      if (!hosts) return
      var saved = read(HOSTS_KEY) || []
      hosts.innerHTML = ''
      if (saved.length === 0) {
        var empty = document.createElement('div')
        empty.textContent = '（还没有收藏）'
        empty.style.cssText = 'opacity:.6'
        hosts.appendChild(empty)
        return
      }
      saved.forEach(function (entry) {
        var row = document.createElement('div')
        row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:4px 0'
        var link = document.createElement('a')
        link.textContent = entry.upstream
        link.href = '#'
        link.style.cssText = 'flex:1;color:#3b6ef6;text-decoration:none;overflow:hidden;text-overflow:ellipsis'
        link.addEventListener('click', function (event) {
          event.preventDefault()
          if (upstreamInput) upstreamInput.value = entry.upstream
          if (tokenInput && entry.token) tokenInput.value = entry.token
          if (authInput && entry.authorization) authInput.value = entry.authorization
          if (tlsSkip) tlsSkip.checked = entry.insecureTls === true
        })
        var remove = document.createElement('button')
        remove.textContent = '删除'
        remove.style.cssText = 'border:0;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer;' +
          'background:rgba(248,81,73,.15);color:#f85149'
        remove.addEventListener('click', function () {
          var next = (read(HOSTS_KEY) || []).filter(function (item) { return item.upstream !== entry.upstream })
          write(HOSTS_KEY, next)
          renderHosts()
        })
        row.appendChild(link)
        row.appendChild(remove)
        hosts.appendChild(row)
      })
    }
    renderHosts()
    if (fav) {
      fav.addEventListener('click', function () {
        var upstream = (upstreamInput && upstreamInput.value || '').trim()
        if (upstream === '') { if (favMsg) favMsg.textContent = '先填上游地址'; return }
        var entry = {
          upstream: upstream,
          token: (tokenInput && tokenInput.value || '').trim(),
          authorization: (authInput && authInput.value || '').trim(),
          insecureTls: !!(tlsSkip && tlsSkip.checked)
        }
        var saved = (read(HOSTS_KEY) || []).filter(function (item) { return item.upstream !== upstream })
        saved.push(entry)
        write(HOSTS_KEY, saved)
        renderHosts()
        if (favMsg) favMsg.textContent = '已收藏'
      })
    }
    if (test) {
      test.addEventListener('click', function () {
        if (msg) msg.textContent = '测试中…'
        jsonFetch('/_gateway/probe-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            upstream: (upstreamInput && upstreamInput.value || '').trim(),
            token: (tokenInput && tokenInput.value || '').trim(),
            authorization: (authInput && authInput.value || '').trim(),
            insecureTls: !!(tlsSkip && tlsSkip.checked)
          })
        }).then(function (result) {
          if (msg) msg.textContent = result && result.ok ? ('通，' + result.ms + ' ms') : ('不通：' + ((result && result.error) || '远端无响应'))
        }).catch(function (error) { if (msg) msg.textContent = String(error.message || error).slice(0, 80) })
      })
    }
    if (save) {
      save.addEventListener('click', function () {
        var payload = { upstream: (upstreamInput && upstreamInput.value || '').trim() }
        var typed = (tokenInput && tokenInput.value || '').trim()
        if (typed !== '') payload.token = typed
        var authorization = (authInput && authInput.value || '').trim()
        if (authorization !== '') payload.authorization = authorization
        else payload.authorization = ''
        payload.insecureTls = !!(tlsSkip && tlsSkip.checked)
        if (msg) msg.textContent = '保存中…'
        jsonFetch('/_gateway/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        }).then(function () { location.reload() })
          .catch(function (error) { if (msg) msg.textContent = String(error.message || error).slice(0, 100) })
      })
    }
  }

  function run() {
    fetch('/_gateway/status', { headers: { accept: 'application/json' } })
      .then(function (response) { return response.ok ? response.json() : null })
      .then(function (state) {
        if (state && (state.switchable || state.mode === 'server') && document.body) mount(state)
      })
      .catch(function () {})
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run)
  else run()
})()`

/**
 * 可切换模式：默认按上次的选择决定是否接管，界面上的小胶囊可以随时改。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {object} cfg - 配置。
 */
function installSwitchable(ctx, cfg) {
  const state = { target: readSwitchTarget() }
  const api = {}
  let current = cfg
  const control = switchControl(() => current, state, api)
  let detach
  // 每台机器同时具备“主机”能力：面板里能直接看到本机网关地址与令牌。
  const hostDispose = current.serveLocal === false ? undefined : startServer(ctx, {
    ...current,
    mode: 'server',
    // 本机网关用自己的令牌（token.txt），不要借用上游令牌。
    token: undefined,
    listenHost: current.listenHost ?? defaultBindAddress(),
    listenPort: current.listenPort ?? 8445,
  }, { standalone: false })
  if (hostDispose !== undefined) {
    api.hostState = hostDispose.state
    ctx.effect(() => () => hostDispose(), 'dsh-gateway: local host listener')
  }

  const attach = (server) => {
    if (detach !== undefined) return
    const found = server ?? findHttpServer(ctx.webServer)
    if (found === undefined) throw new Error('local HTTP server is not ready')
    detach = attachClient(current, found, control)
  }
  const release = () => {
    detach?.()
    detach = undefined
  }
  api.switch = (target) => {
    if (target === 'gateway') attach()
    else release()
    state.target = target
    writeSwitchTarget(target)
  }
  api.reconnect = () => {
    release()
    if (state.target === 'gateway') attach()
  }

  /**
   * 面板里保存上游设置：写盘并立即生效（网关模式下重挂一次代理）。
   * @param {object} input - { upstream, token, authorization? }。
   * @returns {object} 生效后的配置。
   */
  api.applyConfig = (input) => {
    const upstreamRaw = typeof input.upstream === 'string' ? input.upstream.trim() : ''
    if (upstreamRaw === '') throw new Error('upstream is required')
    let upstream
    try {
      upstream = new URL(upstreamRaw)
    } catch {
      throw new Error('upstream is not a URL')
    }
    if (!['http:', 'https:'].includes(upstream.protocol)) throw new Error('upstream must be http(s)')
    // 空字符串表示“不改”，避免面板留空就把令牌清掉。
    const token = typeof input.token === 'string' && input.token.trim() !== '' ? input.token.trim() : current.token
    const authorization = typeof input.authorization === 'string' && input.authorization.trim() !== ''
      ? input.authorization.trim()
      : undefined
    const next = {
      ...current,
      upstream,
      token,
      insecureTls: input.insecureTls === true,
      ...(authorization === undefined ? { authorization: undefined } : { authorization }),
    }
    const file = join(dshHome(), 'dsh-gateway', 'config.json')
    const record = {
      mode: 'switchable',
      upstream: upstream.origin,
      upstreamToken: token,
      ...(input.insecureTls === true ? { insecureTls: true } : {}),
      ...(authorization === undefined ? {} : { upstreamAuthorization: authorization }),
    }
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`)
    } catch (error) {
      throw new Error(`cannot persist config: ${error.message}`)
    }
    release()
    current = next
    if (state.target === 'gateway') attach()
    return current
  }

  // 本机模式下没有接管，控制面靠具名前缀路由；接管后由 attachClient 的 control 接手。
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: CONTROL_PREFIX,
      handler: (req, res) => {
        const url = new URL(req.url ?? '/', 'http://gateway.invalid')
        if (!control(req, res, url)) sendText(res, 404, 'not found\n')
      },
    }),
    'dsh-gateway: switch control',
  )

  // 启动注入：桌面端把宿主收集到的行放进 boot 载荷，所以两种模式下胶囊都在。
  ctx.effect(() => {
    const listener = (table) => {
      table.push({ kind: 'script', placement: 'body', text: PILL_SCRIPT })
    }
    const off = ctx.on('webserver/index-inject', listener)
    return () => {
      if (typeof off === 'function') off()
      else ctx.off?.('webserver/index-inject', listener)
    }
  }, 'dsh-gateway: switch pill')

  if (state.target === 'gateway') {
    const server = findHttpServer(ctx.webServer)
    if (server !== undefined && Number.isInteger(ctx.webServer?.port)) {
      attach(server)
    } else {
      const abort = new AbortController()
      ctx.effect(() => () => abort.abort(), 'dsh-gateway: switch wait')
      void waitForServer(ctx, abort.signal)
        .then((found) => {
          if (!abort.signal.aborted && state.target === 'gateway') attach(found)
        })
        .catch(() => {})
    }
  }

  ctx.effect(() => () => release(), 'dsh-gateway: switch release')
}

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
      detach = attachClient(cfg, server)
    } catch (error) {
      if (!abort.signal.aborted) {
        console.error(`[dsh-gateway] client mode failed to attach: ${error.message}`)
      }
    }
  })()
}
