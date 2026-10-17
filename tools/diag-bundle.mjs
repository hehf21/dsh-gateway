// 诊断：用本机凭据自签 cookie，取 index 里真实的插件脚本地址并请求一次，确认"静态资源留本机"是通的。
import fs from 'node:fs'
import { createHash, createHmac } from 'node:crypto'

const port = process.argv[2]
if (!port) throw new Error('usage: node diag-bundle.mjs <port>')
const authority = `127.0.0.1:${port}`
const origin = `http://${authority}`
const lines = fs.readFileSync(`${process.env.USERPROFILE}/.dsh/.credentials.yaml`, 'utf8').split(/\r?\n/u)
const at = lines.findIndex((line) => line.includes('client-connection/browser-session'))
let secret
for (let i = at; i < Math.min(at + 8, lines.length); i += 1) {
  const match = lines[i].match(/^\s*secret:\s*(\S+)\s*$/u)
  if (match) { secret = Buffer.from(match[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64'); break }
}
const name = `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`
const now = Date.now()
const body = Buffer.from(JSON.stringify({ version: 1, authority, issuedAt: now, expiresAt: now + 3_600_000 }), 'utf8').toString('base64url')
const cookie = `${name}=v1.${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`

const index = await fetch(`${origin}/`, { headers: { cookie, accept: 'text/html' } })
const html = await index.text()
console.log('index', index.status, 'len', html.length)
const match = /src="(plugins\/\?\?[^"]+)"/u.exec(html)
if (!match) { console.log('no plugin script found'); process.exit(0) }
const src = match[1].replaceAll('&amp;', '&')
console.log('first script', src.slice(0, 100))
const bundle = await fetch(`${origin}/${src}`, { headers: { cookie } })
console.log('bundle', bundle.status, 'len', (await bundle.arrayBuffer()).byteLength)
