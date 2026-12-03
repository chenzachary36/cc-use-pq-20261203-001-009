import { createHash } from 'node:crypto'
import { sha256 } from '../contract.js'
import { badInput, conflict, found, integrity } from '../fault.js'
import { itemKey, itemRow, itemSubject, revisionKey, revisionRow } from './queries.js'

const allChunks = `SELECT byte_offset, end_offset, payload, content_digest FROM chunks
  WHERE project = ? AND case_id = ? AND revision = ? AND item_id = ?`

function checkStored(chunk, offset) {
  const data = Buffer.from(chunk.payload)
  integrity(chunk.byte_offset === offset && chunk.end_offset === offset + data.length &&
    sha256(data) === chunk.content_digest, '存储分片不连续或摘要不符')
  return data
}

export class Chunks {
  constructor(store, audit) {
    this.store = store
    this.audit = audit
  }

  put(actor, now, scope, offset, declaredDigest, body) {
    const actualDigest = sha256(body)
    badInput(actualDigest === declaredDigest, '分片内容与声明的摘要不一致')
    return this.store.write(() => {
      const version = revisionRow(this.store, scope)
      found(version.author === actor.id, '未找到成果版本')
      conflict(version.state === 'draft', 'immutable_revision', '该版本已结束草稿阶段')
      const row = itemRow(this.store, scope)
      const expectedLength = Math.min(version.chunk_bytes, row.total_bytes - offset)
      badInput(offset < row.total_bytes && offset % version.chunk_bytes === 0 && body.length === expectedLength,
        '分片必须按指定大小对齐，末片长度以清单为准')
      const key = itemKey(scope)
      const cursor = row.received_bytes
      if (offset < cursor) {
        const existing = this.store.get(`${allChunks} AND byte_offset = ?`, ...key, offset)
        integrity(existing, '已登记的上传位置缺少分片')
        const data = checkStored(existing, offset)
        conflict(data.equals(body), 'chunk_conflict', '该位置已收到内容不同的分片', { nextOffset: cursor })
        return this.#progress(row, false)
      }
      conflict(offset === cursor, 'upload_gap', '提交位置超出已接收进度', { nextOffset: cursor })
      const end = offset + body.length
      this.store.run(`INSERT INTO chunks(project, case_id, revision, item_id, byte_offset, end_offset, payload,
        content_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ...key, offset, end, body, actualDigest)
      this.store.run(`UPDATE items SET received_bytes = ? WHERE project = ? AND case_id = ?
        AND revision = ? AND item_id = ?`, end, ...key)
      if (end === row.total_bytes) {
        this.verifyComplete(scope, { ...row, received_bytes: end })
        this.audit.record(scope.project, actor, now, 'item_completed', itemSubject(scope), {
          bytes: end, sha256: row.content_digest,
        })
      }
      return this.#progress({ ...row, received_bytes: end }, true)
    })
  }

  #progress(row, stored) {
    return {
      stored,
      nextOffset: row.received_bytes,
      complete: row.received_bytes === row.total_bytes,
    }
  }

  verifyComplete(scope, row) {
    conflict(row.received_bytes === row.total_bytes, 'item_incomplete', '材料尚未传输完整',
      { itemId: scope.itemId, nextOffset: row.received_bytes })
    const actual = this.verifyStoredPrefix(scope, row)
    conflict(actual.sha256 === row.content_digest, 'item_digest_mismatch',
      '完整材料摘要与清单不符，请核对原文件后重传', { itemId: scope.itemId })
  }

  verifyStoredPrefix(scope, row) {
    const hash = createHash('sha256')
    let offset = 0
    for (const chunk of this.store.iterate(`${allChunks} ORDER BY byte_offset`, ...itemKey(scope))) {
      const data = checkStored(chunk, offset)
      hash.update(data)
      offset = chunk.end_offset
    }
    integrity(offset === row.received_bytes, '存储材料大小与上传进度不符')
    return { bytes: offset, sha256: hash.digest('hex') }
  }

  reset(actor, now, scope) {
    return this.store.write(() => {
      const revision = revisionRow(this.store, scope)
      found(revision.author === actor.id, '未找到成果版本')
      conflict(revision.state === 'draft', 'immutable_revision', '该版本已结束草稿阶段')
      const row = itemRow(this.store, scope)
      if (row.received_bytes) {
        this.#discardItems(` AND item_id = ?`, itemKey(scope))
        this.audit.record(scope.project, actor, now, 'item_reset', itemSubject(scope), {
          previousBytes: row.received_bytes,
        })
      }
      return { nextOffset: 0, complete: false }
    })
  }

  discardRevision(scope) {
    this.#discardItems('', revisionKey(scope))
  }

  #discardItems(filter, params) {
    const location = 'WHERE project = ? AND case_id = ? AND revision = ?' + filter
    this.store.run(`DELETE FROM chunks ${location}`, ...params)
    this.store.run(`UPDATE items SET received_bytes = 0 ${location}`, ...params)
  }

  readRange(scope, first, end, chunkBytes) {
    const floor = first - first % chunkBytes
    const data = Buffer.alloc(end - first)
    let offset = floor
    let written = 0
    for (const chunk of this.store.iterate(`${allChunks} AND byte_offset >= ? AND byte_offset < ?
        ORDER BY byte_offset`, ...itemKey(scope), floor, end)) {
      const part = checkStored(chunk, offset)
      const startInChunk = Math.max(0, first - chunk.byte_offset)
      const endInChunk = Math.min(part.length, end - chunk.byte_offset)
      written += part.copy(data, written, startInChunk, endInChunk)
      offset = chunk.end_offset
    }
    integrity(written === data.length && offset >= end, '所请求的范围缺少有效分片')
    return data
  }
}
