import fs from 'node:fs'
const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const marker = 'const PILL_SCRIPT = String.raw'
const start = src.indexOf(marker)
if (start === -1) throw new Error('PILL_SCRIPT not found')
const open = src.indexOf('`', start)
const close = src.indexOf('`', open + 1)
if (open === -1 || close === -1) throw new Error('template literal not found')
const body = src.slice(open + 1, close)
fs.writeFileSync(new URL('../pill.tmp.js', import.meta.url), body)
console.log('extracted', body.length, 'bytes')
