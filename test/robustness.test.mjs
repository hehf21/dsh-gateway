/**
 * 健壮性回归（2026-12-27）：
 *  1. forwardHttp：上游 401 → 刷新凭据后重试，POST 请求体必须原样重放；chunked/大请求不空体重试。
 *  2. tunnelUpgrade：升级握手遇到上游 401 → refreshCookie 后重试一次。
 *  3. server 模式控制面：设备令牌只在创建时返回、登录 cookie 绑定出示的那枚令牌（撤销即失效）、
 *     登录失败 5 次后 429、跨站写请求 403。
 *  4. switchable：/_gateway/info 可作上游；保存面板配置不丢 config.json 里其它字段。
 *
 * 跑法：node --test test/robustness.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-gateway-robust-'))

import { apply } from '../index.js'
import { forwardHttp, tunnelUpgrade } from '../lib/upstream.js'
import { isCrossSiteWrite } from '../lib/config.js'

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function listen(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

function request(port, path, options = {}) {
  const { method = 'GET', headers = {}, body } = options
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(String(body))
    const out = { ...headers }
    if (payload !== undefined && out['content-length'] === undefined && out['transfer-encoding'] === undefined) {
      out['content-length'] = payload.length
    }
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: out, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

async function waitUntil(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function makeCtx(webServer) {
  const disposers = []
  return {
    webServer,
    get: () => undefined,
    on: () => () => {},
    emit() {},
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

function fakeRequest(method, url, body, headers = {}) {
  const listeners = new Map()
  const req = {
    method,
    url,
    headers,
    setEncoding() {},
    destroy() {},
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return req
    },
  }
  process.nextTick(() => {
    if (body !== undefined) for (const fn of listeners.get('data') ?? []) fn(body)
    for (const fn of listeners.get('end') ?? []) fn()
  })
  return req
}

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

const closeServer = async (server) => {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

test('forwardHttp：401 刷新后重试保留 POST 请求体（GET 也照常重试）', async () => {
  const upstream = await listen((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.headers.cookie !== 'fresh=1') {
        res.writeHead(401, { 'content-type': 'text/plain' })
        res.end('stale')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ method: req.method, body }))
    })
  })
  let refreshCalls = 0
  const front = await listen((req, res) => {
    const target = new URL(req.url, `http://127.0.0.1:${upstream.port}`)
    const build = (cookie) => {
      const h = { host: target.host }
      if (req.headers['content-type'] !== undefined) h['content-type'] = req.headers['content-type']
      if (req.headers['content-length'] !== undefined) h['content-length'] = req.headers['content-length']
      if (cookie !== undefined) h.cookie = cookie
      return h
    }
    forwardHttp(req, res, target, build('stale=1'), {
      insecureTls: false,
      reheaders: () => build('fresh=1'),
      onUnauthorized: (retry) => { refreshCalls += 1; setImmediate(retry) },
    })
  })
  try {
    const payload = JSON.stringify({ hello: 'world', n: 42, cn: '中文载荷' })
    const post = await request(front.port, '/api/post', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    })
    assert.equal(post.status, 200)
    assert.deepEqual(JSON.parse(post.body), { method: 'POST', body: payload }, 'POST 请求体必须在 401 重试后原样到达上游')

    const get = await request(front.port, '/api/get')
    assert.equal(get.status, 200)
    assert.deepEqual(JSON.parse(get.body), { method: 'GET', body: '' })
    assert.equal(refreshCalls, 2)
  } finally {
    await closeServer(front.server)
    await closeServer(upstream.server)
  }
})

test('forwardHttp：chunked 请求体无法重放时不空体重试，401 原样交回', async () => {
  const upstream = await listen((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('always 401')
    })
  })
  let refreshCalls = 0
  const front = await listen((req, res) => {
    const target = new URL(req.url, `http://127.0.0.1:${upstream.port}`)
    forwardHttp(req, res, target, { host: target.host }, {
      reheaders: () => ({ host: target.host, cookie: 'fresh=1' }),
      onUnauthorized: (retry) => { refreshCalls += 1; retry() },
    })
  })
  try {
    const res = await request(front.port, '/api/chunked', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
      body: 'streamed-body',
    })
    assert.equal(res.status, 401)
    assert.equal(refreshCalls, 0, '带体但未缓存的请求不做 401 重试')
  } finally {
    await closeServer(front.server)
    await closeServer(upstream.server)
  }
})

test('tunnelUpgrade：上游 401 时 refreshCookie 后重试一次，101 与回显正常', async () => {
  const seenCookies = []
  const upstream = await listen((req, res) => { res.writeHead(200); res.end('http') })
  upstream.server.on('upgrade', (req, socket) => {
    seenCookies.push(req.headers.cookie ?? '')
    if (req.headers.cookie !== 'fresh=1') {
      socket.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
      return
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: test\r\nconnection: Upgrade\r\n\r\n')
    socket.on('data', (chunk) => socket.write(chunk))
    socket.on('end', () => socket.destroy())
    socket.on('error', () => socket.destroy())
  })
  let refreshCount = 0
  const tunnels = new Set()
  const front = http.createServer((req, res) => { res.writeHead(404); res.end() })
  front.on('upgrade', (req, socket, head) => {
    tunnelUpgrade(req, socket, head, new URL(`http://127.0.0.1:${upstream.port}/api/ws`), {
      cookie: 'stale=1',
      tunnels,
      refreshCookie: async () => { refreshCount += 1; return 'fresh=1' },
    })
  })
  await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve))
  try {
    const echoed = await new Promise((resolve, reject) => {
      let settled = false
      const done = (value, error) => {
        if (settled) return
        settled = true
        if (error) reject(error)
        else resolve(value)
      }
      const socket = net.connect(front.address().port, '127.0.0.1', () => {
        socket.write([
          'GET /api/ws HTTP/1.1',
          `Host: 127.0.0.1:${front.address().port}`,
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
        if (text.includes('101') && text.endsWith('ping')) { socket.destroy(); done(text) }
      })
      socket.on('error', (error) => done(null, error))
      setTimeout(() => done(null, new Error(`ws timeout, got: ${text}`)), 3000)
    })
    assert.match(echoed, /101 Switching Protocols/)
    assert.deepEqual(seenCookies, ['stale=1', 'fresh=1'])
    assert.equal(refreshCount, 1)
  } finally {
    await closeServer(front)
    await closeServer(upstream.server)
  }
})

test('isCrossSiteWrite：只拦跨站写请求，同源/无 Origin 的服务调用放行', () => {
  const host = '127.0.0.1:8445'
  assert.equal(isCrossSiteWrite({ method: 'POST', headers: { host, origin: `http://${host}` } }), false)
  assert.equal(isCrossSiteWrite({ method: 'POST', headers: { host, origin: 'http://evil.example' } }), true)
  assert.equal(isCrossSiteWrite({ method: 'POST', headers: { host, 'sec-fetch-site': 'cross-site' } }), true)
  assert.equal(isCrossSiteWrite({ method: 'POST', headers: { host, origin: 'null' } }), true)
  assert.equal(isCrossSiteWrite({ method: 'GET', headers: { host, origin: 'http://evil.example' } }), false)
  assert.equal(isCrossSiteWrite({ method: 'POST', headers: {} }), false)
})

test('server 控制面：设备令牌即发即显、cookie 绑定出示令牌、撤销即失效、登录限流、跨站写 403', async () => {
  const upstream = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`upstream ${req.url}`)
  })
  const port = await freePort()
  const routes = []
  const ctx = makeCtx({
    port: upstream.port,
    protocol: 'http:',
    register(route) { routes.push(route); return () => {} },
  })
  apply(ctx, { mode: 'server', listenHost: '127.0.0.1', listenPort: port, token: 'master-token' })
  try {
    await waitUntil(async () => (await request(port, '/')).status === 401, 'gateway listener')
    const master = { 'x-dsh-gateway-token': 'master-token' }

    // 创建：响应里带回一次性设备令牌。
    const created = await request(port, '/_gateway/device', {
      method: 'POST',
      headers: { ...master, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'laptop' }),
    })
    assert.equal(created.status, 200)
    const made = JSON.parse(created.body)
    assert.equal(made.ok, true)
    assert.equal(made.device.name, 'laptop')
    assert.equal(typeof made.token, 'string')
    assert.ok(made.token.length >= 20)
    const deviceToken = made.token

    // 设备列表/状态不泄露令牌。
    const listed = await request(port, '/_gateway/devices', { headers: { ...master, accept: 'application/json' } })
    assert.equal(listed.status, 200)
    assert.equal(listed.body.includes(deviceToken), false)

    // 表单登录：cookie 必须是设备令牌本身，而不是主令牌。
    const login = await request(port, '/_gateway/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(deviceToken)}`,
    })
    assert.equal(login.status, 303)
    const loginCookie = String(login.headers['set-cookie']).split(';')[0]
    assert.equal(loginCookie, `dsh_gw=${deviceToken}`)

    // cookie 与 ?gw= 两条通道都认这枚设备令牌。
    assert.equal((await request(port, '/hello', { headers: { cookie: loginCookie } })).body, 'upstream /hello')
    const byQuery = await request(port, `/hello?gw=${encodeURIComponent(deviceToken)}`)
    assert.equal(byQuery.status, 303)
    assert.equal(String(byQuery.headers['set-cookie']).split(';')[0], `dsh_gw=${deviceToken}`)
    assert.equal(byQuery.headers.location, '/hello')

    // 撤销设备后，设备 cookie 与 ?gw= 立即失效（修复前 cookie 被写成主令牌，撤销后照常能用）。
    const revoked = await request(port, '/_gateway/device/revoke', {
      method: 'POST',
      headers: { ...master, 'content-type': 'application/json' },
      body: JSON.stringify({ id: made.device.id }),
    })
    assert.equal(revoked.status, 200)
    assert.equal((await request(port, '/hello', { headers: { cookie: loginCookie } })).status, 401)
    assert.equal((await request(port, `/hello?gw=${encodeURIComponent(deviceToken)}`)).status, 401)

    // 跨站写请求：即使来自 loopback（本机浏览器发起）且没带令牌，也必须 403 且不产生设备。
    const crossSite = await request(port, '/_gateway/device', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ name: 'evil' }),
    })
    assert.equal(crossSite.status, 403)
    const devicesAfter = JSON.parse((await request(port, '/_gateway/devices', { headers: master })).body).devices
    assert.equal(devicesAfter.length, 0)

    // 同源（带 Origin 且 host 一致）的写请求照常放行。
    const sameOrigin = await request(port, '/_gateway/device', {
      method: 'POST',
      headers: { ...master, 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ name: 'same-origin' }),
    })
    assert.equal(sameOrigin.status, 200)

    // 登录限流：连续 5 次失败后第 6 次（即使令牌正确）返回 429。
    for (let i = 0; i < 5; i += 1) {
      const bad = await request(port, '/_gateway/login', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'token=wrong-token',
      })
      assert.equal(bad.status, 401)
    }
    const blocked = await request(port, '/_gateway/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'token=master-token',
    })
    assert.equal(blocked.status, 429)
    assert.match(blocked.body, /尝试次数过多/)
  } finally {
    await ctx.disposeAll()
    await closeServer(upstream.server)
  }
})

test('switchable：/info 上报版本、/config 保存不丢 config.json 里的其它字段', async () => {
  const savedHome = process.env.DSH_HOME
  const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-gateway-switchcfg-'))
  process.env.DSH_HOME = tmpHome
  try {
    mkdirSync(join(tmpHome, 'dsh-gateway'), { recursive: true })
    writeFileSync(join(tmpHome, 'dsh-gateway', 'config.json'), JSON.stringify({
      mode: 'switchable',
      upstream: 'http://127.0.0.1:1',
      upstreamToken: 'old-token',
      listenPort: 8555,
      forwardAll: true,
      insecureTls: true,
      upstreamAuthorization: 'Basic old',
    }))
    const routes = []
    const ctx = makeCtx({
      // 本机端口必须与 upstream 端口不同，否则会触发 index.js 的自环守卫。
      port: 2,
      protocol: 'http:',
      register(route) { routes.push(route); return () => {} },
    })
    apply(ctx, {
      mode: 'switchable',
      serveLocal: false,
      upstream: 'http://127.0.0.1:1',
      upstreamToken: 'old-token',
    })
    try {
      const route = routes.find((entry) => entry.path === '/_gateway')
      assert.ok(route, 'switch control route must be registered')

      const info = fakeResponse()
      route.handler(fakeRequest('GET', '/_gateway/info'), info)
      const parsedInfo = JSON.parse(info.body)
      const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
      assert.equal(parsedInfo.ok, true)
      assert.equal(parsedInfo.mode, 'switchable')
      assert.equal(parsedInfo.plugin, pkg.version)

      const saved = fakeResponse()
      route.handler(fakeRequest('POST', '/_gateway/config', JSON.stringify({
        upstream: 'http://127.0.0.1:9',
        token: 'new-token',
        authorization: '',
        insecureTls: false,
      }), { 'content-type': 'application/json', host: '127.0.0.1:1' }), saved)
      await waitUntil(() => saved.body !== '', 'config response')
      assert.equal(saved.statusCode, 200)
      const parsedSaved = JSON.parse(saved.body)
      assert.equal(parsedSaved.ok, true)
      assert.equal(parsedSaved.upstream, 'http://127.0.0.1:9')

      const file = JSON.parse(readFileSync(join(tmpHome, 'dsh-gateway', 'config.json'), 'utf8'))
      assert.equal(file.mode, 'switchable')
      assert.equal(file.upstream, 'http://127.0.0.1:9')
      assert.equal(file.upstreamToken, 'new-token')
      assert.equal(file.listenPort, 8555, '面板不管理的 listenPort 必须保留')
      assert.equal(file.forwardAll, true, '面板不管理的 forwardAll 必须保留')
      assert.equal('insecureTls' in file, false, '取消自签证书后该键应移除')
      assert.equal('upstreamAuthorization' in file, false, '清空反代认证后该键应移除')
    } finally {
      await ctx.disposeAll()
    }
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
  }
})

test('打包合同：npm 包名、cordis.patch.yml 的 insert.name、client.js 的模块 id 三处一致', () => {
  const root = new URL('../', import.meta.url)
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
  const patch = readFileSync(new URL('cordis.patch.yml', root), 'utf8')
  const client = readFileSync(new URL('client.js', root), 'utf8')
  const matched = /^\s*name:\s*'?([^'\s#]+)'?\s*$/m.exec(patch)
  assert.ok(matched, 'cordis.patch.yml 必须有一行 name: <包名>')
  assert.equal(matched[1], pkg.name, 'bundle patch 的 insert.name 必须等于 npm 包名')
  const escaped = pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  assert.match(client, new RegExp(`id:\\s*'${escaped}'`), 'client.js 的 __ModuleLoader__ id 必须等于 npm 包名')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.publishConfig?.access ?? 'public', 'public')
  // npm 发布靠 files 白名单：运行时文件一个都不能漏，测试/工具不进包。
  for (const pattern of ['index.js', 'client.js', 'lib/*.js', 'cordis.patch.yml']) {
    assert.ok(pkg.files.includes(pattern), `files 缺少 ${pattern}`)
  }
  for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'lib/upstream.js', 'lib/server.js', 'lib/control.js']) {
    assert.ok(existsSync(new URL(file, root)), `运行时文件缺失: ${file}`)
  }
  assert.equal(pkg.private, undefined, 'npm 包不能标 private')
})
