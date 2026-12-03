import { parseManifest, verifyManifest } from './manifest.js'
import { caseKey, caseRow, itemRows, revisionKey, revisionRow, revisionSubject } from './queries.js'
import { badInput, conflict, found, requireThat } from '../fault.js'

export function ownDraft(actor, row) {
  found(row.author === actor.id, '未找到成果版本')
  conflict(row.state === 'draft', 'immutable_revision', '该版本已结束草稿阶段')
}

export const iso = time => time === null ? null : new Date(time).toISOString()

function versionView(scope, row, items, { current_revision: head, generation }) {
  return {
    caseId: scope.caseId,
    revision: scope.revision,
    state: row.state,
    active: head === scope.revision,
    generation,
    author: row.author,
    title: row.title,
    manifestDigest: row.manifest_digest,
    createdAt: iso(row.created_at),
    sealedAt: iso(row.sealed_at),
    withdrawnAt: iso(row.withdrawn_at),
    chunkBytes: row.chunk_bytes,
    items,
  }
}

export class Revisions {
  constructor(store, audit, chunks, limits) {
    this.store = store
    this.audit = audit
    this.chunks = chunks
    this.limits = limits
  }

  create(actor, now, scope, input) {
    const spec = parseManifest(input, { caseBytes: 256 * 1024 * 1024 })
    return this.store.write(() => {
      const key = caseKey(scope)
      const existing = this.store.get(
        'SELECT * FROM revisions WHERE project = ? AND case_id = ? AND author = ? AND request_id = ?',
        ...key, actor.id, spec.requestId)
      if (existing) {
        conflict(existing.manifest_digest === spec.manifestDigest, 'request_conflict', '该提交编号已关联不同清单')
        return this.#created(existing, false)
      }
      badInput(spec.items.reduce((sum, item) => sum + item.bytes, 0) <= this.limits.caseBytes,
        '清单大小超过单版本上限')
      const { count } = this.store.get(
        "SELECT count(*) AS count FROM revisions WHERE project = ? AND state = 'draft'", scope.project)
      requireThat(count < this.limits.openDrafts, 409, 'draft_capacity', '开放草稿数已达到项目上限')
      this.store.run('INSERT INTO cases(project, case_id) VALUES (?, ?) ON CONFLICT DO NOTHING', ...key)
      const head = caseRow(this.store, scope)
      const revision = head.next_revision
      const version = { ...scope, revision }
      this.store.run(`INSERT INTO revisions(project, case_id, revision, request_id, author, title,
        manifest_digest, state, created_at, chunk_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      ...revisionKey(version), spec.requestId, actor.id, spec.title, spec.manifestDigest, now, this.limits.chunkBytes)
      for (const item of spec.items) {
        this.store.run(`INSERT INTO items(project, case_id, revision, item_id, kind, label, visibility,
          media_type, total_bytes, content_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ...revisionKey(version), item.id, item.kind, item.label, item.visibility, item.mediaType, item.bytes, item.sha256)
      }
      this.store.run('UPDATE cases SET next_revision = next_revision + 1 WHERE project = ? AND case_id = ?', ...key)
      this.audit.record(scope.project, actor, now, 'revision_created', revisionSubject(version), {
        manifestDigest: spec.manifestDigest, items: spec.items.length,
      })
      return this.#created(revisionRow(this.store, version), true)
    })
  }

  #created(row, created) {
    return {
      created,
      revision: row.revision,
      state: row.state,
      manifestDigest: row.manifest_digest,
      chunkBytes: row.chunk_bytes,
    }
  }

  #view(scope, row, head) {
    const rows = itemRows(this.store, scope)
    const items = verifyManifest(row, rows)
    for (const [index, item] of items.entries()) {
      item.receivedBytes = rows[index].received_bytes
    }
    return versionView(scope, row, items, head)
  }

  detail(actor, scope) {
    return this.store.read(() => {
      const row = revisionRow(this.store, scope)
      if (actor.roleIn(scope.project) === 'submitter') found(row.author === actor.id, '未找到成果版本')
      return this.#view(scope, row, caseRow(this.store, scope))
    })
  }

  list(actor, scope, after, limit) {
    return this.store.read(() => {
      const isRegistrar = actor.roleIn(scope.project) === 'registrar'
      const key = caseKey(scope)
      const rows = isRegistrar
        ? this.store.all(`SELECT * FROM revisions WHERE project = ? AND case_id = ? AND revision > ?
            ORDER BY revision LIMIT ?`, ...key, after, limit + 1)
        : this.store.all(`SELECT * FROM revisions WHERE project = ? AND case_id = ? AND revision > ? AND author = ?
            ORDER BY revision LIMIT ?`, ...key, after, actor.id, limit + 1)
      const head = caseRow(this.store, scope)
      if (!isRegistrar && !rows.length) {
        found(this.store.get(`SELECT 1 FROM revisions WHERE project = ? AND case_id = ? AND author = ? LIMIT 1`,
          ...key, actor.id), '未找到成果档案')
      }
      const revisions = rows.slice(0, limit).map(row =>
        versionView({ ...scope, revision: row.revision }, row, undefined, head))
      return { revisions, next: rows.length > limit ? revisions.at(-1).revision : null }
    })
  }

  seal(actor, now, scope) {
    return this.store.write(() => {
      const row = revisionRow(this.store, scope)
      found(row.author === actor.id, '未找到成果版本')
      if (row.state !== 'sealed') {
        ownDraft(actor, row)
        const items = itemRows(this.store, scope)
        verifyManifest(row, items)
        for (const item of items) this.chunks.verifyComplete({ ...scope, itemId: item.item_id }, item)
        this.store.run(`UPDATE revisions SET state = 'sealed', sealed_at = ?
          WHERE project = ? AND case_id = ? AND revision = ?`, now, ...revisionKey(scope))
        this.audit.record(scope.project, actor, now, 'revision_sealed', revisionSubject(scope), {
          manifestDigest: row.manifest_digest,
        })
      }
      return this.#view(scope, revisionRow(this.store, scope), caseRow(this.store, scope))
    })
  }

  abandon(actor, now, scope) {
    return this.store.write(() => {
      const row = revisionRow(this.store, scope)
      found(row.author === actor.id, '未找到成果版本')
      if (row.state !== 'abandoned') {
        ownDraft(actor, row)
        this.chunks.discardRevision(scope)
        this.store.run(`UPDATE revisions SET state = 'abandoned'
          WHERE project = ? AND case_id = ? AND revision = ?`, ...revisionKey(scope))
        this.audit.record(scope.project, actor, now, 'revision_abandoned', revisionSubject(scope), {
          manifestDigest: row.manifest_digest,
        })
      }
      return this.#view(scope, revisionRow(this.store, scope), caseRow(this.store, scope))
    })
  }
}
