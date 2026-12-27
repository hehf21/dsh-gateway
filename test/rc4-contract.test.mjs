/**
 * rc4 宿主合同测试：把对 DSH 0.3.x 内部表面的依赖钉成可执行断言。
 *
 * 覆盖：
 *  1. webServer.register 的 prefix 路由形状（kind/path/auth:'required'）
 *  2. webserver/index-inject 的行形状（{kind:'script', placement:'body', text}）
 *  3. webserver/entry-url 的条目形状（{label,url,open} 对象，令牌在 url 查询参数里转成 cookie）
 *  4. switchable 的 /_gateway/ping 要能返回远端 DSH 版本（remoteDsh）
 *
 * 跑法：node --test test/rc4-contract.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-gateway-contract-'))

import { apply } from '../index.js'
import { attachClient } from '../lib/attach.js'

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

/** 发一个真实 HTTP 请求。 */
function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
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
async function waitUntil(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/**
 * 假 cordis 上下文：register 收集路由，on/emit 走同一张监听表，
 * emit 支持 cordis 的 (event, ...args) 与 (service, event, ...args) 两种调用形态。
 */
function fakeCtx(webServer) {
  const disposers = []
  const listeners = new Map()
  const routes = []
  const dispatch = (event, args) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
  }
  return {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const at = routes.indexOf(route)
          if (at !== -1) routes.splice(at, 1)
        }
      },
      ...webServer,
    },
    routes,
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const at = list.indexOf(listener)
        if (at !== -1) list.splice(at, 1)
      }
    },
    emit(...args) {
      if (typeof args[0] === 'string') dispatch(args[0], args.slice(1))
      else dispatch(args[1], args.slice(2))
    },
    emitInject(table) {
      dispatch('webserver/index-inject', [table])
    },
    get: () => undefined,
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

/** 造一个假请求（控制面处理器只需要 method/url/headers 与可读 body）。 */
function fakeRequest(method, url) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = {}
  req.setEncoding = () => {}
  req.destroy = () => {}
  process.nextTick(() => req.emit('end'))
  return req
}

/** 收集型假响应。 */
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

test('rc4 合同：路由注册形状 + entry-url 对象条目铸 cookie + 注入行形状', async () => {
  const seenCookies = []
  // 假 DSH：根路径带合法启动令牌时 303 并种 dsh-auth cookie（rc4 host-authentication-token 的行为）。
  const dsh = await listen((req, res) => {
    seenCookies.push(req.headers.cookie ?? '')
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/' && url.searchParams.get('token') === 'launch-123') {
      res.writeHead(303, { location: './', 'set-cookie': 'dsh-auth-test=abc; Path=/; HttpOnly' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`dsh ${req.url}`)
  })

  const ctx = fakeCtx({ port: dsh.port, protocol: 'http:' })
  // rc4 的 entry-url 条目是对象 {label,url,open}，不是裸字符串。
  ctx.on('webserver/entry-url', (base, entries) => {
    entries.push({ label: 'dsh web', url: `${base}/?token=launch-123`, open: true })
  })

  const port = await freePort()
  apply(ctx, { mode: 'server', listenHost: '127.0.0.1', listenPort: port, token: 'secret' })
  try {
    await waitUntil(async () => (await request(port, '/')).status === 401, 'gateway listener')

    // 1) 注册形状：prefix + auth:'required'（缺 auth 时 rc4 的默认语义未定义，必须显式）。
    const route = ctx.routes.find((entry) => entry.path === '/_gateway')
    assert.ok(route, 'control route must be registered')
    assert.equal(route.kind, 'prefix')
    assert.equal(route.auth, 'required')

    // 2) 注入行形状：script/body。0.1.5 起第一行是 pdf polyfill——它必须最早执行，
    //    抢在任何懒加载 chunk 之前补上 Map/Set 的 upsert 与 Uint8Array 的 toHex/toBase64，
    //    其后才是胶囊行与 epoch 守望。顺序写死成断言，谁再插队就会红。
    const table = []
    ctx.emitInject(table)
    assert.equal(table.length, 3, 'server mode injects polyfill + pill + epoch rows')
    for (const row of table) {
      assert.equal(row.kind, 'script')
      assert.equal(row.placement, 'body')
      assert.equal(typeof row.text, 'string')
    }
    assert.match(table[0].text, /__DSH_UPSERT_POLYFILL__/, 'polyfill must be injected first')
    assert.match(table[1].text, /__DSH_GATEWAY_OPEN__/, 'pill row follows the polyfill')
    assert.ok(table.some((row) => row.text.includes('/_gateway/epoch')), 'epoch watcher row present')

    // 3) entry-url 对象条目 → 启动令牌 → 铸出 dsh-auth cookie 带给上游。
    const res = await request(port, '/hello', { 'x-dsh-gateway-token': 'secret' })
    assert.equal(res.status, 200)
    assert.ok(
      seenCookies.some((cookie) => cookie.includes('dsh-auth-test=abc')),
      `upstream must receive the minted cookie, saw: ${JSON.stringify(seenCookies)}`,
    )
  } finally {
    await ctx.disposeAll()
    dsh.server.closeAllConnections()
    await new Promise((resolve) => dsh.server.close(resolve))
  }
})

test('rc4 合同：switchable 的 ping 返回远端 DSH 版本', async () => {
  const remote = await listen((req, res) => {
    if (req.url === '/_gateway/info') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, dsh: '9.9.9-test' }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('remote')
  })

  const ctx = fakeCtx({ port: 1, protocol: 'http:' })
  apply(ctx, {
    mode: 'switchable',
    serveLocal: false,
    upstream: `http://127.0.0.1:${remote.port}`,
    upstreamToken: 'tok',
  })
  try {
    const route = ctx.routes.find((entry) => entry.path === '/_gateway')
    assert.ok(route, 'switch control route must be registered')
    assert.equal(route.auth, 'required')

    const table = []
    ctx.emitInject(table)
    assert.equal(table.length, 3, 'switchable injects polyfill + pill + epoch rows')
    assert.equal(table[0].kind, 'script')
    assert.equal(table[0].placement, 'body')
    assert.match(table[0].text, /__DSH_UPSERT_POLYFILL__/, 'polyfill leads in switchable too')
    assert.match(table[2].text, /_gateway\/epoch/)

    const ping = fakeResponse()
    route.handler(fakeRequest('GET', '/_gateway/ping'), ping)
    await waitUntil(() => ping.body !== '', 'ping response')
    const parsed = JSON.parse(ping.body)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.remoteDsh, '9.9.9-test')

    // epoch 端点：拿不到代次时回 null 而不是抛（假 ctx 的 webServer 不可达）。
    const epochRes = fakeResponse()
    route.handler(fakeRequest('GET', '/_gateway/epoch'), epochRes)
    await waitUntil(() => epochRes.body !== '', 'epoch response')
    assert.equal(JSON.parse(epochRes.body).epoch, null)
  } finally {
    await ctx.disposeAll()
    remote.server.closeAllConnections()
    await new Promise((resolve) => remote.server.close(resolve))
  }
})

test('plugins 按 rev 分流：本机 rev 留本机、外来 rev 转上游', async () => {
  const upstream = await listen((req, res) => {
    if (req.url.includes('rev=serverrev')) {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('upstream-plugins')
      return
    }
    res.writeHead(404)
    res.end('nope')
  })
  const local = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`local ${req.url}`)
  })
  const cfg = { upstream: new URL(`http://127.0.0.1:${upstream.port}`), token: 'tok', insecureTls: false }
  let detached = false
  const detach = attachClient(cfg, local.server, undefined, { localBundleRevs: () => new Set(['localrev']) })
  const stop = () => {
    if (detached) return
    detached = true
    detach()
  }
  try {
    const mine = await request(local.port, '/plugins/??x/client.js&rev=localrev')
    assert.match(mine.body, /^local /)
    const theirs = await request(local.port, '/plugins/??x/client.js&rev=serverrev')
    assert.equal(theirs.body, 'upstream-plugins')
    stop()
    const restored = await request(local.port, '/plugins/??x/client.js&rev=serverrev')
    assert.match(restored.body, /^local /)
  } finally {
    stop()
    upstream.server.closeAllConnections()
    local.server.closeAllConnections()
    await new Promise((resolve) => upstream.server.close(resolve))
    await new Promise((resolve) => local.server.close(resolve))
  }
})
