import { createServer } from 'node:https'
import { Fault } from '../fault.js'
import { Store } from '../ledger/database.js'
import { Reconciliation } from '../ledger/reconciliation.js'
import { AuditTrail } from '../ledger/audit.js'
import { Revisions } from '../evidence/revisions.js'
import { Releases } from '../evidence/releases.js'
import { Chunks } from '../evidence/chunks.js'
import { Grants } from '../delivery/grants.js'
import { Reading } from '../delivery/reading.js'
import { Receipts } from '../delivery/receipts.js'
import { makeRoutes, matchRoute, pageQuery } from './routes.js'
import { requestBody, requestHeaders, requestTarget, sendFailure, sendResponse } from './http.js'

export function openServer(config, { clock = Date.now, onUnexpected = console.error } = {}) {
  const store = new Store(config.database)
  const audit = new AuditTrail(store)
  const chunks = new Chunks(store, audit)
  const grants = new Grants(store, audit, config.directory, config.limits)
  const routes = makeRoutes({
    store, audit, chunks, grants, auditKey: config.auditKey,
    reconciliation: new Reconciliation(store, audit, chunks),
    revisions: new Revisions(store, audit, chunks, config.limits),
    releases: new Releases(store, audit),
    reading: new Reading(store, grants, chunks, config.limits.chunkBytes),
    receipts: new Receipts(store, grants, audit),
  })
  let server
  try {
    server = createServer({
      ...config.tls,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true,
      maxHeaderSize: 8 * 1024,
      headersTimeout: 8_000,
      requestTimeout: 18_000,
      keepAliveTimeout: 5_000,
      handshakeTimeout: 8_000,
      connectionsCheckingInterval: 1_000,
    }, async (req, res) => {
      try {
        const actor = config.directory.authenticate(req.socket, clock())
        const { pathname, query } = requestTarget(req.url)
        const { route, scope, allowed } = matchRoute(routes, pathname, req.method)
        if (!route) {
          if (allowed.length) throw new Fault(405, 'method_not_allowed', '此地址不支持该方法', { allowed })
          throw new Fault(404, 'not_found', '未找到该地址')
        }
        config.directory.authorize(actor, scope.project, route.roles)
        const page = pageQuery(query, route.page)
        const headers = requestHeaders(req)
        const body = await requestBody(req, headers, route)
        if (req.aborted || res.destroyed) return
        const now = clock()
        config.directory.authenticate(req.socket, now)
        const response = route.handle({ actor, now, scope, headers, page, body })
        sendResponse(res, req.method, response)
      } catch (error) {
        sendFailure(req, res, error, onUnexpected)
      }
    })
    server.maxConnections = 64
    server.maxRequestsPerSocket = 256
    server.setTimeout(20_000, socket => socket.destroy())
    server.once('close', () => store.close())
    return server
  } catch (error) {
    store.close()
    throw error
  }
}

export async function listen(config, options) {
  const server = openServer(config, options)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  }).catch(error => {
    server.close()
    throw error
  })
  return server
}
