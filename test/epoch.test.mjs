/**
 * 代次守望（EPOCH_SCRIPT）防刷新循环回归（2026-12-27 / 0.1.7）：
 *  - 同代不刷新；单次失配只记 strike，不触发 reload；
 *  - 连续两次失配才算真换代，触发一次 reload；
 *  - 同一标签页 60 秒内最多自动 reload 2 次，之后熔断并停掉轮询，页面不再刷新。
 *
 * 跑法：node --test test/epoch.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { EPOCH_SCRIPT } from '../lib/pill.js'
import { resolveConfig } from '../lib/config.js'

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

/**
 * 模拟一个标签页：sessionStorage 跨 reload 保留；每次 load() 是新的 window 全局。
 */
function makeTab() {
  const storage = new Map()
  const tab = {
    storage,
    hostEpoch: 'rev-a',
    reloads: [],
    warnings: [],
    polls: [],
    /** 模拟一次页面加载：返回 poll() 供测试手动驱动（不依赖真实定时器）。 */
    load(pageRev) {
      const polls = []
      tab.polls = polls
      const sessionStorage = {
        getItem: (key) => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => { storage.set(key, String(value)) },
      }
      const sandbox = {
        __DSH_BOOT__: { rev: pageRev },
        sessionStorage,
        fetch: async () => ({ ok: true, json: async () => ({ epoch: tab.hostEpoch }) }),
        location: { reload: () => { tab.reloads.push(pageRev) } },
        console: { warn: (...args) => { tab.warnings.push(args.join(' ')) } },
        setTimeout: (fn) => { polls.push(fn); return polls.length },
        setInterval: (fn) => { return 1 },
        Date, JSON, Array,
      }
      sandbox.window = sandbox
      sandbox.globalThis = sandbox
      vm.runInNewContext(EPOCH_SCRIPT, sandbox)
      assert.equal(polls.length, 1, 'EPOCH_SCRIPT 应通过 setTimeout 注册第一次探测')
      return polls[0]
    },
  }
  return tab
}

test('EPOCH_SCRIPT：同代不刷新，单次失配不刷新，同代后重置连续计数', async () => {
  const tab = makeTab()
  let poll = tab.load('rev-a')

  tab.hostEpoch = 'rev-a'
  poll(); await flush()
  assert.equal(tab.reloads.length, 0)

  // 单次失配（例如缓存过期/瞬时抖动）只记 strike，不刷新。
  tab.hostEpoch = 'rev-b'
  poll(); await flush()
  assert.equal(tab.reloads.length, 0)
  assert.match(tab.warnings.at(-1), /epoch mismatch \(1\/2\): page rev-a vs host rev-b/)

  // 回到同代 → strikes 归零；再来一次失配仍然只是第 1 次。
  tab.hostEpoch = 'rev-a'
  poll(); await flush()
  tab.hostEpoch = 'rev-b'
  poll(); await flush()
  assert.equal(tab.reloads.length, 0)
  assert.match(tab.warnings.at(-1), /epoch mismatch \(1\/2\)/)

  // 连续第二次失配 → 认定为真换代，自动刷新一次。
  poll(); await flush()
  assert.deepEqual(tab.reloads, ['rev-a'])
  assert.match(tab.warnings.at(-1), /upstream generation rev-a -> rev-b; reloading/)
})

test('EPOCH_SCRIPT：同一标签页 60 秒内最多自动刷新 2 次，之后熔断不再刷新', async () => {
  const tab = makeTab()
  tab.hostEpoch = 'rev-new'

  // 第 1 次页面：连续两次失配 → reload #1
  let poll = tab.load('rev-old')
  poll(); await flush()
  poll(); await flush()
  assert.equal(tab.reloads.length, 1)

  // 第 2 次页面（reload 后新全局，sessionStorage 保留）：仍然失配 → reload #2
  poll = tab.load('rev-old')
  poll(); await flush()
  poll(); await flush()
  assert.equal(tab.reloads.length, 2)

  // 第 3 次页面：预算用尽 → 不再 reload，并打印熔断诊断、停掉轮询
  poll = tab.load('rev-old')
  poll(); await flush()
  poll(); await flush()
  assert.equal(tab.reloads.length, 2, '60 秒窗口内第 3 次不得再刷新')
  assert.match(tab.warnings.at(-1), /auto reload paused to avoid a loop/)
  const warningsAfterPause = tab.warnings.length
  poll(); await flush()
  assert.equal(tab.reloads.length, 2)
  assert.equal(tab.warnings.length, warningsAfterPause, '熔断后不再轮询/刷屏')

  const stored = JSON.parse(tab.storage.get('dsh-gateway-epoch-reloads'))
  assert.equal(stored.length, 2)
  assert.ok(stored.every((t) => typeof t === 'number'))
})

test('autoReloadEpoch 在 switchable/client 配置里也能关闭（默认 true）', () => {
  const base = { mode: 'switchable', upstream: 'http://10.0.0.2:8445', upstreamToken: 't' }
  assert.equal(resolveConfig(base).autoReloadEpoch, true)
  assert.equal(resolveConfig({ ...base, autoReloadEpoch: false }).autoReloadEpoch, false)
  assert.equal(resolveConfig({ ...base, mode: 'client' }).autoReloadEpoch, true)
  assert.equal(resolveConfig({ ...base, mode: 'client', autoReloadEpoch: false }).autoReloadEpoch, false)
})
