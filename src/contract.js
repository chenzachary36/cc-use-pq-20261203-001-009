import { createHash } from 'node:crypto'
import { badInput } from './fault.js'

const identifier = /^[a-z0-9][a-z0-9_-]{0,47}$/
const hexadecimal = /^[0-9a-f]{64}$/
const control = /[\u0000-\u001f\u007f]/u

export function object(value, names, label) {
  badInput(value !== null && typeof value === 'object' && !Array.isArray(value), `${label}应为对象`)
  for (const key of Object.keys(value)) {
    badInput(names.includes(key), `${label}包含不支持的字段 ${key}`)
  }
  return value
}

export function id(value, label) {
  badInput(typeof value === 'string' && identifier.test(value), `${label}格式无效`)
  return value
}

export function text(value, label, maximum = 160) {
  badInput(typeof value === 'string' && value.length > 0 && value.length <= maximum &&
    value.trim() === value && !control.test(value), `${label}应为去除首尾空白的非空文本`)
  return value
}

export function digest(value, label = 'SHA-256') {
  badInput(typeof value === 'string' && hexadecimal.test(value), `${label}应为小写 SHA-256`)
  return value
}

export function integer(value, label, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  badInput(Number.isSafeInteger(value) && value >= minimum && value <= maximum,
    `${label}须是 ${minimum} 至 ${maximum} 内的整数`)
  return value
}

export function decimal(value, label, minimum = 1, maximum) {
  badInput(typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value), `${label}格式无效`)
  return integer(Number(value), label, minimum, maximum)
}

export function list(value, label, min, max) {
  badInput(Array.isArray(value) && value.length >= min && value.length <= max,
    `${label}须是含 ${min} 至 ${max} 项的数组`)
  return value
}

export function oneOf(value, choices, label) {
  badInput(choices.includes(value), `${label}取值无效`)
  return value
}

export function distinct(values, label) {
  badInput(new Set(values).size === values.length, `${label}存在重复值`)
  return values
}

export function utc(value, label) {
  badInput(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value),
    `${label}须使用带毫秒的 UTC 时间`)
  const timestamp = Date.parse(value)
  badInput(Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value, `${label}无效`)
  return timestamp
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

export const sha256 = value => createHash('sha256').update(value).digest('hex')
export const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
