import { sha256 } from '../contract.js'
import { conflict } from '../fault.js'
import { assertMatch, digestHeader, parseRange } from './ranges.js'

function describe(item, row, maximum) {
  return {
    'Content-Type': item.mediaType,
    'Content-Disposition': `attachment; filename="${item.id}"`,
    'Accept-Ranges': 'bytes',
    'ETag': `"${item.sha256}"`,
    'Repr-Digest': digestHeader(item.sha256),
    'X-Max-Range-Bytes': String(maximum),
    'X-Release-Generation': String(row.generation),
  }
}

export class Reading {
  constructor(store, grants, chunks, maximum) {
    this.store = store
    this.grants = grants
    this.chunks = chunks
    this.maximum = maximum
  }

  bytes(actor, now, scope, headers, headOnly) {
    return this.store.read(() => {
      const row = this.grants.assigned(actor, scope)
      this.grants.active(row, now)
      const { item, revision, versionScope } = this.grants.authorizedItem(row, scope)
      const output = describe(item, row, this.maximum)
      assertMatch(headers.ifMatch, output.ETag)
      if (headOnly) {
        return { status: 200, headers: { ...output, 'Content-Length': item.bytes } }
      }
      const { start, end, partial } = parseRange(headers.range, item.bytes, this.maximum)
      const body = this.chunks.readRange({ ...versionScope, itemId: scope.itemId }, start, end, revision.chunk_bytes)
      if (!partial || (start === 0 && end === item.bytes)) {
        conflict(sha256(body) === item.sha256, 'item_digest_mismatch', '材料摘要与清单不符')
      }
      if (partial) output['Content-Range'] = `bytes ${start}-${end - 1}/${item.bytes}`
      output['Content-Length'] = body.length
      output['Content-Digest'] = digestHeader(sha256(body))
      return { status: partial ? 206 : 200, headers: output, body }
    })
  }
}

