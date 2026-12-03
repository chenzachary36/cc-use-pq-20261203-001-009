import { canonical, digest, id, integer, sha256 } from '../contract.js'
import { parseManifest } from '../evidence/manifest.js'

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function parseCreated(status, data, spec) {
  const revision = integer(data.revision, '成果版本')
  const chunkBytes = integer(data.chunkBytes, '分片上限', 1024, 1024 * 1024)
  const manifestDigest = digest(data.manifestDigest, '清单摘要')
  check(manifestDigest === spec.manifestDigest && data.created === (status === 201) &&
    ['draft', 'sealed', 'withdrawn', 'abandoned'].includes(data.state), '服务返回的成果版本与请求不一致')
  return { revision, chunkBytes, manifestDigest }
}

function validateDetail(detail, created, items) {
  check(detail.revision === created.revision && detail.manifestDigest === created.manifestDigest &&
    detail.chunkBytes === created.chunkBytes && Array.isArray(detail.items), '当前成果版本已不对应本地清单')
  const cursor = new Map()
  for (const item of detail.items) {
    const { receivedBytes, ...declaration } = item
    const offset = integer(receivedBytes, '已接收位置', 0, declaration.bytes)
    check(offset === declaration.bytes || offset % created.chunkBytes === 0, '服务记录的分片位置超出协议边界')
    check(!cursor.has(item.id), '服务返回重复的材料记录')
    cursor.set(item.id, { offset, declaration })
  }
  check(cursor.size === items.length && items.every(item =>
    cursor.has(item.id) && canonical(cursor.get(item.id).declaration) === canonical(item)),
  '服务记录的材料与本地清单不一致')
  return cursor
}

async function uploadItem(channel, path, item, source, offset, chunkBytes, onProgress) {
  let cursor = offset
  while (cursor < item.bytes) {
    const end = Math.min(cursor + chunkBytes, item.bytes)
    const bytes = await source.readChunk(cursor, end)
    const result = await channel.json('PUT', `${path}/items/${item.id}/chunks/${cursor}`, bytes, {
      'X-Chunk-SHA256': sha256(bytes),
    })
    const progress = result.data
    const next = integer(progress.nextOffset, '服务进度', end, item.bytes)
    check(next === item.bytes || next % chunkBytes === 0, '服务记录的分片位置与材料声明不符')
    check(progress.complete === (next === item.bytes) && typeof progress.stored === 'boolean',
      '服务记录的完成状态与已接收位置不符')
    cursor = next
    await onProgress({ itemId: item.id, nextOffset: cursor, total: item.bytes })
  }
}

export async function submit(channel, { project, caseId, manifest, sources, onProgress = () => {} }) {
  const prefix = `/v1/projects/${id(project, '项目编号')}/cases/${id(caseId, '档案编号')}/revisions`
  const normalized = parseManifest(manifest, { caseBytes: 256 * 1024 * 1024 })
  check(normalized.items.every(item => typeof sources.get(item.id)?.readChunk === 'function'),
    '本地清单存在没有内容来源的材料')
  const opening = await channel.json('POST', prefix, manifest)
  const created = parseCreated(opening.status, opening.data, normalized)
  const path = prefix + '/' + created.revision
  const { data: current } = await channel.json('GET', path)
  const cursor = validateDetail(current, created, normalized.items)
  if (current.state === 'sealed') return current
  check(current.state === 'draft', '该版本已撤回或放弃，请使用新的提交编号')
  for (const item of normalized.items) {
    await uploadItem(channel, path, item, sources.get(item.id), cursor.get(item.id).offset,
      created.chunkBytes, onProgress)
  }
  const { data: sealed } = await channel.json('POST', path + '/seal')
  const final = validateDetail(sealed, created, normalized.items)
  check(sealed.state === 'sealed' && [...final.values()].every(({ offset, declaration }) => offset === declaration.bytes),
    '成果版本未达到完整封存状态')
  return sealed
}
