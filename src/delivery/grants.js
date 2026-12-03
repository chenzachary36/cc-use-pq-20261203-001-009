import { canonical, distinct, id, integer, list, object, utc } from '../contract.js'
import { badInput, conflict, found, requireThat } from '../fault.js'
import { caseRow, itemRows, revisionRow } from '../evidence/queries.js'
import { verifyManifest } from '../evidence/manifest.js'
import { iso } from '../evidence/revisions.js'
import { receiptContext } from './receipts.js'

const joins = `SELECT g.*, c.current_revision, c.generation AS current_generation
  FROM grants g JOIN cases c ON c.project = g.project AND c.case_id = g.case_id`

const grantKey = scope => [scope.project, scope.grantId]
const evidenceScope = row => ({ project: row.project, caseId: row.case_id, revision: row.revision })

function status(row, now) {
  if (row.revoked_at !== null) return 'revoked'
  if (row.generation !== row.current_generation || row.revision !== row.current_revision) return 'superseded'
  if (now < row.start_at) return 'not_started'
  if (now >= row.expires_at) return 'expired'
  return 'active'
}

function grantView(row, now, staff = false) {
  const result = {
    grantId: row.grant_id,
    caseId: row.case_id,
    revision: row.revision,
    generation: row.generation,
    status: status(row, now),
    issuedAt: iso(row.start_at),
    expiresAt: iso(row.expires_at),
  }
  if (staff) Object.assign(result, { reviewer: row.reviewer, issuer: row.issuer, revokedAt: iso(row.revoked_at) })
  return result
}

function parseIssue(input) {
  object(input, ['grantId', 'reviewer', 'revision', 'generation', 'itemIds', 'expiresAt'], '评阅授权')
  return {
    grantId: id(input.grantId, '授权编号'),
    reviewer: id(input.reviewer, '评阅人编号'),
    revision: integer(input.revision, '成果版本'),
    generation: integer(input.generation, '发布代'),
    itemIds: distinct(list(input.itemIds, '授权材料', 1, 24)
      .map(value => id(value, '材料编号')), '授权材料').sort(),
    expiresAt: utc(input.expiresAt, '授权截止时间'),
  }
}

export class Grants {
  constructor(store, audit, directory, limits) {
    this.store = store
    this.audit = audit
    this.directory = directory
    this.limits = limits
  }

  #get(scope) {
    return this.store.get(`${joins} WHERE g.project = ? AND g.grant_id = ?`, ...grantKey(scope))
  }

  #itemIds(scope) {
    return this.store.all(
      'SELECT item_id FROM grant_items WHERE project = ? AND grant_id = ? ORDER BY item_id', ...grantKey(scope))
      .map(row => row.item_id)
  }

  issue(actor, now, scope, input) {
    const spec = parseIssue(input)
    const target = { project: scope.project, grantId: spec.grantId }
    return this.store.write(() => {
      const existing = this.#get(target)
      if (existing) {
        conflict(existing.case_id === scope.caseId && existing.revision === spec.revision &&
          existing.generation === spec.generation && existing.reviewer === spec.reviewer &&
          existing.issuer === actor.id && existing.expires_at === spec.expiresAt &&
          canonical(this.#itemIds(target)) === canonical(spec.itemIds),
        'grant_conflict', '该授权编号已关联不同请求')
        return { ...grantView(existing, now, true), itemIds: spec.itemIds, created: false }
      }
      this.directory.requireReviewer(spec.reviewer, scope.project)
      badInput(spec.expiresAt > now && spec.expiresAt - now <= this.limits.grantHours * 3_600_000,
        '授权截止时间须晚于当前时间且处于最长授权期限以内')
      const head = caseRow(this.store, scope)
      conflict(head.current_revision === spec.revision && head.generation === spec.generation,
        'release_changed', '只能为当前已发布版本签发授权')
      const version = { ...scope, revision: spec.revision }
      const items = verifyManifest(revisionRow(this.store, version), itemRows(this.store, version))
      const allowed = new Set(items.filter(item => item.visibility === 'panel').map(item => item.id))
      badInput(spec.itemIds.every(itemId => allowed.has(itemId)), '授权只能包含当前版本的对外评阅材料')
      this.store.run(`INSERT INTO grants(project, grant_id, case_id, revision, generation, reviewer,
        issuer, start_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, scope.project, spec.grantId,
      scope.caseId, spec.revision, spec.generation, spec.reviewer, actor.id, now, spec.expiresAt)
      for (const itemId of spec.itemIds) {
        this.store.run('INSERT INTO grant_items(project, grant_id, item_id) VALUES (?, ?, ?)',
          scope.project, spec.grantId, itemId)
      }
      this.audit.record(scope.project, actor, now, 'grant_issued', spec.grantId, {
        caseId: scope.caseId, revision: spec.revision, generation: spec.generation, reviewer: spec.reviewer,
        itemIds: spec.itemIds, expiresAt: iso(spec.expiresAt),
      })
      return { ...grantView(this.#get(target), now, true), itemIds: spec.itemIds, created: true }
    })
  }

  revoke(actor, now, scope, reason) {
    return this.store.write(() => {
      const row = found(this.#get(scope), '未找到授权')
      if (row.revoked_at === null) {
        this.store.run('UPDATE grants SET revoked_at = ? WHERE project = ? AND grant_id = ?', now, ...grantKey(scope))
        this.audit.record(scope.project, actor, now, 'grant_revoked', scope.grantId, { reason })
      } else {
        const prior = this.store.get("SELECT details FROM audit WHERE project = ? AND event = 'grant_revoked' AND subject = ?",
          ...grantKey(scope))
        conflict(prior && JSON.parse(prior.details).reason === reason, 'revocation_conflict', '已记录不同的吊销原因')
      }
      return grantView(this.#get(scope), now, true)
    })
  }

  staffDetail(now, scope) {
    return this.store.read(() => {
      const row = found(this.#get(scope), '未找到授权')
      const receipts = this.store.all(`SELECT item_id, content_digest, received_at FROM receipts
        WHERE project = ? AND grant_id = ? ORDER BY item_id`, ...grantKey(scope))
      return {
        ...grantView(row, now, true),
        itemIds: this.#itemIds(scope),
        receipts: receipts.map(receipt => ({
          itemId: receipt.item_id,
          sha256: receipt.content_digest,
          receivedAt: iso(receipt.received_at),
        })),
      }
    })
  }

  list(actor, now, scope, after, limit) {
    const staff = actor.roleIn(scope.project) === 'registrar'
    const rows = staff
      ? this.store.all(`${joins} WHERE g.project = ? AND g.case_id = ? AND g.grant_id > ?
          ORDER BY g.grant_id LIMIT ?`, scope.project, scope.caseId, after, limit + 1)
      : this.store.all(`${joins} WHERE g.project = ? AND g.reviewer = ? AND g.grant_id > ?
          ORDER BY g.grant_id LIMIT ?`, scope.project, actor.id, after, limit + 1)
    const grants = rows.slice(0, limit).map(row => grantView(row, now, staff))
    return { grants, next: rows.length > limit ? grants.at(-1).grantId : null }
  }

  assigned(actor, scope) {
    const row = this.#get(scope)
    return found(row?.reviewer === actor.id && row, '未找到授权')
  }

  active(row, now) {
    const disposition = status(row, now)
    requireThat(disposition === 'active', 410, 'grant_inactive', '该授权已不能读取材料', { status: disposition })
  }

  authorizedItem(row, scope) {
    found(this.store.get('SELECT 1 FROM grant_items WHERE project = ? AND grant_id = ? AND item_id = ?',
      ...grantKey(scope), scope.itemId), '未找到授权材料')
    const versionScope = evidenceScope(row)
    const revision = revisionRow(this.store, versionScope)
    const rows = itemRows(this.store, versionScope)
    const items = verifyManifest(revision, rows)
    const item = found(items.find(entry => entry.id === scope.itemId && entry.visibility === 'panel'),
      '未找到授权材料')
    return { item, revision, versionScope }
  }

  reviewerManifest(actor, now, scope) {
    return this.store.read(() => {
      const row = this.assigned(actor, scope)
      this.active(row, now)
      const version = evidenceScope(row)
      const revision = revisionRow(this.store, version)
      const items = verifyManifest(revision, itemRows(this.store, version))
      const ids = new Set(this.#itemIds(scope))
      const allowed = items.filter(item => ids.has(item.id) && item.visibility === 'panel')
      requireThat(allowed.length === ids.size && ids.size > 0, 503, 'integrity_failure', '授权范围已损坏')
      return {
        ...grantView(row, now),
        title: revision.title,
        items: allowed.map(item => ({ ...item, receiptContext: receiptContext(row, item) })),
      }
    })
  }
}
