import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { Directory } from './directory.js'
import { integer, object, oneOf, text } from '../contract.js'
import { badInput } from '../fault.js'

export function readConfig(path) {
  const input = JSON.parse(readFileSync(path, 'utf8'))
  object(input, ['listen', 'tls', 'database', 'directory', 'limits', 'auditKeyFile'], '配置')
  const base = dirname(resolve(path))
  const source = (value, label) => resolve(base, text(value, label, 4096))
  const listen = object(input.listen, ['host', 'port'], '监听地址')
  const tls = object(input.tls, ['keyFile', 'certFile', 'clientCaFile'], '通信证书')
  const limits = object(input.limits ?? {}, ['chunkBytes', 'caseBytes', 'openDrafts', 'grantHours'], '服务限额')
  const chunkBytes = integer(limits.chunkBytes ?? 256 * 1024, '分片上限', 1024, 1024 * 1024)
  const caseBytes = integer(limits.caseBytes ?? 64 * 1024 * 1024, '单版本上限', chunkBytes, 256 * 1024 * 1024)
  const database = source(input.database, '数据库路径')
  badInput(![tls.keyFile, tls.certFile, tls.clientCaFile].some(value =>
    typeof value === 'string' && resolve(base, value) === database), '数据库必须与证书和密钥使用不同的路径')
  const auditKeyFile = source(input.auditKeyFile, '审计签名私钥路径')
  badInput(auditKeyFile !== database && auditKeyFile !== source(tls.keyFile, '服务器密钥路径'),
    '审计签名须使用独立密钥文件')
  const auditKey = createPrivateKey(readFileSync(auditKeyFile))
  badInput(auditKey.asymmetricKeyType === 'ed25519', '审计签名须使用 Ed25519 私钥')
  return {
    auditKey,
    host: oneOf(listen.host, ['127.0.0.1', '::1', '0.0.0.0', '::'], '监听地址'),
    port: integer(listen.port, '端口', 0, 65535),
    database,
    directory: new Directory(input.directory),
    tls: {
      key: readFileSync(source(tls.keyFile, '服务器密钥路径')),
      cert: readFileSync(source(tls.certFile, '服务器证书路径')),
      ca: readFileSync(source(tls.clientCaFile, '客户端信任根路径')),
    },
    limits: {
      chunkBytes, caseBytes,
      openDrafts: integer(limits.openDrafts ?? 8, '单项目开放草稿上限', 1, 100),
      grantHours: integer(limits.grantHours ?? 72, '授权时长上限', 1, 720),
    },
  }
}
