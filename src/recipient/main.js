import { Channel, clientConfig } from './channel.js'
import { receive } from './transfer.js'

let channel
try {
  const [, , config, project, grantId, itemId, output, ...extra] = process.argv
  if (!output || extra.length) {
    throw new Error('用法为 npm run receive -- 接收配置.json 项目编号 授权编号 材料编号 目标路径')
  }
  channel = new Channel(clientConfig(config))
  const done = await receive(channel, { project, grantId, itemId, output })
  console.log(JSON.stringify(done))
} catch (error) {
  console.error(`材料接收失败。${error.message}`)
  process.exitCode = 1
} finally {
  channel?.close()
}
