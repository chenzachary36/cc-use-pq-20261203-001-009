import { DatabaseSync } from 'node:sqlite'
import { schema } from './schema.js'
import { Fault, integrity } from '../fault.js'

export class Store {
  #connection
  #statements = new Map()

  constructor(path) {
    this.#connection = new DatabaseSync(path)
    try {
      this.#connection.exec('PRAGMA busy_timeout = 2500')
      this.#connection.exec('PRAGMA foreign_keys = ON')
      this.write(() => {
        const { user_version: version } = this.#connection.prepare('PRAGMA user_version').get()
        const { application_id: application } = this.#connection.prepare('PRAGMA application_id').get()
        if (version === 0 && application === 0) {
          const existing = this.#connection.prepare(
            "SELECT count(*) AS total FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()
          integrity(!existing.total, '数据库文件中存在未知内容')
          this.#connection.exec(schema)
        } else {
          integrity(version === 1 && application === 1196574035, '数据库格式版本不受支持')
        }
      })
      this.#connection.exec('PRAGMA journal_mode = WAL')
      this.#connection.exec('PRAGMA synchronous = FULL')
      const result = this.#connection.prepare('PRAGMA quick_check(1)').get()
      integrity(result.quick_check === 'ok', '数据库完整性检查失败')
      const invalid = this.#connection.prepare('PRAGMA foreign_key_check').get()
      integrity(!invalid, '数据库关系完整性检查失败')
    } catch (error) {
      this.#connection.close()
      throw sqliteFault(error)
    }
  }

  #statement(sql) {
    if (!this.#statements.has(sql)) this.#statements.set(sql, this.#connection.prepare(sql))
    return this.#statements.get(sql)
  }

  get(sql, ...params) { return this.#statement(sql).get(...params) }
  all(sql, ...params) { return this.#statement(sql).all(...params) }
  iterate(sql, ...params) { return this.#statement(sql).iterate(...params) }
  run(sql, ...params) { return this.#statement(sql).run(...params) }

  #transaction(begin, action) {
    let started = false
    try {
      this.#connection.exec(begin)
      started = true
      const result = action()
      this.#connection.exec('COMMIT')
      return result
    } catch (error) {
      if (started) {
        try {
          this.#connection.exec('ROLLBACK')
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], '事务回滚失败')
        }
      }
      throw sqliteFault(error)
    }
  }

  read(action) { return this.#transaction('BEGIN', action) }
  write(action) { return this.#transaction('BEGIN IMMEDIATE', action) }

  close() {
    this.#statements.clear()
    this.#connection.close()
  }
}

function sqliteFault(error) {
  if (error.code !== 'ERR_SQLITE_ERROR') return error
  if ((error.errcode & 255) === 5 || (error.errcode & 255) === 6) {
    return new Fault(503, 'store_busy', '暂时无法保存业务记录，请稍后重试')
  }
  return error
}
