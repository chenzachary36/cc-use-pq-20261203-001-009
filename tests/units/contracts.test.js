import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { canonical, utc } from '../../src/contract.js'
import { Directory } from '../../src/admission/directory.js'
import { parseManifest } from '../../src/evidence/manifest.js'
import { parseRange } from '../../src/delivery/ranges.js'
import { Store } from '../../src/ledger/database.js'
import { AuditTrail, genesis } from '../../src/ledger/audit.js'
import { SourceFile } from '../../src/submitter/files.js'
import { synthetic } from '../support/campus.js'

test('清单指纹绑定材料内容、分类和可见范围，忽略提交顺序和编号', () => {
  const { manifest } = synthetic()
  const normalize = input => parseManifest(input, { caseBytes: 4096 })
  const original = normalize(manifest)
  const reordered = { ...manifest, requestId: 'another', items: [...manifest.items].reverse() }
  assert.equal(normalize(reordered).manifestDigest, original.manifestDigest)
  const visible = structuredClone(manifest)
  visible.items[3].visibility = 'panel'
  assert.notEqual(normalize(visible).manifestDigest, original.manifestDigest)
  const missing = structuredClone(manifest)
  missing.items[2].visibility = 'internal'
  assert.throws(() => normalize(missing), /contribution/)
  const repeated = structuredClone(manifest)
  repeated.items[3].id = repeated.items[0].id
  assert.throws(() => normalize(repeated), /重复/)
  assert.throws(() => parseManifest(manifest, { caseBytes: 2200 }), /单版本上限/)
  assert.equal(canonical({ b: 2, a: [1, 3] }), '{"a":[1,3],"b":2}')
})

test('权限目录拒绝证书、角色冲突和无负责人项目', () => {
  const certificate = 'a'.repeat(64)
  const registrar = { id: 'office', certificates: [certificate], memberships: [{ project: 'film', role: 'registrar' }] }
  assert.doesNotThrow(() => new Directory({ projects: ['film'], actors: [registrar] }))
  assert.throws(() => new Directory({ projects: ['film', 'sound'], actors: [registrar] }), /保管员/)
  assert.throws(() => new Directory({ projects: ['film'], actors: [registrar,
    { ...registrar, id: 'another' }] }), /同一证书/)
  assert.throws(() => new Directory({ projects: ['film'], actors: [{ ...registrar,
    memberships: [{ project: 'sound', role: 'registrar' }],
  }] }), /项目不存在/)
  const directory = new Directory({ projects: ['film'], actors: [registrar] })
  assert.throws(() => directory.requireReviewer('office', 'film'), /接收人/)
})

test('范围解析尊重公开边界，UTC 排除日期回卷', () => {
  assert.deepEqual(parseRange(undefined, 27, 1024), { start: 0, end: 27, partial: false })
  assert.deepEqual(parseRange('bytes=7-999', 27, 1024), { start: 7, end: 27, partial: true })
  assert.deepEqual(parseRange('bytes=-40', 27, 1024), { start: 0, end: 27, partial: true })
  assert.deepEqual(parseRange('bytes=10-', 27, 1024), { start: 10, end: 27, partial: true })
  for (const range of ['bytes=-0', 'bytes=27-', 'bytes=20-10', 'bytes=1-2,4-5', 'bytes=1-2000']) {
    assert.throws(() => parseRange(range, 2000, 15), { status: 416 })
  }
  assert.equal(new Date(utc('2024-02-29T09:00:00.000Z')).toISOString(), '2024-02-29T09:00:00.000Z')
  assert.throws(() => utc('2025-02-29T09:00:00.000Z', '时间'), /无效/)
  assert.throws(() => utc('2026-12-03T09:00:00+08:00', '时间'), /UTC/)
})

test('数据库重开、忙重试和回滚都保留独立审计核对点', async t => {
  const root = await mkdtemp(join(tmpdir(), 'campus-ledger-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filename = join(root, 'ledger.sqlite3')
  const store = new Store(filename)
  const trail = new AuditTrail(store)
  const actor = { id: 'office' }
  const now = 1_782_000_000_000
  const a = store.write(() => trail.record('film', actor, now, 'revision_created', 'one/1', { items: 3 }))
  assert.equal(a.seq, 1)
  assert.throws(() => store.write(() => {
    trail.record('film', actor, now, 'item_completed', 'one/1/clip', { bytes: 10 })
    throw new Error('业务处理失败')
  }), /业务处理失败/)
  const b = store.write(() => trail.record('sound', actor, now, 'revision_created', 'one/1', { items: 4 }))
  assert.equal(b.seq, 1)
  assert.notEqual(a.hash, b.hash)
  const blocker = new DatabaseSync(filename)
  blocker.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => store.write(() => assert.fail('忙状态不可执行写操作')),
      { code: 'store_busy', status: 503 })
  } finally {
    blocker.exec('ROLLBACK')
    blocker.close()
  }
  const second = store.write(() => trail.record('film', actor, now, 'item_completed', 'one/1/clip', { bytes: 10 }))
  assert.equal(second.seq, 2)
  assert.deepEqual(trail.verify('film', a), second)
  store.close()
  const reopened = new Store(filename)
  t.after(() => reopened.close())
  const after = new AuditTrail(reopened)
  assert.deepEqual(after.verify('film', { seq: 0, hash: genesis }), second)
  assert.throws(() => after.verify('sound', second), /短于外部核对点|不一致/)
  const page = after.page('film', a.seq, 1)
  assert.equal(page.events[0].previous, a.hash)
  reopened.write(() => reopened.run("UPDATE audit SET details = '{}' WHERE project = ? AND seq = 2", 'film'))
  assert.throws(() => after.verify('film', a), /第 2 项/)
  assert.deepEqual(after.verify('sound', b), b)
})

test('提交前和分片读取之间的本地材料替换会中止传输', async t => {
  const home = await mkdtemp(join(tmpdir(), 'campus-source-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'notes.txt')
  await writeFile(path, '初始内容')
  const source = new SourceFile(path)
  const first = await source.inspect()
  const head = await source.readChunk(0, 3)
  assert.equal(head.toString(), '初')
  assert.equal(first.bytes, Buffer.byteLength('初始内容'))
  await writeFile(path, '变更内容')
  await assert.rejects(() => source.readChunk(0, 3), /发生变化/)
  const alias = join(home, 'alias.txt')
  await symlink(path, alias)
  await assert.rejects(() => new SourceFile(alias).inspect(), { code: 'ELOOP' })
})
