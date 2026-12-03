import { canonical } from '../contract.js'
import { found, integrity } from '../fault.js'
import { verifyManifest } from '../evidence/manifest.js'
import { caseRow, itemRows, itemSubject, revisionRow, revisionSubject } from '../evidence/queries.js'
import { iso } from '../evidence/revisions.js'

const versionEvents = [
  'revision_created', 'revision_sealed', 'revision_published', 'revision_withdrawn', 'revision_abandoned',
]
const grantEvents = ['grant_issued', 'grant_revoked', 'item_acknowledged']

function sole(events, event, required) {
  const matches = events.filter(entry => entry.event === event)
  integrity(matches.length === Number(required), `状态与历史操作 ${event} 不一致`)
  return matches[0]
}

function sameTime(event, stored) {
  integrity(event.at === iso(stored), '状态与历史时间不一致')
}

function projectEvidence(event) {
  return { seq: event.seq, hash: event.hash }
}

function auditVersion(events, row, active, head) {
  const created = sole(events, 'revision_created', true)
  const sealed = sole(events, 'revision_sealed', row.sealed_at !== null)
  const withdrawn = sole(events, 'revision_withdrawn', row.state === 'withdrawn')
  const abandoned = sole(events, 'revision_abandoned', row.state === 'abandoned')
  const published = events.find(event => event.event === 'revision_published')
  sole(events, 'revision_published', Boolean(published))
  sameTime(created, row.created_at)
  if (sealed) sameTime(sealed, row.sealed_at)
  if (withdrawn) sameTime(withdrawn, row.withdrawn_at)
  const manifestEvents = [created, sealed, published, abandoned].filter(Boolean)
  integrity(manifestEvents.every(event => event.details.manifestDigest === row.manifest_digest),
    '版本清单与历史记录中的摘要不一致')
  integrity(Boolean(sealed) === ['sealed', 'withdrawn'].includes(row.state) &&
    (sealed ?? abandoned ?? created).seq >= created.seq, '版本的封存或放弃状态与历史不一致')
  integrity(!published || (sealed && sealed.seq < published.seq &&
    Number.isSafeInteger(published.details.generation) && published.details.generation <= head.generation &&
    row.revision <= head.highest_published), '版本的发布历史与当前发布代不一致')
  integrity(!active || (row.state === 'sealed' && published?.details.generation === head.generation &&
    head.highest_published === row.revision), '当前版本缺少对应的发布记录')
  integrity(!withdrawn || (published && withdrawn.seq > published.seq &&
    withdrawn.details.generation === published.details.generation + 1), '撤回历史缺少此前的发布记录')
  return events.map(entry => ({ event: entry.event, ...projectEvidence(entry) }))
}

export class Reconciliation {
  constructor(store, audit, chunks) {
    this.store = store
    this.audit = audit
    this.chunks = chunks
  }

  revision(scope) {
    return this.store.read(() => {
      const row = revisionRow(this.store, scope)
      const head = caseRow(this.store, scope)
      const active = head.current_revision === row.revision
      const history = this.audit.subject(scope.project, revisionSubject(scope), versionEvents)
      const checkpoints = auditVersion(history, row, active, head)
      const rows = itemRows(this.store, scope)
      const items = verifyManifest(row, rows)
      integrity(history[0].details.items === items.length, '历史创建记录与材料数量不一致')
      const evidence = items.map((item, index) => this.#item(scope, row, item, rows[index]))
      return {
        caseId: scope.caseId, revision: scope.revision, state: row.state, active,
        manifestDigest: row.manifest_digest, checkpoints, items: evidence,
      }
    })
  }

  #item(scope, version, item, row) {
    const material = { ...scope, itemId: item.id }
    const stored = this.chunks.verifyStoredPrefix(material, row)
    const complete = stored.bytes === item.bytes
    integrity(!complete || stored.sha256 === item.sha256, '存储材料摘要与版本清单不一致')
    integrity(!['sealed', 'withdrawn'].includes(version.state) || complete, '封存版本含不完整材料')
    integrity(version.state !== 'abandoned' || stored.bytes === 0, '已放弃版本仍含材料分片')
    const history = this.audit.subject(scope.project, itemSubject(material), ['item_completed', 'item_reset'])
    const last = history.at(-1)
    if (version.state !== 'abandoned') {
      integrity(complete === (last?.event === 'item_completed'), '材料完成状态与接收历史不一致')
    }
    if (complete) {
      integrity(last.details.sha256 === item.sha256 && last.details.bytes === item.bytes,
        '材料接收记录与版本清单不一致')
    }
    return {
      itemId: item.id,
      state: complete ? 'verified' : stored.bytes ? 'prefix_verified' : 'empty',
      verifiedBytes: stored.bytes,
      checkpoint: last ? projectEvidence(last) : null,
    }
  }

  grant(scope) {
    return this.store.read(() => {
      const { project, grantId } = scope
      const row = found(this.store.get('SELECT * FROM grants WHERE project = ? AND grant_id = ?',
        project, grantId), '未找到授权')
      const context = { project, caseId: row.case_id, revision: row.revision }
      const version = revisionRow(this.store, context)
      const items = verifyManifest(version, itemRows(this.store, context))
      const targets = this.store.all('SELECT item_id FROM grant_items WHERE project = ? AND grant_id = ? ORDER BY item_id',
        project, grantId).map(record => record.item_id)
      const history = this.audit.subject(project, grantId, grantEvents)
      const issued = sole(history, 'grant_issued', true)
      const revoked = sole(history, 'grant_revoked', row.revoked_at !== null)
      sameTime(issued, row.start_at)
      if (revoked) sameTime(revoked, row.revoked_at)
      integrity(issued.actor === row.issuer && canonical(issued.details) === canonical({
        caseId: row.case_id, revision: row.revision, generation: row.generation, reviewer: row.reviewer,
        itemIds: targets, expiresAt: iso(row.expires_at),
      }), '授权与签发时的范围或约束不一致')
      const publishHistory = this.audit.subject(project, revisionSubject(context), ['revision_published', 'revision_withdrawn'])
      const published = sole(publishHistory, 'revision_published', true)
      const withdrawn = sole(publishHistory, 'revision_withdrawn', version.state === 'withdrawn')
      integrity(published.seq < issued.seq && published.details.generation === row.generation &&
        (withdrawn?.seq ?? Infinity) > issued.seq && (revoked?.seq ?? Infinity) > issued.seq,
      '授权签发时的发布状态与历史记录不一致')
      const known = new Map(items.filter(item => item.visibility === 'panel').map(item => [item.id, item]))
      integrity(targets.length > 0 && targets.every(itemId => known.has(itemId)), '授权范围超出封存清单')
      const lifecycle = this.store.all(`SELECT seq, subject, event FROM audit WHERE project = ? AND seq > ?
        AND event IN ('revision_published', 'revision_withdrawn') ORDER BY seq`, project, published.seq)
      const closed = lifecycle.find(event => event.subject.startsWith(row.case_id + '/'))
      const accepted = history.filter(event => event.event === 'item_acknowledged')
      const receipts = this.store.all('SELECT * FROM receipts WHERE project = ? AND grant_id = ? ORDER BY item_id',
        project, grantId)
      integrity(receipts.length === accepted.length, '接收声明与历史记录数量不一致')
      const byItem = new Map(accepted.map(event => [event.details.itemId, event]))
      integrity(byItem.size === accepted.length, '历史中含重复接收声明')
      const confirmations = receipts.map(receipt => {
        const event = byItem.get(receipt.item_id)
        integrity(event && targets.includes(receipt.item_id) &&
          known.get(receipt.item_id).sha256 === receipt.content_digest &&
          event.details.sha256 === receipt.content_digest && event.actor === row.reviewer &&
          event.details.caseId === row.case_id && event.details.revision === row.revision &&
          event.details.generation === row.generation, '接收声明与授权材料、评阅人或发布代不一致')
        sameTime(event, receipt.received_at)
        integrity(event.seq > issued.seq && event.seq < Math.min(closed?.seq ?? Infinity, revoked?.seq ?? Infinity) &&
          receipt.received_at >= row.start_at && receipt.received_at < row.expires_at,
        '接收声明超出授权有效期')
        return { itemId: receipt.item_id, checkpoint: projectEvidence(event) }
      })
      return {
        grantId, caseId: row.case_id, revision: row.revision, generation: row.generation,
        issuance: projectEvidence(issued), revocation: revoked ? projectEvidence(revoked) : null,
        confirmations,
      }
    })
  }
}
