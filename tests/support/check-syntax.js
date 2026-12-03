import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

let checked = 0
for (const directory of ['src', 'tests']) {
  for (const path of readdirSync(directory, { recursive: true }).sort()) {
    if (!path.endsWith('.js')) continue
    const check = spawnSync(process.execPath, ['--check', join(directory, path)], { stdio: 'inherit' })
    if (check.error) throw check.error
    if (check.status !== 0) process.exit(check.status ?? 1)
    checked++
  }
}
console.log(`已通过语法检查的 JavaScript 文件数为 ${checked}。`)
