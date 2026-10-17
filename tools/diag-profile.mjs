// 诊断：在目标机上用应用自带的 Electron-as-node 组合 profile，看看 bundle/行有没有被跳过。
import { pathToFileURL } from 'node:url'

const bootUrl = pathToFileURL('D:/Deepseek harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js').href
const mod = await import(bootUrl)
console.log('exports:', Object.keys(mod).join(','))
for (const key of Object.keys(mod)) {
  const value = mod[key]
  console.log(`  ${key}: ${typeof value}${typeof value === 'function' ? ` arity=${value.length}` : ''}`)
}

const profileDir = 'C:/Users/HY/.dsh/profiles/desktop'
try {
  const profile = await mod.loadProfileDirectory(profileDir)
  console.log('profile keys:', Object.keys(profile).join(','))
  for (const [key, value] of Object.entries(profile)) {
    if (Array.isArray(value)) console.log(`  ${key}: array(${value.length})`, JSON.stringify(value).slice(0, 1200))
    else if (value !== null && typeof value === 'object') console.log(`  ${key}: object`, JSON.stringify(value).slice(0, 1200))
    else console.log(`  ${key}:`, String(value).slice(0, 400))
  }
  if (typeof mod.reportSkippedBundles === 'function') {
    console.log('--- reportSkippedBundles')
    mod.reportSkippedBundles('dsh', profile)
  }
} catch (error) {
  console.log('LOAD FAIL:', error && error.message)
}
