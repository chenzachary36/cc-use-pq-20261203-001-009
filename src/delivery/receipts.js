import { canonical, digest, object, sha256 } from '../contract.js'
import { conflict } from '../fault.js'
import { iso } from '../evidence/revisions.js'

export function receiptInput(input) {
  object(input, ['sha256', 'receiptContext'], '接收声明')
  return { sha256: digest(input.sha256), receiptContext: digest(input.receiptContext, '接收上下文摘要') }
}

export function receiptContext(row, item) {
  return sha256(canonical([row.project, row.grant_id, row.case_id, row.revision,
    row.generation, row.reviewer, item.id, item.sha256]))
}

export class Receipts {
  constructor(store, grants, audit) {
    this.store = store
    this.grants = grants
    this.audit = audit
  }

  acknowledge(actor, now, scope, input) {
    const request = receiptInput(input)
    return this.store.write(() => {
      const row = this.grants.assigned(actor, scope)
      const prior = this.store.get(`SELECT content_digest, received_at FROM receipts
        WHERE project = ? AND grant_id = ? AND item_id = ?`, scope.project, scope.grantId, scope.itemId)
      if (!prior) this.grants.active(row, now)
      const { item } = this.grants.authorizedItem(row, scope)
      conflict(request.sha256 === item.sha256 && request.receiptContext === receiptContext(row, item),
        'receipt_conflict', '接收声明未对应本授权的材料内容')
      if (prior) {
        conflict(prior.content_digest === request.sha256, 'receipt_conflict', '已记录不同的接收声明')
        return { created: false, itemId: item.id, sha256: item.sha256, receivedAt: iso(prior.received_at) }
      }
      this.store.run(`INSERT INTO receipts(project, grant_id, item_id, content_digest, received_at)
        VALUES (?, ?, ?, ?, ?)`, scope.project, scope.grantId, scope.itemId, item.sha256, now)
      this.audit.record(scope.project, actor, now, 'item_acknowledged', scope.grantId, {
        caseId: row.case_id, revision: row.revision, generation: row.generation,
        itemId: item.id, sha256: item.sha256,
      })
      return { created: true, itemId: item.id, sha256: item.sha256, receivedAt: iso(now) }
    })
  }
}
