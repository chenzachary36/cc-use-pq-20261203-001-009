import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { receive } from '../../src/recipient/transfer.js'
import { submit } from '../../src/submitter/send.js'
import { verifyExport } from '../../src/ledger/export.js'
import { campus, c, g, p, taken, version, synthetic, caseId, project, grantSpec } from '../support/campus.js'

async function prepared(t, grantId, { envOptions, grantOptions } = {}) {
  const env = await campus(t, envOptions)
  const bundle = synthetic()
  const artist = env.openChannel('artist')
  const sealed = await submit(artist, { project, caseId, ...bundle })
  assert.equal(sealed.state, 'sealed')
  const published = await env.call('office', 'POST', version(1) + '/publish', { generation: 0 })
  assert.equal(published.status, 200)
  const issued = await env.call('office', 'POST', c + '/grants', grantSpec(env, grantId, 1, 1, grantOptions?.(env)))
  assert.equal(issued.status, 201)
  return { env, bundle }
}

test('双向认证校验 TLS 版本、证书链、登记身份及项目角色', async t => {
  const env = await campus(t)
  await assert.rejects(() => env.call('none', 'GET', p + '/grants'), /certificate|alert|socket/i)
  await assert.rejects(() => env.call('viewer', 'GET', p + '/grants', undefined, undefined, {
    maxVersion: 'TLSv1.2',
  }), /protocol|version|alert/i)
  await assert.rejects(() => env.call('viewer', 'GET', p + '/grants', undefined, undefined, {
    ca: undefined,
  }), /certificate|verify/i)
  const unknown = await env.call('unlisted', 'GET', p + '/grants')
  assert.equal(unknown.status, 404)
  assert.equal(unknown.json.error.code, 'not_found')
  const outsider = await env.call('sound', 'GET', p + '/grants')
  assert.equal(outsider.status, 404)
  const officeOnly = await env.call('viewer', 'GET', p + '/audit')
  assert.equal(officeOnly.status, 403)
  const wrongPath = await env.call('viewer', 'GET', p + '/grants/%2e%2e')
  assert.equal(wrongPath.status, 400)
  const extraParam = await env.call('viewer', 'GET', p + '/grants?token=abc')
  assert.equal(extraParam.status, 400)
  const duplicateLimit = await env.call('viewer', 'GET', p + '/grants?limit=1&limit=2')
  assert.equal(duplicateLimit.status, 400)
  assert.deepEqual((await env.call('viewer', 'GET', p + '/grants')).json, { grants: [], next: null })
})

test('读取限额与临界到期独立生效，每段重查授权', async t => {
  const { env, bundle } = await prepared(t, 'limited', {
    grantOptions: current => ({ expiresAt: current.deadline(7000) }),
  })
  const scene = taken('limited', 'scene')
  const head = await env.call('viewer', 'HEAD', scene)
  assert.equal(head.status, 200)
  assert.equal(head.headers['content-length'], '2491')
  assert.equal(head.headers['x-max-range-bytes'], '1024')
  assert.equal(head.body.length, 0)
  const full = await env.call('viewer', 'GET', scene)
  assert.equal(full.status, 416)
  assert.equal(full.headers['content-range'], 'bytes */2491')
  assert.equal(full.json.error.details.maxRangeBytes, 1024)
  const multi = await env.call('viewer', 'GET', scene, undefined, { Range: 'bytes=0-9,20-29' })
  assert.equal(multi.status, 416)
  const mismatch = await env.call('viewer', 'GET', scene, undefined, { Range: 'bytes=0-8', 'If-Match': '"previous"' })
  assert.equal(mismatch.status, 412)
  env.step(-50)
  const beforeIssue = await env.call('viewer', 'GET', scene, undefined, { Range: 'bytes=0-8' })
  assert.equal(beforeIssue.status, 410)
  assert.equal(beforeIssue.json.error.details.status, 'not_started')
  env.step(7049)
  const last = await env.call('viewer', 'GET', scene, undefined, { Range: 'bytes=-19' })
  assert.equal(last.status, 206)
  assert.deepEqual(last.body, bundle.contents.get('scene').subarray(-19))
  env.step(1)
  const expired = await env.call('viewer', 'GET', scene, undefined, { Range: 'bytes=0-8' })
  assert.equal(expired.status, 410)
  assert.equal(expired.json.error.details.status, 'expired')
  const other = await env.call('guest', 'GET', scene, undefined, { Range: 'bytes=0-8' })
  assert.equal(other.status, 404)
  assert.equal(other.headers['content-range'], undefined)
})

test('接收端中断后续传，服务已收到的声明在丢失响应后仍可确认', async t => {
  const { env, bundle } = await prepared(t, 'resume')
  const channel = env.openChannel('viewer')
  const output = join(env.root, 'clip.bin')
  const calls = []
  const recovery = {
    identity: channel.identity,
    manifest: (...args) => channel.manifest(...args),
    describe: (...args) => channel.describe(...args),
    read(project, grantId, item, start, end) {
      calls.push([start, end])
      return channel.read(project, grantId, item, start, end)
    },
    async acknowledge(...args) {
      await channel.acknowledge(...args)
      throw new Error('合成的响应丢失')
    },
  }
  const task = { project, grantId: 'resume', itemId: 'scene', output }
  await assert.rejects(() => receive(recovery, { ...task, onProgress(progress) {
    assert.equal(progress.received, 1024)
    throw new Error('合成的分段中断')
  } }), /分段中断/)
  await assert.rejects(() => stat(output), { code: 'ENOENT' })
  await assert.rejects(() => receive(recovery, task), /响应丢失/)
  assert.deepEqual(calls, [[0, 1024], [1024, 2048], [2048, 2491]])
  assert.deepEqual(await readFile(output), bundle.contents.get('scene'))
  const before = await env.call('office', 'GET', g('resume'))
  assert.equal(before.json.receipts.length, 1)
  const revoke = await env.call('office', 'POST', g('resume') + '/revoke', { reason: '评阅窗口结束' })
  assert.equal(revoke.json.status, 'revoked')
  const result = await receive(channel, task)
  assert.equal(result.receipt.created, false)
  assert.equal(result.receipt.receivedAt, before.json.receipts[0].receivedAt)
  const outputStat = await stat(output)
  assert.equal(outputStat.mode & 0o077, 0)
  channel.close()
  const cached = await receive(channel, task)
  assert.deepEqual(cached, result)
  const audits = await env.call('office', 'GET', p + '/audit')
  assert.equal(audits.json.events.filter(event => event.event === 'item_acknowledged').length, 1)
})

test('同一输出文件和工作区的竞争不会覆盖已有材料', async t => {
  const { env } = await prepared(t, 'local-concurrency')
  const channel = env.openChannel('viewer')
  const output = join(env.root, 'same-target.bin')
  let signal
  const started = new Promise(resolve => { signal = resolve })
  let continueWrite
  const wait = new Promise(resolve => { continueWrite = resolve })
  const request = { project, grantId: 'local-concurrency', itemId: 'scene', output }
  const first = receive(channel, { ...request, async onProgress() { signal(); await wait } })
  await started
  try {
    await assert.rejects(() => receive(channel, request), /正在运行/)
    await writeFile(output, '本地已有文件')
  } finally {
    continueWrite()
  }
  await assert.rejects(first, /本地材料和授权清单不一致/)
  assert.equal(await readFile(output, 'utf8'), '本地已有文件')
  const after = await env.call('office', 'GET', g('local-concurrency'))
  assert.deepEqual(after.json.receipts, [])
})

test('授权签名页可离线续核，重排、替换项目与错误核对点被拒', async t => {
  const { env } = await prepared(t, 'audited')
  const start = await env.call('office', 'POST', p + '/audit/export', { limit: 2 })
  assert.equal(start.status, 200)
  const first = verifyExport(project, start.json, env.auditPublic)
  assert.equal(first.records, 2)
  assert.equal(first.through.seq, 2)
  assert.equal(first.hasMore, true)
  const wrongProject = structuredClone(start.json)
  wrongProject.project = 'sound'
  assert.throws(() => verifyExport(project, wrongProject, env.auditPublic), /指定的项目/)
  const tampered = structuredClone(start.json)
  tampered.events.reverse()
  assert.throws(() => verifyExport(project, tampered, env.auditPublic), /签名/)
  const resumed = await env.call('office', 'POST', p + '/audit/export', { checkpoint: first.through })
  assert.equal(resumed.status, 200)
  assert.throws(() => verifyExport(project, resumed.json, env.auditPublic), /核对点/)
  const tail = verifyExport(project, resumed.json, env.auditPublic, first.through)
  const chain = await env.call('office', 'POST', p + '/audit/verify', { checkpoint: tail.through })
  assert.deepEqual(chain.json, tail.through)
  const invalid = await env.call('office', 'POST', p + '/audit/export', {
    checkpoint: { seq: tail.through.seq, hash: 'f'.repeat(64) },
  })
  assert.equal(invalid.json.error.code, 'checkpoint_conflict')
})
