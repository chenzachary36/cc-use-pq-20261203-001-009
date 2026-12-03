import { canonical, sha256 } from '../contract.js'
import { integrity } from '../fault.js'

export const genesis = '0'.repeat(64)

function eventHash(project, row) {
  return sha256(canonical([
    project, row.seq, row.at, row.actor, row.event, row.subject, row.details, row.previous,
  ]))
}

export function auditEventHash(project, event) {
  return eventHash(project, {
    ...event,
    at: Date.parse(event.at),
    details: canonical(event.details),
  })
}

function record(row) {
  let details
  try {
    details = JSON.parse(row.details)
  } catch {
    integrity(false, '审计记录详情已损坏')
  }
  return {
    seq: row.seq,
    at: new Date(row.at).toISOString(),
    actor: row.actor,
    event: row.event,
    subject: row.subject,
    details,
    previous: row.previous,
    hash: row.hash,
  }
}

export class AuditTrail {
  constructor(store) {
    this.store = store
  }

  record(project, actor, at, event, subject, details) {
    const last = this.store.get(
      'SELECT seq, hash FROM audit WHERE project = ? ORDER BY seq DESC LIMIT 1', project)
    const row = {
      seq: (last?.seq ?? 0) + 1,
      at,
      actor: actor.id,
      event,
      subject,
      details: canonical(details),
      previous: last?.hash ?? genesis,
    }
    const hash = eventHash(project, row)
    this.store.run(`INSERT INTO audit(project, seq, at, actor, event, subject, details, previous, hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    project, row.seq, at, row.actor, event, subject, row.details, row.previous, hash)
    return { seq: row.seq, hash }
  }

  page(project, after, limit) {
    const rows = this.store.all(
      'SELECT * FROM audit WHERE project = ? AND seq > ? ORDER BY seq LIMIT ?', project, after, limit + 1)
    const events = rows.slice(0, limit).map(record)
    return { events, next: rows.length > limit ? events.at(-1).seq : null }
  }

  subject(project, subject, events) {
    const marks = Array(events.length).fill('?').join(', ')
    return this.store.all(
      `SELECT * FROM audit WHERE project = ? AND subject = ? AND event IN (${marks}) ORDER BY seq`,
      project, subject, ...events).map(record)
  }

  verify(project, expected) {
    let seq = 0
    let previous = genesis
    for (const row of this.store.iterate('SELECT * FROM audit WHERE project = ? ORDER BY seq', project)) {
      const actual = eventHash(project, row)
      integrity(row.seq === seq + 1 && row.previous === previous && row.hash === actual,
        `审计记录在第 ${row.seq} 项出现完整性错误`)
      if (expected?.seq === row.seq) integrity(row.hash === expected.hash, '审计链与外部核对点不一致')
      seq = row.seq
      previous = row.hash
    }
    if (expected) {
      integrity(seq >= expected.seq, '本地审计链短于外部核对点')
      if (expected.seq === 0) integrity(expected.hash === genesis, '审计起点与外部核对点不一致')
    }
    return { seq, hash: previous }
  }
}
