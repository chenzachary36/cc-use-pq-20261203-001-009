import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { canonical, digest, id, integer, sha256 } from '../contract.js'
import { RemoteFault } from './channel.js'

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW
const workFlags = constants.O_RDWR | constants.O_NOFOLLOW
const maxState = 16 * 1024

function ensure(check, message) {
  if (!check) throw new Error(message)
}

async function existing(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

async function useFile(path, flags, operation) {
  const handle = await open(path, flags, 0o600)
  try {
    const stat = await handle.stat()
    ensure(stat.isFile(), '文件位置须为常规文件')
    return await operation(handle, stat)
  } finally {
    await handle.close()
  }
}

function material(manifest, grantId, itemId) {
  ensure(manifest?.grantId === grantId && manifest.status === 'active' && Array.isArray(manifest.items),
    '评阅清单与授权不一致')
  const item = manifest.items.find(value => value.id === itemId)
  ensure(item, '授权清单未包含指定材料')
  return {
    id: itemId,
    caseId: id(manifest.caseId, '档案编号'),
    revision: integer(manifest.revision, '成果版本'),
    generation: integer(manifest.generation, '发布代'),
    bytes: integer(item.bytes, '材料大小', 1, 256 * 1024 * 1024),
    sha256: digest(item.sha256),
    receiptContext: digest(item.receiptContext, '接收上下文摘要'),
  }
}

async function hashFile(handle, size) {
  const hash = createHash('sha256')
  const buffer = Buffer.alloc(Math.min(128 * 1024, size))
  let cursor = 0
  while (cursor < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - cursor), cursor)
    ensure(bytesRead > 0, '本地材料短于预期长度')
    hash.update(buffer.subarray(0, bytesRead))
    cursor += bytesRead
  }
  return hash.digest('hex')
}

async function verifyFile(path, item) {
  return useFile(path, readFlags, async (handle, stat) => {
    ensure(stat.size === item.bytes && await hashFile(handle, item.bytes) === item.sha256,
      '本地材料和授权清单不一致')
    return stat
  })
}

class Destination {
  constructor(target, identity, project, grantId, itemId) {
    this.target = resolve(target)
    const key = sha256(canonical({ identity, project, grantId, itemId, filename: basename(this.target) }))
    this.workspace = resolve(dirname(this.target), '.evidence-' + key)
    this.metadata = resolve(this.workspace, 'context.json')
    this.partial = resolve(this.workspace, 'bytes.part')
    this.completed = resolve(this.workspace, 'complete.json')
    this.identity = identity
    this.location = { project, grantId, itemId }
  }

  async prepare() {
    await mkdir(this.workspace, { mode: 0o700, recursive: true })
    const stat = await lstat(this.workspace)
    ensure(stat.isDirectory() && (stat.mode & 0o077) === 0 &&
      (typeof process.getuid !== 'function' || stat.uid === process.getuid()), '续传目录须由当前用户独占')
  }

  async #read(path) {
    if (!await existing(path)) return undefined
    return useFile(path, readFlags, async (handle, stat) => {
      ensure(stat.size > 0 && stat.size <= maxState, '本地接收记录长度无效')
      return JSON.parse(await handle.readFile('utf8'))
    })
  }

  async #save(path, data) {
    const bytes = Buffer.from(canonical(data))
    const temp = path + '-' + process.pid + '-' + process.hrtime.bigint() + '.tmp'
    await useFile(temp, workFlags | constants.O_CREAT | constants.O_EXCL, async handle => {
      await handle.writeFile(bytes)
      await handle.sync()
    })
    try {
      await link(temp, path)
      await this.syncDirectory(this.workspace)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      ensure(canonical(await this.#read(path)) === canonical(data), '本地记录对应其他材料或接收结果')
    } finally {
      await unlink(temp)
    }
  }

  async syncDirectory(path) {
    const handle = await open(path, readFlags)
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  async identify(item) {
    const state = { ...this.location, identity: this.identity, item }
    await this.#save(this.metadata, state)
    return state
  }

  async getPrior() {
    const state = await this.#read(this.metadata)
    if (!state) return undefined
    ensure(canonical(state.identity) === canonical(this.identity) &&
      Object.entries(this.location).every(([key, value]) => state[key] === value), '本地接收记录与请求不一致')
    const { item } = state
    ensure(item?.id === this.location.itemId, '本地材料上下文无效')
    integer(item.bytes, '材料大小', 1, 256 * 1024 * 1024)
    digest(item.sha256)
    digest(item.receiptContext)
    return item
  }

  async completeIfPresent(item) {
    if (!await existing(this.target)) return false
    await verifyFile(this.target, item)
    await this.syncDirectory(dirname(this.target))
    return true
  }

  async fill(channel, item, maximum, onProgress) {
    const { project, grantId } = this.location
    let reset = false
    await useFile(this.partial, workFlags | constants.O_CREAT, async (handle, stat) => {
      ensure(stat.size <= item.bytes, '本地暂存范围超出材料长度')
      for (let cursor = stat.size; cursor < item.bytes;) {
        const end = Math.min(item.bytes, cursor + maximum)
        const body = await channel.read(project, grantId, item, cursor, end)
        let offset = 0
        while (offset < body.length) {
          const { bytesWritten } = await handle.write(body, offset, body.length - offset, cursor + offset)
          ensure(bytesWritten > 0, '本地材料写入未推进')
          offset += bytesWritten
        }
        await handle.sync()
        cursor = end
        await onProgress({ received: cursor, total: item.bytes })
      }
      if (await hashFile(handle, item.bytes) !== item.sha256) {
        await handle.truncate(0)
        await handle.sync()
        reset = true
        return
      }
      await handle.sync()
      try {
        await link(this.partial, this.target)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        await verifyFile(this.target, item)
      }
      await this.syncDirectory(dirname(this.target))
    })
    ensure(!reset, '材料摘要校验失败，暂存内容已清空，可重新接收')
    await unlink(this.partial)
    await this.syncDirectory(this.workspace)
  }

  async priorReceipt(item) {
    const result = await this.#read(this.completed)
    if (!result) return undefined
    ensure(result.itemId === item.id && result.sha256 === item.sha256 &&
      typeof result.receivedAt === 'string', '本地接收结果与材料不一致')
    return { ...result, created: false }
  }

  async saveReceipt(result) {
    const { itemId, sha256, receivedAt } = result
    await this.#save(this.completed, { itemId, sha256, receivedAt })
  }
}

export async function receive(channel, { project, grantId, itemId, output, onProgress = () => {} }) {
  id(project, '项目编号')
  id(grantId, '授权编号')
  id(itemId, '材料编号')
  const destination = new Destination(output, channel.identity, project, grantId, itemId)
  await destination.prepare()
  const lock = resolve(destination.workspace, 'active')
  let locked = false
  try {
    await useFile(lock, workFlags | constants.O_CREAT | constants.O_EXCL, async handle => {
      locked = true
      await handle.writeFile(String(process.pid) + '\n')
    })
    const prior = await destination.getPrior()
    const finished = prior && await destination.completeIfPresent(prior)
    if (finished) {
      const receipt = await destination.priorReceipt(prior)
      if (receipt) return { path: destination.target, receipt }
    }
    let item = prior
    if (!finished) {
      const manifest = await channel.manifest(project, grantId)
      item = material(manifest, grantId, itemId)
      await destination.identify(item)
      if (!await destination.completeIfPresent(item)) {
        const maximum = await channel.describe(project, grantId, item)
        await destination.fill(channel, item, maximum, onProgress)
      }
    }
    const receipt = await channel.acknowledge(project, grantId, item)
    await destination.saveReceipt(receipt)
    return { path: destination.target, receipt }
  } catch (error) {
    if (error.code === 'EEXIST' && !locked) throw new Error('同一接收任务正在运行或留有未清理的锁')
    if (error instanceof RemoteFault && error.status === 410) {
      throw new RemoteFault(410, error.code, '授权已失效，待接收的材料或新回执无法继续提交', error.details)
    }
    throw error
  } finally {
    if (locked) await unlink(lock)
  }
}
