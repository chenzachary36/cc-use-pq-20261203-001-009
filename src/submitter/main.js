import { readFile } from 'node:fs/promises'
import { Channel, clientConfig } from '../recipient/channel.js'
import { prepareBundle } from './files.js'
import { submit } from './send.js'

let channel
try {
  const [, , config, project, caseId, manifestPath, ...extra] = process.argv
  if (!manifestPath || extra.length) {
    throw new Error('用法为 npm run submit -- 提交配置.json 项目编号 档案编号 本地清单.json')
  }
  const bytes = await readFile(manifestPath)
  if (bytes.length > 32 * 1024) throw new Error('本地清单长度超出限额')
  const input = JSON.parse(bytes.toString('utf8'))
  const bundle = await prepareBundle(input, manifestPath)
  channel = new Channel(clientConfig(config))
  const sealed = await submit(channel, { project, caseId, ...bundle })
  console.log(JSON.stringify({ caseId, revision: sealed.revision, state: sealed.state, manifestDigest: sealed.manifestDigest }))
} catch (error) {
  console.error(`材料提交失败。${error.message}`)
  process.exitCode = 1
} finally {
  channel?.close()
}
