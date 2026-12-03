import { TextDecoder } from 'node:util'
import { decimal } from '../contract.js'
import { badInput, Fault, requireThat } from '../fault.js'

const defaultMaximum = 8 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function requestHeaders(req) {
  return {
    single(name) {
      const entries = req.headersDistinct[name] ?? []
      badInput(entries.length <= 1, `HTTP 头 ${name} 只能出现一次`)
      return entries[0]
    },
  }
}

export function requestTarget(url) {
  badInput(typeof url === 'string' && url.length <= 2048, '请求目标过长或缺失')
  const separator = url.indexOf('?')
  const pathname = separator < 0 ? url : url.slice(0, separator)
  const query = separator < 0 ? '' : url.slice(separator + 1)
  badInput(/^\/(?:[a-z0-9_-]+(?:\/[a-z0-9_-]+)*)?$/.test(pathname),
    '请求路径只允许规范形式的标识')
  return { pathname, query }
}

export async function requestBody(req, headers, route) {
  const limit = route.maximum ?? defaultMaximum
  const declared = headers.single('content-length')
  const size = declared === undefined ? 0 : decimal(declared, 'Content-Length', 0)
  badInput(headers.single('transfer-encoding') === undefined, '须使用固定 Content-Length')
  badInput(headers.single('content-encoding') === undefined, '不支持压缩请求体')
  if (!route.body) {
    badInput(size === 0, '此操作不接收请求体')
    return undefined
  }
  requireThat(declared !== undefined, 411, 'length_required', '请求须声明 Content-Length')
  badInput(size > 0, '请求体不能为空')
  requireThat(size <= limit, 413, 'request_too_large', '请求体超过操作限额', { maxBytes: limit })
  const expected = route.body === 'json' ? 'application/json' : 'application/octet-stream'
  const actual = headers.single('content-type')?.toLowerCase()
  requireThat(actual === expected || (route.body === 'json' && actual === 'application/json; charset=utf-8'),
    415, 'unsupported_media_type', `此操作需要 ${expected}`)
  const parts = []
  let length = 0
  for await (const part of req) {
    length += part.length
    badInput(length <= size, '请求体长度超出声明')
    parts.push(part)
  }
  badInput(req.complete && length === size, '请求体与声明的长度不一致')
  const body = Buffer.concat(parts, length)
  if (route.body === 'binary') return body
  try {
    return JSON.parse(utf8.decode(body))
  } catch {
    throw new Fault(400, 'invalid_input', '请求体须为 UTF-8 JSON')
  }
}

export function sendResponse(res, method, response) {
  const { status = 200, headers, data, body } = response
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (headers) for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
  res.statusCode = status
  if (data !== undefined) {
    const bytes = Buffer.from(JSON.stringify(data))
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Content-Length', bytes.length)
    return res.end(method === 'HEAD' ? undefined : bytes)
  }
  return res.end(method === 'HEAD' ? undefined : body)
}

export function sendFailure(req, res, error, onUnexpected) {
  if (!(error instanceof Fault) && !req.aborted) onUnexpected(error)
  if (res.destroyed || res.headersSent || req.aborted) return res.destroy()
  const failure = error instanceof Fault ? error : new Fault(500, 'server_error', '服务暂时无法完成操作')
  const headers = {}
  if (failure.status === 416) headers['Content-Range'] = `bytes */${failure.details.size}`
  if (failure.status === 405) headers.Allow = failure.details.allowed.join(', ')
  if (failure.code === 'store_busy') headers['Retry-After'] = '2'
  if (!req.readableEnded) {
    res.setHeader('Connection', 'close')
    req.resume()
  }
  sendResponse(res, req.method, {
    status: failure.status,
    headers,
    data: { error: { code: failure.code, message: failure.message, details: failure.details } },
  })
}
