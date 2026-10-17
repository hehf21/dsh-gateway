/**
 * 注入脚本的最小 DOM 冒烟测试：挂载胶囊、点击切换、网关模式下显示延迟。
 * 不验证样式，只验证行为与请求内容。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

/** 从 index.js 里取出 String.raw 的注入脚本正文。 */
function extractPill() {
  const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const marker = 'const PILL_SCRIPT = String.raw'
  const start = source.indexOf(marker)
  assert.notEqual(start, -1, 'PILL_SCRIPT 常量没找到')
  const open = source.indexOf('`', start)
  const close = source.indexOf('`', open + 1)
  assert.notEqual(open, -1)
  assert.notEqual(close, -1)
  return source.slice(open + 1, close)
}

/** 解析 root.innerHTML 里的两个按钮。 */
function parseButtons(html) {
  const buttons = []
  const pattern = /<button data-t="(local|gateway)" class="([^"]*)">([^<]*)<\/button>/g
  let match
  while ((match = pattern.exec(html)) !== null) {
    const target = match[1]
    const className = match[2]
    buttons.push({
      className,
      disabled: false,
      style: {},
      handlers: {},
      addEventListener(type, handler) { this.handlers[type] = handler },
      getAttribute(name) { return name === 'data-t' ? target : null },
      click() { this.handlers.click?.({ currentTarget: this }) },
    })
  }
  return buttons
}

/**
 * 用最小 DOM 跑一遍注入脚本。
 * @param {object} options - { status, ping }。
 * @returns {Promise<object>} 观测结果。
 */
async function runPill({ status, ping }) {
  const script = extractPill()
  const calls = []
  const intervals = []
  const buttons = []
  const msEl = { textContent: '', className: '', style: {} }
  const wrapEl = { style: {} }
  const dotEl = { style: {} }
  let reloaded = false
  let html = ''

  const root = {
    get innerHTML() { return html },
    set innerHTML(value) {
      html = value
      buttons.splice(0, buttons.length, ...parseButtons(value))
    },
    querySelector(selector) {
      if (selector === '.ms') return msEl
      if (selector === '.wrap') return wrapEl
      if (selector === '.dot') return dotEl
      return null
    },
    querySelectorAll(selector) { return selector === 'button' ? buttons : [] },
  }
  const host = {
    id: '',
    style: { cssText: '' },
    attachShadow() { return root },
  }
  const document = {
    readyState: 'complete',
    body: { children: [], appendChild(node) { this.children.push(node) } },
    createElement() { return host },
    addEventListener() {},
  }
  const reply = (value, ok = true) => ({
    ok,
    text: async () => JSON.stringify(value),
    json: async () => value,
  })
  const fetch = async (url, init) => {
    calls.push({ url, init })
    if (url === '/_gateway/status') return reply(status)
    if (url === '/_gateway/ping') return reply(ping)
    return reply({ ok: true })
  }

  const saved = {
    document: globalThis.document,
    fetch: globalThis.fetch,
    location: globalThis.location,
    setInterval: globalThis.setInterval,
    pill: globalThis.__DSH_GATEWAY_PILL__,
  }
  globalThis.document = document
  globalThis.fetch = fetch
  globalThis.location = { reload() { reloaded = true } }
  globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return 0 }
  delete globalThis.__DSH_GATEWAY_PILL__

  const tick = () => new Promise((resolve) => setImmediate(resolve))
  // eslint-disable-next-line no-new-func -- 注入脚本就是一段独立 IIFE 文本
  new Function(script)()
  await tick()
  await tick()

  const cleanup = () => {
    for (const [key, value] of Object.entries({
      document: saved.document,
      fetch: saved.fetch,
      location: saved.location,
      setInterval: saved.setInterval,
    })) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
    if (saved.pill === undefined) delete globalThis.__DSH_GATEWAY_PILL__
    else globalThis.__DSH_GATEWAY_PILL__ = saved.pill
  }

  return {
    document, host, buttons, msEl, calls, intervals, cleanup,
    get reloaded() { return reloaded },
    tick,
  }
}

test('注入脚本：加载即拉状态，胶囊已移除不再轮询', async () => {
  const state = await runPill({
    status: { switchable: true, target: 'local', upstream: 'http://10.0.0.2:8445', listen: '10.0.0.5:8445', addresses: [], devices: [] },
  })
  try {
    assert.ok(state.calls.some((call) => call.url === '/_gateway/status'), '必须请求 /_gateway/status')
    assert.equal(state.calls.some((call) => call.url === '/_gateway/ping'), false, '本机模式不该探测延迟')
    assert.equal(state.intervals.length, 0, '胶囊已移除，注入脚本不再自己轮询')
  } finally {
    state.cleanup()
  }
})

test('注入脚本：网关模式下也不轮询（延迟改由侧栏入口显示）', async () => {
  const state = await runPill({
    status: { switchable: true, target: 'gateway', upstream: 'http://10.0.0.2:8445', listen: '10.0.0.5:8445', addresses: [], devices: [] },
    ping: { ok: true, ms: 23 },
  })
  try {
    assert.equal(state.calls.some((call) => call.url === '/_gateway/ping'), false)
    assert.equal(state.intervals.length, 0)
  } finally {
    state.cleanup()
  }
})
