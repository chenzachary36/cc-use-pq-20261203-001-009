import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { badInput } from '../fault.js'
import { distinct, id, list, object, text } from '../contract.js'

function checkFile(stat) {
  badInput(stat.isFile() && stat.size > 0n && stat.size <= 268435456n, '材料须为有效的常规文件')
  return stat
}

function signature(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

export class SourceFile {
  #path
  #expected

  constructor(path) {
    this.#path = path
  }

  async #scan(operation) {
    const handle = await open(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = checkFile(await handle.stat({ bigint: true }))
      if (this.#expected !== undefined) {
        badInput(signature(before) === this.#expected, '待提交材料在读取前已发生变化')
      }
      const value = await operation(handle, Number(before.size))
      const after = await handle.stat({ bigint: true })
      badInput(signature(before) === signature(after), '待提交材料在读取时发生变化')
      this.#expected = signature(after)
      return value
    } finally {
      await handle.close()
    }
  }

  inspect() {
    return this.#scan(async (handle, size) => {
      const hash = createHash('sha256')
      const buffer = Buffer.alloc(Math.min(size, 128 * 1024))
      let position = 0
      while (position < size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
        badInput(bytesRead > 0, '待提交材料在计算摘要时提前结束')
        hash.update(buffer.subarray(0, bytesRead))
        position += bytesRead
      }
      return { bytes: size, sha256: hash.digest('hex') }
    })
  }

  readChunk(start, end) {
    return this.#scan(async (handle, size) => {
      badInput(start >= 0 && start < end && end <= size, '续传位置超出本地材料范围')
      const buffer = Buffer.alloc(end - start)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset)
        badInput(bytesRead > 0, '待提交材料在读取分片时提前结束')
        offset += bytesRead
      }
      return buffer
    })
  }
}

export async function prepareBundle(input, path) {
  object(input, ['requestId', 'title', 'items'], '本地提交清单')
  const root = dirname(resolve(path))
  const sources = new Map()
  const totalLimit = 256 * 1024 * 1024
  const declarations = list(input.items, '提交材料', 3, 24)
  let total = 0
  const items = []
  for (const entry of declarations) {
    object(entry, ['id', 'kind', 'label', 'visibility', 'mediaType', 'path'], '待提交材料')
    const { path: filename, ...declaration } = entry
    const itemId = id(entry.id, '材料编号')
    distinct([...sources.keys(), itemId], '材料编号')
    const file = new SourceFile(resolve(root, text(filename, '本地材料路径', 4096)))
    const measured = await file.inspect()
    total += measured.bytes
    badInput(total <= totalLimit, '提交材料总量超出协议上限')
    sources.set(itemId, file)
    items.push({ ...declaration, ...measured })
  }
  return { manifest: { requestId: input.requestId, title: input.title, items }, sources }
}
