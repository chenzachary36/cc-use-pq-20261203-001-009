import { execFileSync, spawn } from 'node:child_process'
import { X509Certificate, createPublicKey } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { readConfig } from '../../src/admission/config.js'
import { sha256 } from '../../src/contract.js'
import { listen } from '../../src/transport/server.js'
import { Channel } from '../../src/recipient/channel.js'

export const project = 'film'
export const caseId = 'short-film'
export const p = '/v1/projects/' + project
export const c = p + '/cases/' + caseId
export const version = number => c + '/revisions/' + number
export const g = grantId => p + '/grants/' + grantId
export const taken = (grantId, itemId) => g(grantId) + '/items/' + itemId

const membership = (project, role) => ({ project, role })
const members = {
  office: [membership(project, 'registrar'), membership('sound', 'registrar')],
  artist: [membership(project, 'submitter')],
  alternate: [membership(project, 'submitter')],
  viewer: [membership(project, 'reviewer')],
  guest: [membership(project, 'reviewer')],
  sound: [membership('sound', 'reviewer')],
}

function openssl(root, ...args) {
  execFileSync('openssl', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 })
}

async function certificate(root, name, server = false) {
  openssl(root, 'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', name + '.key', '-out', name + '.csr', '-subj', '/CN=' + name)
  await writeFile(join(root, name + '.ext'), server
    ? 'extendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n'
    : 'extendedKeyUsage=clientAuth\n')
  openssl(root, 'x509', '-req', '-in', name + '.csr', '-CA', 'root.pem', '-CAkey', 'root.key',
    '-CAcreateserial', '-out', name + '.pem', '-days', '3', '-extfile', name + '.ext')
  return {
    key: await readFile(join(root, name + '.key')),
    cert: await readFile(join(root, name + '.pem')),
  }
}

export async function campus(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'campus-relay-'))
  let closing
  const activeChannels = new Set()
  t.after(async () => {
    for (const channel of activeChannels) channel.close()
    await closing?.()
    await rm(root, { recursive: true, force: true })
  })
  openssl(root, 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', 'root.key', '-out', 'root.pem', '-days', '3', '-subj', '/CN=campus-test-root',
    '-addext', 'basicConstraints=critical,CA:TRUE')
  openssl(root, 'genpkey', '-algorithm', 'ED25519', '-out', 'audit.key')
  openssl(root, 'pkey', '-in', 'audit.key', '-pubout', '-out', 'audit.pub')
  await certificate(root, 'service', true)
  const ca = await readFile(join(root, 'root.pem'))
  const credentials = {}
  for (const name of [...Object.keys(members), 'unlisted']) credentials[name] = await certificate(root, name)
  const actors = Object.entries(members).map(([id, memberships]) => ({
    id,
    memberships,
    certificates: [sha256(new X509Certificate(credentials[id].cert).raw)],
  }))
  const configPath = join(root, 'config.json')
  const database = join(root, 'app.sqlite3')
  await writeFile(configPath, JSON.stringify({
    listen: { host: '127.0.0.1', port: 0 },
    database,
    tls: { keyFile: 'service.key', certFile: 'service.pem', clientCaFile: 'root.pem' },
    auditKeyFile: 'audit.key',
    directory: { projects: [project, 'sound'], actors },
    limits: { chunkBytes: 1024, ...options.limits },
  }))
  const auditPublic = createPublicKey(await readFile(join(root, 'audit.pub')))
  let now = Date.now()
  let port
  async function start() {
    if (options.cli) {
      const child = spawn(process.execPath, ['src/main.js', configPath], { stdio: ['ignore', 'pipe', 'pipe'] })
      const exited = once(child, 'exit')
      let logged = ''
      child.stderr.setEncoding('utf8').on('data', data => { logged += data })
      const lines = createInterface({ input: child.stdout })
      closing = async () => {
        child.kill('SIGTERM')
        await exited
        lines.close()
      }
      const line = await Promise.race([
        once(lines, 'line', { signal: AbortSignal.timeout(8000) }).then(([value]) => value),
        exited.then(() => { throw new Error(logged || '交付服务在监听前退出') }),
      ])
      port = JSON.parse(line).port
    } else {
      const server = await listen(readConfig(configPath), { clock: () => now })
      port = server.address().port
      closing = async () => {
        server.closeAllConnections()
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      }
    }
  }
  function openChannel(actor) {
    const channel = new Channel({ origin: 'https://127.0.0.1:' + port, ca, ...credentials[actor] })
    activeChannels.add(channel)
    return channel
  }
  await start()
  return {
    root, configPath, database, auditPublic, credentials, ca,
    get port() { return port },
    get now() { return now },
    step(ms) { now += ms },
    deadline(ms = 120_000) { return new Date(now + ms).toISOString() },
    openChannel,
    async restart(beforeStart) {
      for (const channel of activeChannels) channel.close()
      activeChannels.clear()
      await closing()
      closing = undefined
      await beforeStart?.()
      await start()
    },
    call(actor, method, route, body, headers, tls) {
      return invoke({ port, ca, ...credentials[actor], ...tls }, method, route, body, headers)
    },
  }
}

function invoke(options, method, path, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  const kind = Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json'
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', ...options, method, path, agent: false,
      signal: AbortSignal.timeout(5000),
      headers: payload ? { 'Content-Type': kind, 'Content-Length': payload.length, ...headers } : headers,
    }, async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        const bytes = Buffer.concat(chunks)
        const json = res.headers['content-type']?.startsWith('application/json') && bytes.length
          ? JSON.parse(bytes) : undefined
        resolve({ status: res.statusCode, headers: res.headers, body: bytes, json })
      } catch (error) {
        reject(error)
      }
    })
    req.once('error', reject)
    req.end(payload)
  })
}

export function synthetic(requestId = 'round-one') {
  const work = Buffer.alloc(2491)
  for (let index = 0; index < work.length; index++) work[index] = (index * 29 + (index >>> 9)) % 256
  const contents = new Map([
    ['scene', work],
    ['report', Buffer.from('合成实践报告：片段为颜色与剪辑练习。\n')],
    ['credits', Buffer.from('合成贡献记录：镜头整理与素材编目。\n')],
    ['private', Buffer.from('合成组内记录：提交分镜草图。\n')],
  ])
  const item = (id, kind, label, visibility = 'panel') => ({
    id, kind, label, visibility, mediaType: id === 'scene' ? 'application/octet-stream' : 'text/plain',
    bytes: contents.get(id).length, sha256: sha256(contents.get(id)),
  })
  const manifest = { requestId, title: '合成短片实践作品', items: [
    item('scene', 'work', '合成片段'),
    item('report', 'report', '实践报告'),
    item('credits', 'contribution', '贡献说明'),
    item('private', 'contribution', '组内记录', 'internal'),
  ] }
  const sources = new Map([...contents].map(([itemId, buffer]) =>
    [itemId, { async readChunk(start, end) { return buffer.subarray(start, end) } }]))
  return { contents, manifest, sources }
}

export function grantSpec(env, id, revision = 1, generation = 1, overrides = {}) {
  return {
    grantId: id, reviewer: 'viewer', revision, generation, itemIds: ['scene', 'report'],
    expiresAt: env.deadline(), ...overrides,
  }
}

export function put(env, revision, id, offset, data, digest = sha256(data)) {
  return env.call('artist', 'PUT', version(revision) + '/items/' + id + '/chunks/' + offset,
    data, { 'X-Chunk-SHA256': digest })
}
