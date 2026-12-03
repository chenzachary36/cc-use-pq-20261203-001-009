import { decimal, digest, id, integer, object, text } from '../contract.js'
import { exportPage } from '../ledger/export.js'
import { badInput } from '../fault.js'

const internal = ['submitter', 'registrar']
const manifestLimit = 32 * 1024

export function makeRoutes({ revisions, chunks, releases, grants, reading, receipts, audit, store, reconciliation, auditKey }) {
  const result = []
  const add = (method, suffix, roles, handle, settings = {}) =>
    result.push({ method, path: ('/v1/projects/:project' + suffix).split('/').slice(1), roles, handle, ...settings })
  const cases = '/cases/:caseId'
  const versions = cases + '/revisions'
  const version = versions + '/:revision'
  const item = version + '/items/:itemId'
  const grant = '/grants/:grantId'
  const taken = grant + '/items/:itemId'

  add('POST', versions, 'submitter', ({ actor, now, scope, body }) => {
    const data = revisions.create(actor, now, scope, body)
    return { status: data.created ? 201 : 200, data }
  }, { body: 'json', maximum: manifestLimit })

  add('GET', versions, internal, ({ actor, scope, page }) => ({
    data: revisions.list(actor, scope, page.after, page.limit),
  }), { page: 'number' })

  add('GET', version, internal, ({ actor, scope }) => ({ data: revisions.detail(actor, scope) }))

  add('PUT', item + '/chunks/:offset', 'submitter', ({ actor, now, scope, body, headers }) => ({
    data: chunks.put(actor, now, scope, scope.offset, digest(headers.single('x-chunk-sha256')), body),
  }), { body: 'binary', maximum: 1024 * 1024 })

  add('GET', version + '/verification', 'registrar', ({ scope }) => ({
    data: reconciliation.revision(scope),
  }))

  add('POST', item + '/reset', 'submitter', ({ actor, now, scope }) => ({
    data: chunks.reset(actor, now, scope),
  }))

  add('POST', version + '/seal', 'submitter', ({ actor, now, scope }) => ({
    data: revisions.seal(actor, now, scope),
  }))

  add('POST', version + '/abandon', 'submitter', ({ actor, now, scope }) => ({
    data: revisions.abandon(actor, now, scope),
  }))

  add('GET', cases + '/release', 'registrar', ({ scope }) => ({ data: releases.current(scope) }))

  add('POST', version + '/publish', 'registrar', ({ actor, now, scope, body }) => {
    object(body, ['generation'], '发布请求')
    return { data: releases.publish(actor, now, scope, integer(body.generation, '已知发布代', 0)) }
  }, { body: 'json' })

  add('POST', version + '/withdraw', 'registrar', ({ actor, now, scope, body }) => {
    object(body, ['generation', 'reason'], '撤回请求')
    return { data: releases.withdraw(actor, now, scope, integer(body.generation, '已知发布代', 0),
      text(body.reason, '撤回原因', 200)) }
  }, { body: 'json' })

  add('POST', cases + '/grants', 'registrar', ({ actor, now, scope, body }) => {
    const data = grants.issue(actor, now, scope, body)
    return { status: data.created ? 201 : 200, data }
  }, { body: 'json' })

  add('GET', cases + '/grants', 'registrar', ({ actor, now, scope, page }) => ({
    data: grants.list(actor, now, scope, page.after, page.limit),
  }), { page: 'id' })

  add('GET', '/grants', 'reviewer', ({ actor, now, scope, page }) => ({
    data: grants.list(actor, now, scope, page.after, page.limit),
  }), { page: 'id' })

  add('GET', grant, ['registrar', 'reviewer'], ({ actor, now, scope }) => ({
    data: actor.roleIn(scope.project) === 'registrar'
      ? grants.staffDetail(now, scope)
      : grants.reviewerManifest(actor, now, scope),
  }))

  add('GET', grant + '/verification', 'registrar', ({ scope }) => ({
    data: reconciliation.grant(scope),
  }))

  add('POST', grant + '/revoke', 'registrar', ({ actor, now, scope, body }) => {
    object(body, ['reason'], '吊销请求')
    return { data: grants.revoke(actor, now, scope, text(body.reason, '吊销原因', 200)) }
  }, { body: 'json' })

  for (const method of ['GET', 'HEAD']) {
    add(method, taken, 'reviewer', ({ actor, now, scope, headers }) =>
      reading.bytes(actor, now, scope, {
        range: headers.single('range'), ifMatch: headers.single('if-match'),
      }, method === 'HEAD'))
  }

  add('POST', taken + '/receipt', 'reviewer', ({ actor, now, scope, body }) => {
    const data = receipts.acknowledge(actor, now, scope, body)
    return { status: data.created ? 201 : 200, data }
  }, { body: 'json' })

  add('GET', '/audit', 'registrar', ({ scope, page }) => ({
    data: audit.page(scope.project, page.after, page.limit),
  }), { page: 'number' })

  add('POST', '/audit/verify', 'registrar', ({ scope, body }) => {
    object(body, ['checkpoint'], '核对请求')
    return { data: store.read(() => audit.verify(scope.project, checkpoint(body.checkpoint))) }
  }, { body: 'json' })

  add('POST', '/audit/export', 'registrar', ({ scope, body }) => {
    object(body, ['checkpoint', 'limit'], '导出请求')
    const limit = integer(body.limit ?? 50, '单页条数', 1, 100)
    return { data: exportPage(store, audit, scope.project, checkpoint(body.checkpoint), limit, auditKey) }
  }, { body: 'json' })
  return result
}

function checkpoint(value) {
  if (value === undefined) return undefined
  object(value, ['seq', 'hash'], '审计核对点')
  return { seq: integer(value.seq, '审计序号', 0), hash: digest(value.hash, '审计摘要') }
}

export function matchRoute(routes, pathname, method) {
  const parts = pathname.split('/').slice(1)
  const allowed = []
  for (const route of routes) {
    if (route.path.length !== parts.length) continue
    if (!route.path.every((part, index) => part.startsWith(':') || part === parts[index])) continue
    if (method !== route.method) {
      allowed.push(route.method)
      continue
    }
    const scope = {}
    for (const [index, key] of route.path.entries()) {
      if (!key.startsWith(':')) continue
      const name = key.slice(1)
      const value = parts[index]
      scope[name] = name === 'revision' || name === 'offset'
        ? decimal(value, name === 'revision' ? '成果版本' : '分片偏移量', name === 'offset' ? 0 : 1)
        : id(value, name)
    }
    return { route, scope }
  }
  return { allowed }
}

export function pageQuery(query, mode) {
  const supplied = new URLSearchParams(query)
  badInput([...supplied.keys()].every(key => mode && (key === 'after' || key === 'limit')),
    '查询包含不支持的字段')
  if (!mode) return undefined
  const one = key => {
    const entries = supplied.getAll(key)
    badInput(entries.length <= 1, '分页参数重复')
    return entries[0]
  }
  const cursor = one('after')
  const limit = decimal(one('limit') ?? '50', '单页条数', 1, 100)
  const after = mode === 'number' ? decimal(cursor ?? '0', '分页位置', 0) :
    cursor === undefined ? '' : id(cursor, '分页位置')
  return { after, limit }
}
