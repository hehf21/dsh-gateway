// 验证逃生口：switch.json 记着 gateway 时，DSH_GATEWAY_FORCE_LOCAL 能否压回 local。
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const home = mkdtempish('gw-escape-')
process.env.DSH_HOME = home
mkdirSync(join(home, 'dsh-gateway'), { recursive: true })
writeFileSync(join(home, 'dsh-gateway', 'switch.json'), JSON.stringify({ target: 'gateway' }))

const mod = await import('../lib/attach.js')

const a = mod.readSwitchTarget()
console.log('switch.json=gateway, 无环境变量      ->', a, a === 'gateway' ? 'PASS(复现死循环)' : 'FAIL')

process.env.DSH_GATEWAY_FORCE_LOCAL = '1'
const b = mod.readSwitchTarget()
console.log('switch.json=gateway, FORCE_LOCAL=1   ->', b, b === 'local' ? 'PASS(逃生口生效)' : 'FAIL')

delete process.env.DSH_GATEWAY_FORCE_LOCAL
process.env.DSH_GATEWAY_FORCE_LOCAL = 'true'
const c = mod.readSwitchTarget()
console.log('FORCE_LOCAL=true                     ->', c, c === 'local' ? 'PASS' : 'FAIL')

process.env.DSH_GATEWAY_FORCE_LOCAL = '0'
const d = mod.readSwitchTarget()
console.log('FORCE_LOCAL=0 (不该误触发)            ->', d, d === 'gateway' ? 'PASS(未误伤)' : 'FAIL')

rmSync(home, { recursive: true, force: true })

function mkdtempish(p) {
  const base = join(tmpdir(), p + Date.now() + '-' + Math.random().toString(36).slice(2))
  mkdirSync(base, { recursive: true })
  return base
}
