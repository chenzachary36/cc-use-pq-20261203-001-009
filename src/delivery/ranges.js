import { Fault, requireThat } from '../fault.js'

function unsatisfiable(size, limit) {
  return new Fault(416, 'range_unavailable', '请求范围不可用，请按限额分段读取材料', { size, maxRangeBytes: limit })
}

export function parseRange(header, size, limit) {
  if (header === undefined) {
    if (size > limit) throw unsatisfiable(size, limit)
    return { start: 0, end: size, partial: false }
  }
  const match = /^bytes=([0-9]{0,12})-([0-9]{0,12})$/.exec(header)
  if (!match || (!match[1] && !match[2])) throw unsatisfiable(size, limit)
  let start
  let end
  if (!match[1]) {
    const suffix = Number(match[2])
    start = Math.max(0, size - suffix)
    end = size
  } else {
    start = Number(match[1])
    end = match[2] ? Math.min(size, Number(match[2]) + 1) : size
  }
  if (start >= end || end - start > limit) throw unsatisfiable(size, limit)
  return { start, end, partial: true }
}

export function assertMatch(header, etag) {
  if (header === undefined) return
  requireThat(header === etag || header === '*', 412, 'representation_changed', '材料实体标记不匹配')
}

export function digestHeader(hex) {
  return `sha-256=:${Buffer.from(hex, 'hex').toString('base64')}:`
}
