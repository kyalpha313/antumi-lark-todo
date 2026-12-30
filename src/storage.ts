import { createHash } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout } from 'node:timers/promises'
import { PluginError, type PluginCallFields } from '@antumi/plugin-sdk'
import { readPreferences } from './preferences.js'

type LocalContext = Pick<PluginCallFields, 'dataDir' | 'signal'>
type Value = null | boolean | number | string | Value[] | { [key: string]: Value }

const SCHEMA = 1
const versionOf = (db: DatabaseSync) => Number(db.prepare('PRAGMA user_version').get()!.user_version)
const hasSchema = (db: DatabaseSync) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get())
const present = (file: string) => Boolean(statSync(file, { throwIfNoEntry: false }))

const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const integer = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
const lists = (value: unknown) => Array.isArray(value) && value.every((list) => record(list) && text(list.id) &&
  typeof list.name === 'string' && (list.path === null || typeof list.path === 'string') &&
  Array.isArray(list.groups) && list.groups.every((group) => record(group) && text(group.id) && typeof group.name === 'string'))

function validCandidateRecord(key: string, value: unknown): boolean {
  if (key === 'v4:active' || key === 'v4:migration:todo-flow-imported') return text(value)
  if (key.startsWith('v4:account:')) {
    if (!record(value) || !record(value.prefs)) return false
    return text(value.profile) && key === 'v4:account:' + encodeURIComponent(value.profile) &&
      integer(value.revision) && lists(value.lists) && (value.sessionField === undefined || typeof value.sessionField === 'string') &&
      !readPreferences(value.prefs).invalid.length
  }
  if (key.startsWith('v4:catalog:')) return lists(value)
  if (key.startsWith('v4:conversation:')) return record(value) && text(value.profile)
  const scoped = /^v4:profile:[^:]+:([^:]+)(?::|$)/.exec(key)?.[1]
  switch (scoped) {
    case 'ignored': return record(value) && Object.values(value).every((item) => record(item) && text(item.undo) && typeof item.title === 'string')
    case 'link': return record(value) && text(value.id) && ['进行中', '待验收', '已完成', '已释放'].includes(String(value.stage)) && integer(value.updated)
    case 'pending': return record(value) && text(value.path) && text(value.field) && typeof value.title === 'string' &&
      text(value.agent) && text(value.expected) && text(value.people) && (value.id === undefined || text(value.id)) &&
      ['start', 'notify', 'number', 'note', 'creating', 'createdHere'].every((flag) => value[flag] === undefined || typeof value[flag] === 'boolean')
    case 'start': return record(value) && text(value.id) && typeof value.text === 'string' &&
      (value.state === 'ready' || value.state === 'unknown' || value.state === 'rejected')
    case 'bind': return record(value) && text(value.id) && text(value.list) && text(value.snapshot)
    case 'bind-write': return text(value) || record(value) && text(value.id) && text(value.field) && text(value.snapshot)
    case 'release': return text(value)
    default: return true // Cache and extension keys retain their original bytes if they contain JSON.
  }
}

function stateColumns(db: DatabaseSync, stable: boolean) {
  const columns = db.prepare("PRAGMA table_xinfo('state')").all()
  const key = columns.find((column) => column.name === 'key')
  const value = columns.find((column) => column.name === 'value')
  return Boolean(columns.length === 2 && key && value && key.pk === 1 && value.pk === 0 && key.hidden === 0 && value.hidden === 0 &&
    String(key.type).toUpperCase() === 'TEXT' && (stable ? String(value.type).toUpperCase() === 'TEXT' && value.notnull === 1 :
      ['', 'TEXT'].includes(String(value.type).toUpperCase())) &&
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE tbl_name = 'state' AND type = 'trigger'").get())
}

export function storage({ dataDir }: Pick<LocalContext, 'dataDir'>) {
  const file = path.join(dataDir, 'lark-todo.sqlite')
  const candidate = path.join(dataDir, 'todo-0.4.sqlite')

  function version(db: DatabaseSync) {
    const current = versionOf(db)
    if (current !== 0 && current !== SCHEMA || current === 0 && hasSchema(db)) {
      throw new PluginError(`无法打开 lark-todo.sqlite：不支持此数据格式（schema ${current}）。请使用写入此库的插件版本。`)
    }
    if (current === SCHEMA && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'state'").get()) {
      throw new PluginError('无法打开 lark-todo.sqlite：缺少状态表。请从备份恢复。')
    }
    if (current === SCHEMA && !stateColumns(db, true)) throw new PluginError('无法打开 lark-todo.sqlite：状态表结构异常。请检查稳定库或从备份恢复。')
    return current
  }

  function copyCandidate(db: DatabaseSync) {
    if (!present(candidate)) return
    let previous: DatabaseSync | undefined
    try {
      previous = new DatabaseSync(candidate, { readOnly: true })
      previous.exec('PRAGMA busy_timeout = 2000; BEGIN')
      if (versionOf(previous) !== 0) throw new PluginError('候选数据库 todo-0.4.sqlite 版本不受支持，已保留原库。')
      if (!hasSchema(previous)) return
      if (!stateColumns(previous, false)) throw new Error('candidate schema')
      const insert = db.prepare('INSERT INTO state (key, value) VALUES (?, ?)')
      for (const { key, value } of previous.prepare('SELECT key, value FROM state').iterate()) {
        if (!text(key) || typeof value !== 'string' || !validCandidateRecord(key, JSON.parse(value))) throw new Error('candidate record')
        insert.run(key, value)
      }
    } catch (error) {
      if (error instanceof PluginError) throw error
      throw new PluginError('候选数据库 todo-0.4.sqlite 含有无法迁移的表或记录。请从有效备份恢复或修复候选库，再重新打开插件。')
    } finally { previous?.close() }
  }

  function write<T>(action: (db: DatabaseSync) => T): T {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE')
      if (version(db) === 0) {
        db.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
        copyCandidate(db)
        db.exec(`PRAGMA user_version = ${SCHEMA}`)
      }
      const result = action(db)
      db.exec('COMMIT')
      return result
    } finally { db.close() } // An uncommitted initialization or write is rolled back.
  }

  function read<T>(action: (db: DatabaseSync) => T): T | undefined {
    if (present(file)) {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        db.exec('PRAGMA busy_timeout = 2000; BEGIN')
        if (version(db) === SCHEMA) return action(db)
      } catch (error) {
        // SQLite needs a writable connection to recover a hot rollback journal after process loss.
        if ((error as { errcode?: number }).errcode !== 776) throw error
      } finally { db.close() }
      // A racing or interrupted initializer may have left an empty file. Check again under the write lock.
    } else if (!present(candidate)) return undefined
    return write(action)
  }

  type Entries = ReadonlyArray<readonly [string, Value]>
  function updateMany(change: (get: (key: string) => Value | undefined) => Entries, remove: string[] = []) {
    write((db) => {
      const entries = change(key => {
        const found = db.prepare('SELECT value FROM state WHERE key = ?').get(key)
        return found ? JSON.parse(String(found.value)) as Value : undefined
      })
      const put = db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      for (const [key, value] of entries) put.run(key, JSON.stringify(value))
      if (remove.length) {
        const del = db.prepare('DELETE FROM state WHERE key = ?')
        for (const key of remove) del.run(key)
      }
    })
  }

  function setMany(entries: Entries, remove: string[] = []) { updateMany(() => entries, remove) }

  return {
    updateMany,
    get(key: string): Value | undefined {
      return read((db) => {
        const found = db.prepare('SELECT value FROM state WHERE key = ?').get(key)
        return found ? JSON.parse(String(found.value)) as Value : undefined
      })
    },
    set(key: string, value: Value): void { setMany([[key, value]]) },
    setMany,
    update(key: string, change: (previous: Value | undefined) => Value,
      retention?: { prefix: string; since: number; limit: number }): Value {
      return write((db) => {
        const found = db.prepare('SELECT value FROM state WHERE key = ?').get(key)
        const value = change(found ? JSON.parse(String(found.value)) as Value : undefined)
        db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
          .run(key, JSON.stringify(value))
        if (retention) {
          const { prefix, since, limit } = retention
          db.prepare(`DELETE FROM state WHERE substr(key, 1, ?) = ? AND key NOT IN (
            SELECT key FROM state WHERE substr(key, 1, ?) = ? AND json_extract(value, '$.at') >= ?
            ORDER BY json_extract(value, '$.at') DESC, json_extract(value, '$.order') DESC LIMIT ?
          )`).run(prefix.length, prefix, prefix.length, prefix, since, limit)
        }
        return value
      })
    },
    delete(key: string): void { write((db) => db.prepare('DELETE FROM state WHERE key = ?').run(key)) },
    keys(prefix = ''): string[] {
      return read((db) => db.prepare('SELECT key FROM state WHERE substr(key, 1, ?) = ? ORDER BY key').all(prefix.length, prefix).map((item) => String(item.key))) ?? []
    }
  }
}

// Antumi 为每次插件调用启动一个进程。独立锁库允许业务库实时提交重试记录，进程退出时 SQLite 自动释放锁。
export async function serial<T>({ dataDir, signal }: LocalContext, key: string, action: () => Promise<T>, wait = true): Promise<T> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const name = createHash('sha256').update(key).digest('hex')
  const db = new DatabaseSync(path.join(dataDir, `lock-${name}.sqlite`))
  let held = false
  try {
    for (;;) {
      signal.throwIfAborted()
      try {
        db.exec('BEGIN IMMEDIATE')
        held = true
        break
      } catch (error) {
        const code = (error as { errcode?: number }).errcode
        if (code !== 5 && code !== 6) throw error
        if (!wait) throw new PluginError('正在刷新此账号的清单，请稍后重试')
      }
      await setTimeout(50, undefined, { signal })
    }
    return await action()
  } finally {
    try { if (held) db.exec('ROLLBACK') } finally { db.close() }
  }
}
