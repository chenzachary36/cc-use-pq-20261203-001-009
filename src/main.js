import { once } from 'node:events'
import { readConfig } from './admission/config.js'
import { listen } from './transport/server.js'

try {
  const [, , path, ...extra] = process.argv
  if (!path || extra.length) throw new Error('用法为 npm start -- 配置文件.json')
  const config = readConfig(path)
  const server = await listen(config)
  const { address, port } = server.address()
  console.log(JSON.stringify({ message: '材料交付服务已启动', address, port }))
  const close = () => server.close()
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  await once(server, 'close')
} catch (error) {
  console.error(`服务退出。${error.message}`)
  process.exitCode = 1
}
