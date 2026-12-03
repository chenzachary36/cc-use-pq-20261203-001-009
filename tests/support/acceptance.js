import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { campus, c, g, p, taken, version, synthetic, caseId, project, grantSpec } from './campus.js'

const execute = promisify(execFile)
const cleanups = []
try {
  const env = await campus({ after: callback => cleanups.push(callback) }, { cli: true })
  const bundle = synthetic()
  const manifestPath = join(env.root, 'submission.json')
  const clientSetup = async actor => {
    const path = join(env.root, actor + '.json')
    await writeFile(path, JSON.stringify({
      url: 'https://127.0.0.1:' + env.port,
      keyFile: actor + '.key',
      certFile: actor + '.pem',
      serverCaFile: 'root.pem',
    }))
    return path
  }
  for (const [id, content] of bundle.contents) await writeFile(join(env.root, id + '.bin'), content)
  const uploadConfig = await clientSetup('artist')
  const viewerConfig = await clientSetup('viewer')
  await writeFile(manifestPath, JSON.stringify({
    requestId: bundle.manifest.requestId,
    title: bundle.manifest.title,
    items: bundle.manifest.items.map(({ bytes, sha256, ...item }) => ({ ...item, path: item.id + '.bin' })),
  }))
  const uploaded = await execute(process.execPath, ['src/submitter/main.js', uploadConfig, project, caseId, manifestPath])
  assert.equal(JSON.parse(uploaded.stdout).state, 'sealed')
  const released = await env.call('office', 'POST', version(1) + '/publish', { generation: 0 })
  assert.equal(released.status, 200)
  const issued = await env.call('office', 'POST', c + '/grants', grantSpec(env, 'outside-panel'))
  assert.equal(issued.status, 201)
  const destination = join(env.root, 'delivered.bin')
  const received = await execute(process.execPath, [
    'src/recipient/main.js', viewerConfig, project, 'outside-panel', 'scene', destination,
  ])
  const result = JSON.parse(received.stdout)
  assert.equal(result.receipt.created, true)
  assert.deepEqual(await readFile(destination), bundle.contents.get('scene'))
  assert.equal((await env.call('viewer', 'GET', taken('outside-panel', 'private'))).status, 404)
  const revoke = await env.call('office', 'POST', g('outside-panel') + '/revoke', { reason: '评阅材料已交付' })
  assert.equal(revoke.json.status, 'revoked')
  const refused = await env.call('viewer', 'GET', taken('outside-panel', 'scene'), undefined,
    { Range: 'bytes=0-31' })
  assert.equal(refused.status, 410)
  const receipt = await env.call('office', 'GET', g('outside-panel') + '/verification')
  assert.equal(receipt.json.confirmations.length, 1)
  const checkpoint = await env.call('office', 'POST', p + '/audit/export', {})
  assert.equal(checkpoint.status, 200)
  const exportPath = join(env.root, 'export.json')
  await writeFile(exportPath, JSON.stringify(checkpoint.json))
  const verified = await execute(process.execPath, [
    'src/ledger/check-export.js', project, join(env.root, 'audit.pub'), exportPath,
  ])
  assert.deepEqual(JSON.parse(verified.stdout).through, checkpoint.json.through)
  console.log(JSON.stringify({
    message: '双向 TLS 材料提交、发布、分段读取、回执、撤权和离线审计核对均已完成',
    release: released.json,
    receipt: result.receipt,
    auditCheckpoint: checkpoint.json.through,
  }))
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup()
}
