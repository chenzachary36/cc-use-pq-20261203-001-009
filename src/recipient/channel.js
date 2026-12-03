import { request, Agent } from 'node:https'
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { TextDecoder } from 'node:util'
import { digest, id, object, sha256, text } from '../contract.js'

const decoder = new TextDecoder('utf-8', { fatal: true })
const maximumResponse = 1024 * 1024
const deadline = 25_000

export class RemoteFault extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'RemoteFault'
    this.status = status
    this.code = code
    this.details = details
  }
}

function protocol(check, message) {
  if (!check) throw new Error(message)
}

export function clientConfig(path) {
  const base = dirname(resolve(path))
  const input = object(JSON.parse(readFileSync(path, 'utf8')), [
    'url', 'keyFile', 'certFile', 'serverCaFile',
  ], '接收端配置')
  const source = (value, label) => readFileSync(resolve(base, text(value, label, 4096)))
  return {
    origin: input.url,
    key: source(input.keyFile, '客户端密钥路径'),
    cert: source(input.certFile, '客户端证书路径'),
    ca: source(input.serverCaFile, '服务器信任根路径'),
  }
}

function serverOrigin(value) {
  const url = new URL(text(value, '服务地址', 2048))
  protocol(url.protocol === 'https:' && !url.username && !url.password &&
    url.pathname === '/' && !url.search && !url.hash, '服务地址须为 HTTPS 来源')
  return url
}

function responseLength(headers) {
  const value = headers['content-length']
  protocol(typeof value === 'string' && /^(?:0|[1-9][0-9]{0,7})$/.test(value), '服务响应缺少有效长度')
  return Number(value)
}

function decodeJson(headers, bytes) {
  protocol(headers['content-type'] === 'application/json; charset=utf-8', '服务响应不是 UTF-8 JSON')
  return JSON.parse(decoder.decode(bytes))
}

export class Channel {
  #origin
  #agent
  #key
  #cert
  #ca

  constructor({ origin, key, cert, ca }) {
    this.#origin = serverOrigin(origin)
    this.#key = key
    this.#cert = cert
    this.#ca = ca
    this.#agent = new Agent({ keepAlive: true, maxSockets: 2 })
    this.identity = Object.freeze({
      origin: this.#origin.origin,
      certificate: sha256(new X509Certificate(cert).raw),
    })
  }

  close() {
    this.#agent.destroy()
  }

  async #send(method, path, headers = {}, body) {
    const binary = Buffer.isBuffer(body)
    const payload = body === undefined ? undefined : binary ? body : Buffer.from(JSON.stringify(body))
    const contentType = binary ? 'application/octet-stream' : 'application/json'
    const result = await new Promise((resolve, reject) => {
      const req = request(new URL(path, this.#origin), {
        method, agent: this.#agent, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
        key: this.#key, cert: this.#cert, ca: this.#ca, rejectUnauthorized: true,
        signal: AbortSignal.timeout(deadline),
        headers: payload ? { ...headers, 'Content-Type': contentType, 'Content-Length': payload.length } : headers,
      }, async res => {
        try {
          const length = responseLength(res.headers)
          const parts = []
          let received = 0
          if (method !== 'HEAD') {
            protocol(length <= maximumResponse, '服务响应超过已配置的范围')
            for await (const part of res) {
              received += part.length
              protocol(received <= length, '服务响应超出声明的长度')
              parts.push(part)
            }
            protocol(received === length, '服务响应在完成前中断')
          } else {
            for await (const part of res) protocol(part.length === 0, 'HEAD 返回了材料内容')
          }
          protocol(res.complete, '服务响应在完成前中断')
          resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(parts, received) })
        } catch (error) {
          res.destroy()
          reject(error)
        }
      })
      req.once('error', reject)
      req.end(payload)
    })
    if (result.status >= 200 && result.status < 300) return result
    if (method !== 'HEAD' && result.headers['content-type'] === 'application/json; charset=utf-8') {
      const { error } = decodeJson(result.headers, result.bytes)
      if (error && typeof error.code === 'string' && typeof error.message === 'string') {
        throw new RemoteFault(result.status, error.code, error.message, error.details)
      }
    }
    throw new RemoteFault(result.status, 'unexpected_status', `交付服务返回 HTTP ${result.status}`)
  }

  async json(method, path, body, headers) {
    protocol(typeof path === 'string' && path.startsWith('/v1/projects/'), '请求路径超出材料交付接口')
    const result = await this.#send(method, path, headers, body)
    protocol(result.status === 200 || result.status === 201, '服务返回了意外的状态')
    return { status: result.status, data: decodeJson(result.headers, result.bytes) }
  }

  #grant(project, grantId) {
    return `/v1/projects/${id(project, '项目编号')}/grants/${id(grantId, '授权编号')}`
  }

  #item(project, grantId, itemId) {
    return this.#grant(project, grantId) + '/items/' + id(itemId, '材料编号')
  }

  async manifest(project, grantId) {
    const result = await this.#send('GET', this.#grant(project, grantId))
    protocol(result.status === 200, '服务返回了意外的清单状态')
    return decodeJson(result.headers, result.bytes)
  }

  async describe(project, grantId, item) {
    const result = await this.#send('HEAD', this.#item(project, grantId, item.id), { 'If-Match': `"${item.sha256}"` })
    protocol(result.status === 200 && responseLength(result.headers) === item.bytes &&
      result.headers.etag === `"${item.sha256}"` &&
      result.headers['x-release-generation'] === String(item.generation),
    '材料头信息与当前授权清单不一致')
    const maximum = Number(result.headers['x-max-range-bytes'])
    protocol(Number.isSafeInteger(maximum) && maximum >= 1024 && maximum <= maximumResponse, '服务分段上限无效')
    return maximum
  }

  async read(project, grantId, item, start, end) {
    const result = await this.#send('GET', this.#item(project, grantId, item.id), {
      Range: `bytes=${start}-${end - 1}`, 'If-Match': `"${item.sha256}"`,
    })
    const actual = sha256(result.bytes)
    const digestHeader = `sha-256=:${Buffer.from(actual, 'hex').toString('base64')}:`
    protocol(result.status === 206 && result.headers['content-range'] === `bytes ${start}-${end - 1}/${item.bytes}` &&
      result.headers.etag === `"${item.sha256}"` && result.bytes.length === end - start &&
      result.headers['x-release-generation'] === String(item.generation) &&
      result.headers['content-digest'] === digestHeader, '分段响应与请求范围或摘要不一致')
    return result.bytes
  }

  async acknowledge(project, grantId, item) {
    const result = await this.#send('POST', this.#item(project, grantId, item.id) + '/receipt', {}, {
      sha256: digest(item.sha256), receiptContext: digest(item.receiptContext),
    })
    const data = decodeJson(result.headers, result.bytes)
    protocol([200, 201].includes(result.status) && data.itemId === item.id && data.sha256 === item.sha256 &&
      data.created === (result.status === 201) && typeof data.receivedAt === 'string', '服务回执与提交的材料不一致')
    return data
  }
}
