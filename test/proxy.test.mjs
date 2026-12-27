/**
 * dsh-gateway 自测：不依赖 DSH 本体，用假的"本机 DSH"和假的"远端网关"跑真实 HTTP/WS。
 *
 * 覆盖：
 *  1. 配置校验与自环守卫
 *  2. server 模式：令牌三通道、登录页、请求头归一化、SSE 流式、控制面
 *  3. client 模式：接管本机监听器、全量转发、WebSocket 透传、卸载后还原
 *
 * 跑法：node --test test/proxy.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 测试全程用临时 DSH_HOME：否则会读到本机真实的 ~/.dsh/dsh-gateway/config.json，
// 把测试进程当成正式网关去抢 18899 端口。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-gateway-home-'))

import { apply } from '../index.js'

/** 拿一个空闲端口。 */
async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** 起一个假服务并等它 listen 完。 */
async function listen(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

/** 假的 cordis 上下文：只提供本插件用到的那几样。 */
function fakeCtx(webServer, connection) {
  const disposers = []
  const listeners = new Map()
  const routes = []
  const server = {
    register(route) {
      routes.push(route)
      return () => {
        const at = routes.indexOf(route)
        if (at !== -1) routes.splice(at, 1)
      }
    },
    ...webServer,
  }
  return {
    webServer: server,
    routes,
    emitInject(table) {
      for (const listener of listeners.get('webserver/index-inject') ?? []) listener(table)
    },
    get: (name) => (name === 'connection' ? connection : undefined),
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const at = list.indexOf(listener)
        if (at !== -1) list.splice(at, 1)
      }
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    async disposeAll() {
      while (disposers.length > 0) disposers.pop()()
    },
  }
}

/** 造一个假请求：控制面处理器只读 method/url/headers，POST 时读 body。 */
function fakeRequest(method, url, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = {}
  req.setEncoding = () => {}
  req.destroy = () => {}
  process.nextTick(() => {
    if (body !== undefined) req.emit('data', body)
    req.emit('end')
  })
  return req
}

/** 造一个假响应，收集状态码与正文。 */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers ?? {}
      return this
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk)
    },
  }
}

/** 发一个请求，拿状态、头和正文。 */
function request(port, path, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

/** 轮询等一个条件成立。 */
async function waitUntil(check, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test('配置校验与自环守卫', async () => {
  const ctx = fakeCtx({ port: 1234, protocol: 'http:' })
  assert.throws(() => apply(ctx, { mode: 'bogus' }), /mode must be/)
  assert.throws(() => apply(ctx, { mode: 'client' }), /requires config\.upstream/)
  assert.throws(() => apply(ctx, { mode: 'client', upstream: 'ftp://x' }), /must be http/)
  assert.throws(
    () => apply(ctx, { mode: 'client', upstream: 'http://127.0.0.1:1234' }),
    /loop forever/,
  )
  assert.doesNotThrow(() => apply(fakeCtx({ port: 1 }), { mode: 'off' }))
})

test('环境变量覆盖 profile 配置', async () => {
  const saved = {
    mode: process.env.DSH_GATEWAY_MODE,
    upstream: process.env.DSH_GATEWAY_UPSTREAM,
    token: process.env.DSH_GATEWAY_TOKEN,
  }
  try {
    process.env.DSH_GATEWAY_MODE = 'client'
    // profile 写的是 off，环境变量说 client：缺 upstream 就必须抛。
    assert.throws(() => apply(fakeCtx({ port: 1 }), { mode: 'off' }), /requires config\.upstream/)

    process.env.DSH_GATEWAY_UPSTREAM = 'http://127.0.0.1:9'
    process.env.DSH_GATEWAY_TOKEN = 'env-token'
    const ctx = fakeCtx({ port: 1, protocol: 'http:' })
    assert.doesNotThrow(() => apply(ctx, { mode: 'off' }))
    await ctx.disposeAll()
  } finally {
    for (const [key, value] of Object.entries({
      DSH_GATEWAY_MODE: saved.mode,
      DSH_GATEWAY_UPSTREAM: saved.upstream,
      DSH_GATEWAY_TOKEN: saved.token,
    })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('config.json 是持久配置来源（patch 被重写也不丢）', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-gateway-cfg-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = tmpHome
  try {
    mkdirSync(join(tmpHome, 'dsh-gateway'), { recursive: true })
    writeFileSync(join(tmpHome, 'dsh-gateway', 'config.json'), JSON.stringify({ mode: 'bogus' }))
    // cordis 里是 off，文件里是 bogus：应该按文件解析并报错，证明文件被读了。
    assert.throws(() => apply(fakeCtx({ port: 1 }), { mode: 'off' }), /mode must be/)

    writeFileSync(join(tmpHome, 'dsh-gateway', 'config.json'), JSON.stringify({
      mode: 'client',
      upstream: 'http://127.0.0.1:9',
    }))
    const ctx = fakeCtx({ port: 1, protocol: 'http:' })
    assert.doesNotThrow(() => apply(ctx, { mode: 'off' }))
    await ctx.disposeAll()
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
  }
})

test('server 模式：令牌、归一化、流式、控制面', async () => {
  const seen = []
  const upstream = await listen((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, origin: req.headers.origin, cookie: req.headers.cookie })
    if (req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: one\n\n')
      setTimeout(() => { res.write('data: two\n\n'); res.end() }, 20)
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'yes' })
    res.end(`upstream ${req.url}`)
  })
  const port = await freePort()
  const ctx = fakeCtx({ port: upstream.port, protocol: 'http:' })
  apply(ctx, { mode: 'server', listenHost: '127.0.0.1', listenPort: port, token: 'secret-token' })

  await waitUntil(async () => {
    try {
      const res = await request(port, '/')
      return res.status === 401
    } catch {
      return false
    }
  }, 'gateway listener')

  // 未带令牌：浏览器根路径给登录页，其它路径给 401。
  const anonymous = await request(port, '/')
  assert.equal(anonymous.status, 401)
  assert.match(anonymous.body, /网关令牌/)
  const anonymousApi = await request(port, '/api/whatever')
  assert.equal(anonymousApi.status, 401)

  // 令牌走请求头。
  const byHeader = await request(port, '/hello', { 'x-dsh-gateway-token': 'secret-token' })
  assert.equal(byHeader.status, 200)
  assert.equal(byHeader.body, 'upstream /hello')
  assert.equal(byHeader.headers['x-upstream'], 'yes')

  // 令牌走查询串：303 + Set-Cookie，之后凭 cookie 通过。
  const byQuery = await request(port, '/hello?gw=secret-token')
  assert.equal(byQuery.status, 303)
  const cookie = String(byQuery.headers['set-cookie']).split(';')[0]
  assert.match(cookie, /^dsh_gw=secret-token$/)
  const byCookie = await request(port, '/hello', { cookie })
  assert.equal(byCookie.status, 200)

  // 错误令牌被拒。
  const wrong = await request(port, '/hello', { 'x-dsh-gateway-token': 'nope' })
  assert.equal(wrong.status, 401)

  // 上游看到的身份必须是回环身份，而不是远程客户端的 authority。
  const last = seen.at(-1)
  assert.equal(last.host, `127.0.0.1:${upstream.port}`)
  assert.equal(last.origin, `http://127.0.0.1:${upstream.port}`)

  // SSE 不被缓冲：第一块先到。
  const chunks = []
  await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/sse', agent: false,
      headers: { 'x-dsh-gateway-token': 'secret-token' },
    }, (res) => {
      res.setEncoding('utf8')
      res.on('data', (chunk) => chunks.push({ at: Date.now(), chunk }))
      res.on('end', resolve)
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(chunks.length, 2)
  assert.ok(chunks[1].at - chunks[0].at >= 10, 'second chunk must arrive later (not buffered)')

  // 控制面。
  const status = await request(port, '/_gateway/', { 'x-dsh-gateway-token': 'secret-token' })
  assert.equal(status.status, 200)
  assert.match(status.body, /服务端/)
  const login = await request(port, '/_gateway/login')
  assert.equal(login.status, 200)
  assert.match(login.body, /<form/)

  await ctx.disposeAll()
  upstream.server.closeAllConnections()
  await new Promise((resolve) => upstream.server.close(resolve))
})

test('client 模式：接管、转发、WebSocket 透传、卸载还原', async () => {
  const upstream = await listen((req, res) => {
    if (req.url === '/' && req.headers.accept === 'text/html') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<script src="plugins/??a.js&amp;rev=aaaaaa"></script><script src="plugins/??b.js,c.js&amp;rev=bbbbbb"></script>')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`remote ${req.url} token=${req.headers['x-dsh-gateway-token'] ?? ''}`)
  })
  upstream.server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: test\r\nconnection: Upgrade\r\n\r\n')
    socket.on('data', (chunk) => socket.write(chunk))
    // 升级过的 socket 不受 server.closeAllConnections() 管，假上游要自己收尾。
    socket.on('end', () => socket.destroy())
    socket.on('error', () => socket.destroy())
  })

  const local = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`local ${req.url}`)
  })

  const ctx = fakeCtx({ port: local.port, protocol: 'http:', server: local.server })
  apply(ctx, {
    mode: 'client',
    upstream: `http://127.0.0.1:${upstream.port}`,
    upstreamToken: 'client-token',
  })
  try {

  await waitUntil(async () => {
    const res = await request(local.port, '/api/probe')
    return res.body.startsWith('remote')
  }, 'client attach')

  const proxied = await request(local.port, '/api/session/list')
  assert.equal(proxied.body, 'remote /api/session/list token=client-token')

  // 静态资源与插件 bundle 必须留本机（只有 /api 走远端）。
  const bundle = await request(local.port, '/plugins/??b.js,c.js&rev=deadbeef')
  assert.equal(bundle.body, 'local /plugins/??b.js,c.js&rev=deadbeef')
  const asset = await request(local.port, '/assets/index-abc.js')
  assert.equal(asset.body, 'local /assets/index-abc.js')

  // 控制面不转发，由本机处理。
  const control = await request(local.port, '/_gateway/')
  assert.equal(control.status, 200)
  assert.match(control.body, /客户端/)

  // WebSocket：原始隧道，握手与数据都要原样往返。
  const echoed = await new Promise((resolve, reject) => {
    const socket = net.connect(local.port, '127.0.0.1', () => {
      socket.write([
        'GET /api/ws HTTP/1.1',
        `Host: 127.0.0.1:${local.port}`,
        'Connection: Upgrade',
        'Upgrade: test',
        '',
        '',
      ].join('\r\n'))
    })
    let text = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      text += chunk
      if (text.includes('101') && !text.includes('ping')) socket.write('ping')
      if (text.includes('ping') && text.includes('101')) {
        socket.destroy()
        resolve(text)
      }
    })
    socket.on('error', reject)
    setTimeout(() => reject(new Error(`ws timeout, got: ${text}`)), 2000)
  })
  assert.match(echoed, /101 Switching Protocols/)

  await ctx.disposeAll()
  const restored = await request(local.port, '/api/probe')
  assert.equal(restored.body, 'local /api/probe')
  } finally {
    // 断言失败时也要把服务器关掉，否则测试进程不退。
    await ctx.disposeAll().catch(() => {})
    upstream.server.closeAllConnections()
    local.server.closeAllConnections()
    await new Promise((resolve) => upstream.server.close(resolve))
    await new Promise((resolve) => local.server.close(resolve))
  }
})

test('switchable 模式：注入胶囊、控制面、运行时来回切', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-gateway-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = tmpHome

  const upstream = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`remote ${req.url}`)
  })
  const local = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`local ${req.url}`)
  })
  const ctx = fakeCtx({ port: local.port, protocol: 'http:', server: local.server })

  try {
    apply(ctx, { mode: 'switchable', serveLocal: false, upstream: `http://127.0.0.1:${upstream.port}`, upstreamToken: 'tok' })

    // 注入行：桌面端启动时会把这几行塞进 boot 载荷。
    // 0.1.5 起第一行是 pdf polyfill，必须排在胶囊之前才能赶在懒加载 chunk 前生效。
    const table = []
    ctx.emitInject(table)
    assert.equal(table.length, 3)
    assert.equal(table[0].kind, 'script')
    assert.match(table[0].text, /__DSH_UPSERT_POLYFILL__/, 'polyfill injected first')
    assert.match(table[1].text, /_gateway\/switch/)
    assert.match(table[1].text, /本机/)
    assert.match(table[2].text, /_gateway\/epoch/)

    // 默认是本机模式：本机服务照常应答。
    assert.equal((await request(local.port, '/api/probe')).body, 'local /api/probe')

    const route = ctx.routes.find((entry) => entry.path === '/_gateway')
    assert.ok(route, 'control route must be registered')

    const status = fakeResponse()
    route.handler(fakeRequest('GET', '/_gateway/status'), status)
    const parsed = JSON.parse(status.body)
    assert.equal(parsed.switchable, true)
    assert.equal(parsed.target, 'local')

    // 延迟探测：本机量一次到上游的往返，返回毫秒数。
    const ping = fakeResponse()
    route.handler(fakeRequest('GET', '/_gateway/ping'), ping)
    await waitUntil(() => ping.body !== '', 'ping response')
    const parsedPing = JSON.parse(ping.body)
    assert.equal(parsedPing.ok, true)
    assert.equal(typeof parsedPing.ms, 'number')
    assert.ok(parsedPing.ms >= 0)

    const toGateway = fakeResponse()
    route.handler(fakeRequest('POST', '/_gateway/switch', JSON.stringify({ target: 'gateway' })), toGateway)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(JSON.parse(toGateway.body).target, 'gateway')
    await waitUntil(async () => (await request(local.port, '/api/probe')).body.startsWith('remote'), 'switch to gateway')

    const back = fakeResponse()
    route.handler(fakeRequest('POST', '/_gateway/switch', JSON.stringify({ target: 'local' })), back)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(JSON.parse(back.body).target, 'local')
    await waitUntil(async () => (await request(local.port, '/api/probe')).body.startsWith('local'), 'switch back to local')
  } finally {
    await ctx.disposeAll()
    upstream.server.closeAllConnections()
    local.server.closeAllConnections()
    await new Promise((resolve) => upstream.server.close(resolve))
    await new Promise((resolve) => local.server.close(resolve))
    rmSync(tmpHome, { recursive: true, force: true })
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
  }
})
