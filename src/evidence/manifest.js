import { byId, canonical, digest, distinct, id, integer, list, object, oneOf, sha256, text } from '../contract.js'
import { badInput, integrity } from '../fault.js'

const kinds = ['work', 'report', 'contribution']
const media = ['application/octet-stream', 'application/pdf', 'video/mp4', 'image/jpeg', 'image/png', 'text/plain']

export function parseManifest(input, { caseBytes }) {
  object(input, ['requestId', 'title', 'items'], '成果清单')
  const requestId = id(input.requestId, '提交请求编号')
  const title = text(input.title, '成果名称')
  const items = list(input.items, '材料清单', 3, 24).map(parseItem)
  distinct(items.map(item => item.id), '材料编号')
  for (const kind of kinds) {
    badInput(items.some(item => item.kind === kind && item.visibility === 'panel'),
      `材料清单缺少可提供给评阅组的 ${kind} 材料`)
  }
  badInput(items.reduce((total, item) => total + item.bytes, 0) <= caseBytes, '清单大小超过单版本上限')
  items.sort(byId)
  return { requestId, title, items, manifestDigest: manifestHash(title, items) }
}

function parseItem(input) {
  object(input, ['id', 'kind', 'label', 'visibility', 'mediaType', 'bytes', 'sha256'], '材料')
  return {
    id: id(input.id, '材料编号'),
    kind: oneOf(input.kind, kinds, '材料类型'),
    label: text(input.label, '材料名称'),
    visibility: oneOf(input.visibility, ['panel', 'internal'], '可见范围'),
    mediaType: oneOf(input.mediaType, media, '媒体类型'),
    bytes: integer(input.bytes, '材料大小', 1, 256 * 1024 * 1024),
    sha256: digest(input.sha256),
  }
}

export function itemRecord(row) {
  return {
    id: row.item_id,
    kind: row.kind,
    label: row.label,
    visibility: row.visibility,
    mediaType: row.media_type,
    bytes: row.total_bytes,
    sha256: row.content_digest,
  }
}

export function manifestHash(title, items) {
  return sha256(canonical({ title, items }))
}

export function verifyManifest(revision, rows) {
  const items = rows.map(itemRecord)
  integrity(items.length >= 3 && manifestHash(revision.title, items) === revision.manifest_digest,
    '存储的材料清单与已登记的摘要不一致')
  return items
}
