/**
 * 配置、令牌、设备表与登录限流：无宿主依赖的纯逻辑层。
 *
 * 配置来源（优先级从高到低）：环境变量 > cordis patch 的 config >
 * `~/.dsh/dsh-gateway/config.json`。patch 里 mode 为 off/缺省时才读文件，
 * 因为桌面版的某些操作会把 profile 的 cordis.patch.yml 整体重写。
 */
import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'

/** 客户端/服务端用来带令牌的请求头。 */
export const TOKEN_HEADER = 'x-dsh-gateway-token'

/** 浏览器登录后落盘的 cookie 名。 */
export const GATEWAY_COOKIE = 'dsh_gw'

/** 插件自己的控制面路径前缀（不转发到上游）。 */
export const CONTROL_PREFIX = '/_gateway'

/** 读一个非空环境变量（用于从启动快捷方式覆盖 profile 配置）。 */
export function envValue(name) {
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
export function resolveConfig(raw) {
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
      // 桌面重启或插件装卸都会换一代 bundle rev（rev = 文件 mtime/ctime/size 的哈希，
      // 服务端严格校验，过期一律 404）。网关页留着旧代清单时只能靠整页重载跟上，
      // 这个开关就是让网关自己发现换代并reload，省掉人工强刷。
      autoReloadEpoch: cfg.autoReloadEpoch !== false,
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
    // 整站转发开关：true 时桌面壳连 index/assets/plugins 都走上游，
    // 用于两端核心包 rev 漂移、本机分块配不上本机模块表的场景。
    forwardAll: cfg.forwardAll === true,
    // switchable 也注入代次守望；客户端上若出现刷新循环可显式写 autoReloadEpoch:false 关掉。
    autoReloadEpoch: cfg.autoReloadEpoch !== false,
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
export function resolveTls(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw.cert !== 'string' || typeof raw.key !== 'string') {
    throw new Error('dsh-gateway: tls needs { cert, key } file paths')
  }
  return { cert: readFileSync(raw.cert), key: readFileSync(raw.key) }
}

/** 读 `~/.dsh/dsh-gateway/config.json`；读不到或坏掉就当空配置。 */
export function readConfigFile() {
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
export function withFileConfig(raw) {
  const file = readConfigFile()
  if (file.mode === undefined) return raw
  const rawMode = raw.mode
  if (rawMode !== undefined && rawMode !== 'off') return raw
  const merged = { ...file, ...raw }
  merged.mode = file.mode
  for (const key of ['upstream', 'upstreamToken', 'insecureTls', 'upstreamAuthorization', 'listenHost', 'listenPort', 'token', 'tls', 'forwardAll']) {
    if (raw[key] === undefined && file[key] !== undefined) merged[key] = file[key]
  }
  return merged
}

/** 本机 DSH 的持久化目录（与 DSH 自身同源）。 */
export function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/**
 * 读或生成网关令牌。配置文件里给了就用配置的，否则第一次生成后落盘，重启不变。
 * @returns {string} 令牌。
 */
export function loadOrCreateToken() {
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
export function tokenEquals(a, b) {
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
export function parseCookies(header) {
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
 * 在一组候选令牌里找出与给定值相同的那个，返回候选本身（用于把 cookie 绑定到
 * 客户端实际出示的那一枚：设备令牌登录拿到的 cookie 就是设备令牌，撤销设备后
 * 其浏览器会话立即失效，不会因为被升级成主令牌而继续有效）。
 * @param {string | null | undefined} value - 客户端出示的令牌。
 * @param {string | string[]} tokens - 一个或多个候选令牌。
 * @returns {string | undefined} 命中的候选令牌。
 */
export function findToken(value, tokens) {
  if (typeof value !== 'string' || value === '') return undefined
  const accepted = Array.isArray(tokens) ? tokens : [tokens]
  for (const token of accepted) {
    if (typeof token === 'string' && token !== '' && tokenEquals(value, token)) return token
  }
  return undefined
}

/** 拿到的插件版本（与 package.json 同源，/info 自证用）。 */
export const PLUGIN_VERSION = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof parsed.version === 'string' ? parsed.version : undefined
  } catch {
    return undefined
  }
})()

/**
 * 写请求是否来自跨站页面（CSRF 守卫）。
 *
 * 网关的本地管理面在开关/设备/令牌这些 POST 上不能只靠「浏览器会自动带 cookie」：
 * 攻击者页面可以发一个不带 JSON 头的跨站表单 POST，而 loopback/接管后的控制面
 * 没有额外鉴权。浏览器在跨站写请求上一定带 Origin（或 Sec-Fetch-Site: cross-site），
 * 同源请求的 Origin host 与 Host 一致；服务到服务调用不带 Origin，放行。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {boolean} true 表示应当以 403 拒绝。
 */
export function isCrossSiteWrite(req) {
  const method = String(req.method ?? 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false
  const headers = req.headers ?? {}
  const site = headers['sec-fetch-site']
  if (site === 'cross-site') return true
  const origin = headers.origin
  if (typeof origin !== 'string' || origin === '') return false
  if (origin === 'null') return true
  try {
    return new URL(origin).host !== headers.host
  } catch {
    return true
  }
}

/**
 * 判断请求是否带合法网关凭据。三种携带方式：请求头、cookie、首次访问的查询串。
 * 主令牌与每台设备的令牌都算数，撤销设备只要把它从列表里删掉。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {URL} url - 已解析的请求地址。
 * @param {string | string[]} tokens - 一个或多个可用令牌。
 * @returns {'header' | 'cookie' | 'query' | null} 凭据来源，未通过为 null。
 */
export function authenticate(req, url, tokens) {
  const header = req.headers[TOKEN_HEADER]
  if (findToken(typeof header === 'string' ? header : undefined, tokens) !== undefined) return 'header'
  const cookie = parseCookies(req.headers.cookie)[GATEWAY_COOKIE]
  if (findToken(cookie, tokens) !== undefined) return 'cookie'
  const query = url.searchParams.get('gw')
  if (query !== null && findToken(query, tokens) !== undefined) return 'query'
  return null
}

/** 主令牌 + 全部设备令牌。 */
export function tokenList(state) {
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
export function loginBlocked(state, req) {
  const record = state.attempts?.get(loginKey(req))
  if (record === undefined) return false
  if (Date.now() - record.since > LOGIN_WINDOW_MS) {
    state.attempts.delete(loginKey(req))
    return false
  }
  return record.failures >= LOGIN_MAX_FAILURES
}

/** @param {object} state - 服务端状态。 @param {object} req - 请求。 @param {boolean} ok - 本次是否成功。 */
export function recordAttempt(state, req, ok) {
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
export function readDshVersion() {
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

export const DSH_VERSION = readDshVersion()

/** 请求是否来自本机回环（服务器端管理面允许本机免令牌访问）。 */
export function isLoopbackPeer(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * 默认监听地址：优先本机的 WireGuard 地址（10.x），否则只绑回环。
 * 想对整个局域网开放就在配置里显式写 listenHost: '0.0.0.0'。
 * @returns {string} 监听地址。
 */
export function defaultBindAddress() {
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
export function shareAddresses(cfg) {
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
export function publicDevice(device) {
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
export function loadDevices() {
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
export function saveDevices(devices) {
  const file = devicesPath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(devices, null, 2)}\n`, { mode: 0o600 })
}
