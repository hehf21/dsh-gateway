// 诊断：在客户端看插件是否读到了 config.json（mode 是否为 off 之外的取值）。
import { apply } from 'file:///C:/dsh-plugins/dsh-gateway/index.js'

console.log('DSH_HOME =', process.env.DSH_HOME ?? '(unset)')
const ctx = {
  webServer: {
    port: 1,
    protocol: 'http:',
    register(route) { console.log('ROUTE registered:', route.path); return () => {} },
  },
  get() { return undefined },
  effect(fn) { const disposer = fn(); console.log('EFFECT ->', typeof disposer); return disposer },
  on(name) { console.log('ON', name); return () => {} },
}
try {
  apply(ctx, { mode: 'off' })
  console.log('APPLY OK')
} catch (error) {
  console.log('APPLY FAIL:', error.message)
}
