import { X509Certificate } from 'node:crypto'
import { digest, distinct, id, list, object, oneOf, sha256 } from '../contract.js'
import { badInput, found, requireThat } from '../fault.js'

const roles = ['submitter', 'registrar', 'reviewer']

export class Directory {
  #actors = new Map()
  #certificates = new Map()
  #projects = new Set()

  constructor(input) {
    object(input, ['projects', 'actors'], '人员目录')
    const projects = list(input.projects, '项目', 1, 1000).map(value => id(value, '项目编号'))
    this.#projects = new Set(distinct(projects, '项目编号'))
    for (const entry of list(input.actors, '人员', 1, 5000)) {
      object(entry, ['id', 'certificates', 'memberships'], '人员')
      const actorId = id(entry.id, '人员编号')
      badInput(!this.#actors.has(actorId), '人员编号重复')
      const memberships = new Map()
      for (const membership of list(entry.memberships, '项目角色', 1, projects.length)) {
        object(membership, ['project', 'role'], '项目角色')
        const project = id(membership.project, '项目编号')
        badInput(this.#projects.has(project) && !memberships.has(project), '项目不存在或重复分配角色')
        memberships.set(project, oneOf(membership.role, roles, '角色'))
      }
      const actor = Object.freeze({ id: actorId, roleIn: project => memberships.get(project) })
      this.#actors.set(actorId, actor)
      for (const fingerprint of list(entry.certificates, '证书指纹', 1, 8)) {
        digest(fingerprint, '证书指纹')
        badInput(!this.#certificates.has(fingerprint), '同一证书不能绑定多个人员或重复登记')
        this.#certificates.set(fingerprint, actor)
      }
    }
    const enabled = new Set([...this.#actors.values()].flatMap(actor =>
      projects.filter(project => actor.roleIn(project) === 'registrar')))
    badInput(projects.every(project => enabled.has(project)), '每个项目都需要一位教务保管员')
  }

  authenticate(socket, now) {
    requireThat(socket.authorized, 401, 'untrusted_peer', '通信对端证书未获得信任')
    const peer = socket.getPeerCertificate()
    requireThat(peer?.raw, 401, 'missing_certificate', '需要客户端证书')
    const certificate = new X509Certificate(peer.raw)
    requireThat(now >= Date.parse(certificate.validFrom) && now <= Date.parse(certificate.validTo),
      401, 'expired_certificate', '客户端证书已超出有效期')
    return found(this.#certificates.get(sha256(peer.raw)), '客户端证书尚未登记')
  }

  authorize(actor, project, role) {
    found(this.#projects.has(project), '未找到项目')
    const actual = found(actor.roleIn(project), '未找到项目')
    requireThat((Array.isArray(role) ? role : [role]).includes(actual), 403, 'permission_denied', '当前项目角色不能执行此操作')
  }

  requireReviewer(actorId, project) {
    const actor = this.#actors.get(actorId)
    badInput(actor?.roleIn(project) === 'reviewer', '接收人须为当前项目的评阅人')
    return actor
  }
}
