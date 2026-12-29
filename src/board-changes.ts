import { PluginError } from '@antumi/plugin-sdk'
import { DAY, scope, type Context } from './config.js'
import type { Account, Board, Mode, Row } from './row.js'
import { storage } from './storage.js'
import { viewScope } from './view-evidence.js'

type Change = { order: number; row: Row | null }
type Journal = { scope: string; entries: Record<string, Change> }
const key = (account: Account) => scope(account.profile) + 'board-changes'

export function changes(context: Context, account: Account) {
  const journal = storage(context).get(key(account)) as Journal | undefined
  return journal?.scope === viewScope(context, account) ? journal.entries : {}
}

// Keep the revision and the confirmed row (or a removal) in the same SQLite update.
// A writer can finish between any two pages, including between the two modes.
export function saveRows(context: Context, account: Account, signature: string, rows: Record<string, Change>,
  restore?: { flags: Record<string, { undo: string; title: string }> }) {
  const local = storage(context)
  const prefix = scope(account.profile)
  const epoch = local.get(prefix + 'access-epoch')
  if (viewScope(context, account) !== signature) {
    if (restore) throw new PluginError('待办范围已变化，请重新读取')
    return
  }
  if (!restore && !Object.keys(rows).length) return
  local.updateMany(get => {
    const prior = get(key(account)) as Journal | undefined
    const entries = prior?.scope === signature ? prior.entries : {}
    if (restore) {
      if (get('v4:active') !== account.profile || get(prefix + 'access-epoch') !== epoch || get(prefix + 'sync-paused'))
        throw new PluginError('待办范围已变化，请重新读取')
      // A batch that starts while the selection is being checked must
      // observe either the old flags or the committed replacement rows.
      const order = Number(get(prefix + 'view-order') ?? 0) + 1
      for (const [guid, change] of Object.entries(rows))
        entries[guid] = { order, row: change.row && { ...change.row, observed: order } }
      return [[prefix + 'view-order', order], [prefix + 'ignored', restore.flags], [key(account), { scope: signature, entries }]]
    }
    for (const [guid, change] of Object.entries(rows))
      if ((entries[guid]?.order ?? 0) < change.order) entries[guid] = change
    return [[key(account), { scope: signature, entries }]]
  })
}

export function compactChanges(context: Context, account: Account, through: number) {
  const signature = viewScope(context, account)
  storage(context).update(key(account), value => {
    const journal = value as Journal | undefined
    if (!journal || journal.scope !== signature) return value ?? null
    for (const [guid, change] of Object.entries(journal.entries))
      if (change.order <= through) delete journal.entries[guid]
    return journal
  })
}

export function projectRows(context: Context, account: Account, mode: Mode, board: Board, observed: number, members = board.rows) {
  if (mode === 'ignored') return board
  const records = new Map(members.map(row => [row.guid, row]))
  const flags = storage(context).get(scope(account.profile) + 'ignored') as Record<string, unknown> | undefined
  const cutoff = Date.now() - account.prefs.recent * DAY
  const visible = new Set(account.lists.filter(list => !list.hidden && !list.missing).map(list => list.id))
  for (const [guid, change] of Object.entries(changes(context, account))) {
    if (change.order <= observed) continue
    if (change.row) records.set(guid, change.row)
    else records.delete(guid)
  }
  for (const [guid, row] of records) {
    if (flags?.[guid] || (mode === 'open' ? row.completedAt : (row.completedAt ?? 0) < cutoff)) {
      records.delete(guid)
      continue
    }
    const where = row.where.filter(at => visible.has(at.list))
    const location = row.location && visible.has(row.location.list) ? row.location : where[0] ?? null
    if (!location && (row.where.length || row.location)) records.delete(guid)
    else if (location !== row.location || where.length !== row.where.length)
      records.set(guid, { ...row, where, location, groupKnown: false, number: null })
  }
  const rows = [...records.values()].filter(row => mode === 'done' || !row.parent || !records.has(row.parent))
  if (mode === 'done') rows.sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))
  return { ...board, rows, recent: account.prefs.recent, zone: account.prefs.zone }
}
