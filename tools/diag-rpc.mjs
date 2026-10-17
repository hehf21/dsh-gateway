// 诊断：自签 dsh-auth cookie，查宿主插件清单里 gateway 这一行的状态与错误。
// 用法：node diag-rpc.mjs <port>
import fs from 'node:fs'
import { createHash, createHmac } from 'node:crypto'

const port = process.argv[2]
if (!port) throw new Error('usage: node diag-rpc.mjs <port>')
const home = process.env.USERPROFILE
const authority = `127.0.0.1:${port}`
const origin = `http://${authority}`

const lines = fs.readFileSync(`${home}/.dsh/.credentials.yaml`, 'utf8').split(/\r?\n/u)
const at = lines.findIndex((line) => line.includes('client-connection/browser-session'))
if (at === -1) throw new Error('no browser-session record')
let secret
for (let i = at; i < Math.min(at + 8, lines.length); i += 1) {
  const match = lines[i].match(/^\s*secret:\s*(\S+)\s*$/u)
  if (match) { secret = Buffer.from(match[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64'); break }
}
if (!secret) throw new Error('no secret in record')

const name = `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`
const now = Date.now()
const body = Buffer.from(JSON.stringify({ version: 1, authority, issuedAt: now, expiresAt: now + 3_600_000 }), 'utf8').toString('base64url')
const signature = createHmac('sha256', secret).update(body).digest('base64url')
const cookie = `${name}=v1.${body}.${signature}`

async function call(method, payload) {
  const response = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, cookie },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method, payload }),
  })
  const text = await response.text()
  try { return JSON.parse(text) } catch { return { status: response.status, text: text.slice(0, 500) } }
}

const listed = await call('pluginInventory/list', { args: {} })
const value = listed?.result?.value
if (!value || !Array.isArray(value.entries)) {
  console.log('unexpected:', JSON.stringify(listed).slice(0, 600))
  process.exit(0)
}
console.log('total entries:', value.entries.length)
const interesting = value.entries.filter((entry) => /gateway|qqbot|mnemon|sysmon|md-studio/iu.test(`${entry.entryId} ${entry.moduleName}`) || entry.fiberPhase === 'failed')
if (interesting.length === 0) console.log('no marker entries, no failed fibers')
for (const entry of interesting) console.log(JSON.stringify(entry))

