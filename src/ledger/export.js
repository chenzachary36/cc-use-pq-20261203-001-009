import { createPublicKey, sign, verify } from 'node:crypto'
import { canonical, digest, id, integer, object, oneOf, sha256, utc } from '../contract.js'
import { badInput, conflict } from '../fault.js'
import { auditEventHash, genesis } from './audit.js'

const signatureScheme = 'Ed25519'
const events = [
  'revision_created', 'item_completed', 'item_reset', 'revision_sealed', 'revision_abandoned',
  'revision_published', 'revision_withdrawn', 'grant_issued', 'grant_revoked', 'item_acknowledged',
]

function parseAnchor(value) {
  object(value, ['seq', 'hash'], '审计核对点')
  return { seq: integer(value.seq, '审计序号', 0), hash: digest(value.hash) }
}

function publicKeyId(key) {
  return sha256(key.export({ format: 'der', type: 'spki' }))
}

function signatureBytes(value) {
  badInput(typeof value === 'string' && /^[A-Za-z0-9_-]{86}$/.test(value), '审计签名编码无效')
  const bytes = Buffer.from(value, 'base64url')
  badInput(bytes.length === 64 && bytes.toString('base64url') === value, '审计签名编码无效')
  return bytes
}

export function exportPage(store, audit, project, requested, limit, key) {
  return store.read(() => {
    const start = requested ?? { seq: 0, hash: genesis }
    const prior = start.seq === 0 ? { hash: genesis } :
      store.get('SELECT hash FROM audit WHERE project = ? AND seq = ?', project, start.seq)
    conflict(prior?.hash === start.hash, 'checkpoint_conflict', '起点与当前审计链不一致')
    const { events: page, next } = audit.page(project, start.seq, limit)
    for (let index = 0; index < page.length; index++) {
      const event = page[index]
      const last = index === 0 ? start.hash : page[index - 1].hash
      conflict(event.seq === start.seq + index + 1 && event.previous === last &&
        auditEventHash(project, event) === event.hash, 'audit_page_invalid', '审计页存在不连续或无效记录')
    }
    const end = page.at(-1)
    const payload = {
      schema: 1,
      project,
      from: start,
      through: end ? { seq: end.seq, hash: end.hash } : start,
      hasMore: next !== null,
      events: page,
    }
    return {
      ...payload,
      scheme: signatureScheme,
      keyId: publicKeyId(createPublicKey(key)),
      signature: sign(null, Buffer.from(canonical(payload)), key).toString('base64url'),
    }
  })
}

function parseEvent(project, input) {
  object(input, ['seq', 'at', 'actor', 'event', 'subject', 'details', 'previous', 'hash'], '审计记录')
  integer(input.seq, '审计序号')
  utc(input.at, '审计时间')
  id(input.actor, '操作者编号')
  oneOf(input.event, events, '审计操作')
  badInput(typeof input.subject === 'string' && /^[a-z0-9_\/-]{1,118}$/.test(input.subject), '审计对象格式无效')
  badInput(input.details && !Array.isArray(input.details) && typeof input.details === 'object', '审计记录详情无效')
  digest(input.previous)
  digest(input.hash)
  conflict(auditEventHash(project, input) === input.hash, 'audit_record_invalid', '审计记录的摘要无法核对')
  return input
}

export function verifyExport(project, input, key, previous) {
  const expectedProject = id(project, '项目编号')
  object(input, ['schema', 'project', 'from', 'through', 'hasMore', 'events', 'scheme', 'keyId', 'signature'], '审计页')
  const { scheme, signature, keyId, ...payload } = input
  badInput(input.schema === 1 && scheme === signatureScheme && key.asymmetricKeyType === 'ed25519',
    '审计协议或签名公钥类型不受支持')
  badInput(input.project === expectedProject && keyId === publicKeyId(key), '审计页不属于所指定的项目或公钥')
  badInput(typeof input.hasMore === 'boolean' && Array.isArray(input.events) && input.events.length <= 100,
    '审计分页格式无效')
  const from = parseAnchor(input.from)
  const through = parseAnchor(input.through)
  const expected = previous === undefined ? { seq: 0, hash: genesis } : parseAnchor(previous)
  conflict(expected.seq === from.seq && expected.hash === from.hash, 'checkpoint_conflict', '审计页与上次核对点不相邻')
  conflict(verify(null, Buffer.from(canonical(payload)), key, signatureBytes(signature)),
    'audit_signature_invalid', '审计页签名无法通过验证')
  let cursor = from
  for (const raw of input.events) {
    const event = parseEvent(project, raw)
    conflict(event.seq === cursor.seq + 1 && event.previous === cursor.hash,
      'audit_page_invalid', '审计页存在不连续的记录')
    cursor = { seq: event.seq, hash: event.hash }
  }
  conflict(through.seq === cursor.seq && through.hash === cursor.hash && (!input.hasMore || input.events.length > 0),
    'audit_page_invalid', '审计页末尾与所声明的核对点不一致')
  return { project, through, records: input.events.length, hasMore: input.hasMore, keyId }
}
