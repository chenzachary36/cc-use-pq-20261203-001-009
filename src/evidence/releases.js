import { conflict } from '../fault.js'
import { verifyManifest } from './manifest.js'
import { caseKey, caseRow, itemRows, revisionKey, revisionRow, revisionSubject } from './queries.js'

function releaseView(head) {
  return { currentRevision: head.current_revision, generation: head.generation }
}

function checkGeneration(head, expected) {
  conflict(head.generation === expected, 'release_changed', '成果发布状态已变化', releaseView(head))
}

export class Releases {
  constructor(store, audit) {
    this.store = store
    this.audit = audit
  }

  current(scope) {
    return this.store.read(() => releaseView(caseRow(this.store, scope)))
  }

  publish(actor, now, scope, expectedGeneration) {
    return this.store.write(() => {
      const row = revisionRow(this.store, scope)
      const head = caseRow(this.store, scope)
      if (head.current_revision === scope.revision && head.generation === expectedGeneration + 1) {
        return releaseView(head)
      }
      checkGeneration(head, expectedGeneration)
      conflict(row.state === 'sealed' && scope.revision > head.highest_published,
        'release_unavailable', '只允许发布已封存且晚于上次发布的版本')
      const items = itemRows(this.store, scope)
      verifyManifest(row, items)
      conflict(items.every(item => item.received_bytes === item.total_bytes),
        'release_incomplete', '成果版本包含传输未完成的材料')
      const generation = head.generation + 1
      this.store.run(`UPDATE cases SET current_revision = ?, highest_published = ?, generation = ?
        WHERE project = ? AND case_id = ?`, scope.revision, scope.revision, generation, ...caseKey(scope))
      this.audit.record(scope.project, actor, now, 'revision_published', revisionSubject(scope), {
        generation, previous: head.current_revision, manifestDigest: row.manifest_digest,
      })
      return { currentRevision: scope.revision, generation }
    })
  }

  withdraw(actor, now, scope, expectedGeneration, reason) {
    return this.store.write(() => {
      const row = revisionRow(this.store, scope)
      const head = caseRow(this.store, scope)
      if (row.state === 'withdrawn' && head.highest_published === scope.revision &&
          head.current_revision === null && head.generation === expectedGeneration + 1) {
        const prior = this.store.get(`SELECT details FROM audit WHERE project = ? AND event = 'revision_withdrawn'
          AND subject = ? ORDER BY seq DESC LIMIT 1`, scope.project, revisionSubject(scope))
        conflict(prior && JSON.parse(prior.details).reason === reason,
          'withdrawal_conflict', '已记录不同的撤回原因')
        return releaseView(head)
      }
      checkGeneration(head, expectedGeneration)
      conflict(head.current_revision === scope.revision, 'release_unavailable', '只能撤回当前已发布版本')
      const generation = head.generation + 1
      this.store.run('UPDATE cases SET current_revision = NULL, generation = ? WHERE project = ? AND case_id = ?',
        generation, ...caseKey(scope))
      this.store.run(`UPDATE revisions SET state = 'withdrawn', withdrawn_at = ?
        WHERE project = ? AND case_id = ? AND revision = ?`, now, ...revisionKey(scope))
      this.audit.record(scope.project, actor, now, 'revision_withdrawn', revisionSubject(scope), { generation, reason })
      return { currentRevision: null, generation }
    })
  }
}
