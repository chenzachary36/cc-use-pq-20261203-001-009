import { createPublicKey } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { verifyExport } from './export.js'

async function readBoundedJson(path, maxBytes) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw new Error('审计文件大小或类型无效')
    const bytes = Buffer.alloc(stat.size + 1)
    let total = 0
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total)
      if (!bytesRead) break
      total += bytesRead
    }
    if (total !== stat.size) throw new Error('审计文件在读取时发生变化')
    return JSON.parse(bytes.subarray(0, total).toString('utf8'))
  } finally {
    await handle.close()
  }
}

try {
  const [, , project, publicKey, page, previous, ...extra] = process.argv
  if (!page || extra.length) {
    throw new Error('用法为 npm run verify-export -- 项目编号 审计公钥文件 审计页.json [上次核对点.json]')
  }
  const key = createPublicKey(await readFile(publicKey))
  const payload = await readBoundedJson(page, 512 * 1024)
  const checkpoint = previous ? await readBoundedJson(previous, 1024) : undefined
  const result = verifyExport(project, payload, key, checkpoint)
  console.log(JSON.stringify(result))
} catch (error) {
  console.error(`审计页核对失败。${error.message}`)
  process.exitCode = 1
}
