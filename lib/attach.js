/**
 * 客户端 / 可切换模式：接管本机 http.Server 的 request/upgrade 监听器。
 *
 * 为什么不走 webServer.register：宿主路由按 exact → 最长前缀 → fallback 匹配，
 * 注册前缀抢不过具名路由（/api 有官方前缀路由在前），没有"整站接管"的注册位。
 * 接管只转发 /api* 到远端，其余（index、/assets、/plugins）原样交回原监听器，
 * 两端 rev 才能一致、桌面壳不白屏；卸载时按原顺序还原全部监听器。
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CONTROL_PREFIX, DSH_VERSION, PLUGIN_VERSION, defaultBindAddress, dshHome, isCrossSiteWrite,
  publicDevice, readConfigFile,
} from './config.js'
import {
  currentEpoch, fetchUpstreamInfo, forwardHttp, probeUpstream, rewriteHeaders, tunnelUpgrade,
} from './upstream.js'
import { switchPage } from './pages.js'
import { handleControl } from './control.js'
import { startServer } from './server.js'
import { EPOCH_SCRIPT, PILL_SCRIPT, POLYFILL_SCRIPT } from './pill.js'
import { sendJson, sendText } from './respond.js'

/**
 * 在 webServer 服务实例上找到底层 node:http Server。
 *
 * `WebServer.server` 是 TypeScript 私有字段（运行时就是普通属性）；这里仍做一次
 * 结构扫描兜底，避免 DSH 改字段名后插件彻底失效。
 * @param {object} webServer - ctx.webServer。
 * @returns {import('node:http').Server | undefined} 底层服务器。
 */
export function findHttpServer(webServer) {
  const looksLikeServer = (value) => value !== null && typeof value === 'object'
    && typeof value.on === 'function' && typeof value.listen === 'function'
    && typeof value.address === 'function' && typeof value.close === 'function'
  if (looksLikeServer(webServer?.server)) return webServer.server
  // rc4 的 WebServer 可能把 server 放在原型 getter 或私有字段转换层后面：
  // 沿原型链扫一遍自己的属性，单个 getter 抛错只跳过它自己。
  const seen = new Set()
  let obj = webServer
  while (obj !== null && obj !== undefined && !seen.has(obj)) {
    seen.add(obj)
    for (const key of Object.getOwnPropertyNames(obj)) {
      let value
      try {
        value = webServer[key]
      } catch {
        continue
      }
      if (looksLikeServer(value)) return value
    }
    obj = Object.getPrototypeOf(obj)
  }
  return undefined
}

/**
 * 等本机 Web 宿主把端口和服务器准备好（服务可能刚注册、init 还没跑完）。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {AbortSignal} signal - 卸载时中止。
 * @returns {Promise<import('node:http').Server>} 底层服务器。
 */
export async function waitForServer(ctx, signal) {
  // 预算 60 秒：HY 实测 10 秒等不到 WebServer 就绪、接管静默放弃（2026-12-19）。
  for (let attempt = 0; attempt < 600; attempt += 1) {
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
 * @param {object} [opts] - { localBundleRevs?: () => Set<string> | undefined } 本机启动清单里的 bundle rev 白名单。
 * @returns {() => void} 还原监听器的清理函数。
 */
export function attachClient(cfg, server, control, opts = {}) {
  const tunnels = new Set()
  const originalRequest = server.listeners('request')
  const originalUpgrade = server.listeners('upgrade')

  /**
   * 默认只有 API 走远端，其余（index、/assets、/plugins、图片…）全留本机。
   *
   * 这是 ds-harness-remote / remote-web-ui 的共同做法：桌面壳的 index 与插件 bundle
   * 永远来自本机磁盘，两端的 rev 才会一致；整站代理必然撞上 rev 错配导致白屏。
   * 例外：`cfg.forwardAll === true` 时整站转发（index/assets/plugins/api 全走上游），
   * 桌面壳变成远端页面的薄壳——用于两端核心包 rev 已经漂移、本机分块配不上本机
   * 模块表的场景（HY 2026-12-26：documentpreview 分块 rev 与清单 rev 不一致，
   * react/jsx-runtime 在本地表里 miss，PDF 槽位崩）。两端同版本时整站转发是安全的。
   * @param {string} pathname - 请求路径。
   * @returns {boolean} 是否交给远端。
   */
  let forwardAllNoticed = false
  const isRemotePath = (pathname) => {
    if (cfg.forwardAll === true) {
      // 整站转发时 isRemotePlugins() 的 rev 白名单分流会被短路（这里的 true
      // 让调用点的 `!isRemotePath(...) && !isRemotePlugins(...)` 整体为假），
      // /plugins 连本机命中的 rev 也转上游。两端版本不一致时本机独有插件 404、
      // 桌面壳可能白屏——正是 cccf5ac 修过的现象。只在首次非 /api 请求时提醒一次。
      if (!forwardAllNoticed && !pathname.startsWith('/api')) {
        forwardAllNoticed = true
        console.warn('[dsh-gateway] forwardAll=true: /plugins and /assets now go upstream too, bypassing the bundle-rev whitelist; if the two machines differ, locally-only plugins 404 and the shell can go blank.')
      }
      return true
    }
    return pathname === '/api' || pathname.startsWith('/api/')
  }

  /**
   * /plugins 脚本按 rev 分流：URL 里的 rev 是单个 bundle 的版本（不是整图代次），
   * 两台机器的同一 bundle rev 也可能不同。页面初始加载用本机启动清单里的 rev
   * （命中白名单，留本机）；同步时拿服务器 rev 来取脚本（白名单外，转上游——
   * 本机路由对异机 rev 严格回 404）。白名单未热时默认留本机（开机加载走这条）。
   * @param {URL} url - 请求地址。
   * @returns {boolean} 是否转上游。
   */
  const isRemotePlugins = (url) => {
    if (url.pathname !== '/plugins' && !url.pathname.startsWith('/plugins/')) return false
    const rev = url.searchParams.get('rev')
    if (rev === null) return false
    const localRevs = typeof opts.localBundleRevs === 'function' ? opts.localBundleRevs() : undefined
    if (localRevs === undefined || localRevs.size === 0) return false
    return !localRevs.has(rev)
  }

  const onRequest = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://gateway.invalid')
    let handled
    try {
      handled = control === undefined
        ? handleControl(cfg, url, req, res, { token: cfg.token }, undefined)
        : control(req, res, url)
    } catch (error) {
      // 这是 async 处理器：异常一旦漏成 rejected promise，Node 会按未处理拒绝退进程。
      console.error(`[dsh-gateway] control handler failed: ${error.message}`)
      if (!res.headersSent) sendText(res, 500, `dsh-gateway: ${error.message}\n`)
      return
    }
    if (handled) return
    if (!isRemotePath(url.pathname) && !isRemotePlugins(url)) {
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

/** 切换状态的落盘位置：重启后记住上次选的是本机还是网关。 */
function switchStatePath() {
  return join(dshHome(), 'dsh-gateway', 'switch.json')
}

/**
 * 读上次选择的模式。
 * @returns {'local' | 'gateway'} 上次的目标。
 */
export function readSwitchTarget() {
  // 逃生口（2026-12-26）：接管成功后 switch.json 已把 target 记成 gateway，
  // 而本函数正在 installSwitchable 的启动路径上（state 初始化）。一旦网关模式把界面
  // 切成白屏，每次重启都会重新接管 → 再次白屏，形成死循环，而白屏页里没有可用入口切回来。
  // DSH_GATEWAY_FORCE_LOCAL=1 让宿主无条件按本机启动，先把界面救活再谈切换。
  const forced = process.env.DSH_GATEWAY_FORCE_LOCAL
  if (forced === '1' || forced === 'true') {
    console.warn('[dsh-gateway] DSH_GATEWAY_FORCE_LOCAL is set: starting in local mode, ignoring switch.json')
    return 'local'
  }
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
export function writeSwitchTarget(target) {
  const file = switchStatePath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ target, updatedAt: new Date().toISOString() }, null, 2)}\n`)
}

/**
 * 可切换模式的控制面：状态、切换、状态页。
 * @param {object} cfg - 配置。
 * @param {object} state - { target }。
 * @param {object} api - { switch(target) }。
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL) => boolean} 处理器。
 */
export function switchControl(getCfg, state, api) {
  return (req, res, url) => {
    if (!url.pathname.startsWith(CONTROL_PREFIX)) return false
    // 接管后控制面在本机监听口上直接处理，不再经过 DSH 路由的 auth:'required'；
    // 跨站写请求必须在这里挡住（表单 POST 不触发预检，浏览器也不会替你拒绝）。
    if (isCrossSiteWrite(req)) {
      sendText(res, 403, 'dsh-gateway: cross-site write rejected\n')
      return true
    }
    if (url.pathname === `${CONTROL_PREFIX}/info`) {
      // 让 switchable 实例也能当上游：下游的 /_gateway/ping 探的就是这里。
      const cfg = getCfg()
      sendJson(res, {
        ok: true,
        dsh: DSH_VERSION,
        plugin: PLUGIN_VERSION,
        mode: 'switchable',
        upstream: cfg.upstream.origin,
        pid: process.pid,
      })
      return true
    }
    if (url.pathname === `${CONTROL_PREFIX}/probe` && req.method === 'GET') {
      // README 的排错条让用户打开 /_gateway/probe 看上游连通性；switchable 以前只有 /probe-url。
      const cfg = getCfg()
      void probeUpstream(cfg).then((result) => {
        if (result.ok) sendText(res, 200, `upstream ${cfg.upstream.origin} answered HTTP ${result.status} in ${result.ms}ms\n`)
        else sendText(res, 502, `upstream ${cfg.upstream.origin} unreachable: ${result.error ?? `HTTP ${result.status}`}\n`)
      })
      return true
    }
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
          appendFileSync(join(dshHome(), 'dsh-gateway', 'switch-audit.log'),
            `${new Date().toISOString()}\ttarget=${target}\tua=${req.headers['user-agent'] || '-'}\tref=${req.headers['referer'] || '-'}\tremote=${req.socket?.remoteAddress || '-'}\n`)
        } catch { /* 审计失败不影响切换 */ }
        try {
          api.switch(target)
          // 白屏第一成因就在这一步之后：接管时 index/assets/plugins 仍然全本机，
          // 只有 /api 走远端；两端 DSH 不同版时本机前端拿到意外响应直接渲染崩
          // （README「界面白屏或接口 401」条）。两个版本号本来就都在手上
          // （status 的 dsh、ping 的 remoteDsh），这里比一次带回去，让胶囊讲清原因。
          // 只读缓存，绝不在这里 await 网络——那会把响应拖到 4 秒超时，
          // 用户点完按钮要干等，测试里一个 setImmediate 也等不到。
          let versionMismatch = null
          if (target === 'gateway' && typeof DSH_VERSION === 'string'
            && state.remoteDsh !== undefined && state.remoteDsh !== DSH_VERSION) {
            versionMismatch = { local: DSH_VERSION, remote: state.remoteDsh }
            console.warn(`[dsh-gateway] version mismatch after switching to gateway: local ${DSH_VERSION} vs upstream ${state.remoteDsh}; the local shell will drive a remote API and may render blank`)
          }
          sendJson(res, { ok: true, target, versionMismatch })
          if (target === 'gateway') api.refreshRemoteDsh?.()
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
            const device = host.addDevice(input.name)
            sendJson(res, { ok: true, device: publicDevice(device), token: device.token })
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
    if (url.pathname === `${CONTROL_PREFIX}/epoch`) {
      if (api.epoch === undefined) {
        sendJson(res, { epoch: null })
        return true
      }
      void Promise.resolve()
        .then(() => api.epoch())
        .then((epoch) => sendJson(res, { epoch: epoch ?? null, pid: process.pid }))
        .catch((error) => sendJson(res, { epoch: null, error: error.message }))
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
 * 可切换模式：默认按上次的选择决定是否接管，界面上的小胶囊可以随时改。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {object} cfg - 配置。
 */
export function installSwitchable(ctx, cfg) {
  const state = { target: readSwitchTarget(), remoteDsh: undefined }
  const api = {}
  let current = cfg
  // 上游 DSH 版本缓存。/switch 要用它判断「本机前端配远端接口」的白屏风险，
  // 但那个处理器必须同步返回——在里面等网络会把响应拖到 4 秒超时，
  // 用户点完按钮得干等。所以启动时先探一次、每次切到网关后再补一次，读的一直是缓存。
  api.refreshRemoteDsh = () => {
    void fetchUpstreamInfo(current).then((info) => {
      state.remoteDsh = typeof info?.dsh === 'string' ? info.dsh : undefined
    })
  }
  api.refreshRemoteDsh()
  const control = switchControl(() => current, state, api)
  // 代次守望：页面 rev 与宿主当前 rev 不一致时整页重载（客户端模式下
  // 宿主重启/插件装卸换代后，旧页面拿着旧清单加载 bundle 会全线 404）。
  const epochState = {}
  api.epoch = () => currentEpoch(ctx, epochState)
  void api.epoch()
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
    detach = attachClient(current, found, control, { localBundleRevs: () => epochState.bundleRevs })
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
    // [fix-20261227] 原先这里整份重写 config.json，把与面板无关的字段（forwardAll、
    // listenHost/listenPort、autoReloadEpoch…）一起冲掉。改为在旧文件上合并，只改本面板管辖的键。
    const previous = readConfigFile()
    const record = {
      ...previous,
      mode: 'switchable',
      upstream: upstream.origin,
      upstreamToken: token,
    }
    if (input.insecureTls === true) record.insecureTls = true
    else delete record.insecureTls
    if (authorization === undefined) delete record.upstreamAuthorization
    else record.upstreamAuthorization = authorization
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`)
    } catch (error) {
      throw new Error(`cannot persist config: ${error.message}`)
    }
    release()
    current = next
    if (state.target === 'gateway') attach()
    api.refreshRemoteDsh?.()
    return current
  }

  // 本机模式下没有接管，控制面靠具名前缀路由；接管后由 attachClient 的 control 接手。
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: CONTROL_PREFIX,
      auth: 'required',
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
      table.push({ kind: 'script', placement: 'body', text: POLYFILL_SCRIPT })
      table.push({ kind: 'script', placement: 'body', text: PILL_SCRIPT })
      // [fix-20261227] switchable 以前无条件注入 EPOCH_SCRIPT；客户端页面刷新循环时
      // 这是唯一能关掉自动重载的开关（server 模式早已支持 autoReloadEpoch:false）。
      if (cfg.autoReloadEpoch !== false) table.push({ kind: 'script', placement: 'body', text: EPOCH_SCRIPT })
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
        .catch((error) => {
          console.error(`[dsh-gateway] switch attach failed: ${error.message}`)
        })
    }
  }

  ctx.effect(() => () => release(), 'dsh-gateway: switch release')
}
