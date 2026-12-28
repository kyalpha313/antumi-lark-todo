import { randomUUID } from 'node:crypto'
import { savedAccount, scope, type Context } from './config.js'
import { LimitError, isLimit } from './rate.js'
import { serial, storage } from './storage.js'
import type { Account, Board, Family } from './row.js'

type Snapshot = { run?: string; at: number; revision: number; generation: number; board: Board }
const keyFor = (profile: string) => `${scope(profile)}view-generation`
export function invalidateViews(context: Context, profile: string): void {
  const local = storage(context)
  local.set(keyFor(profile), Number(local.get(keyFor(profile)) ?? 0) + 1)
}

export async function boardRead(context: Context, account: Account, mode: string, load: () => Promise<Board>, refresh = false): Promise<Board> {
  const { profile, revision } = account
  const key = scope(profile) + 'view:' + mode
  const started = Date.now()
  const enteredSnapshot = storage(context).get(key) as Snapshot | undefined
  const enteredWith = storage(context).get(key + ':failure') as { retryAt?: number } | undefined
  return serial(context, key, async () => {
    const local = storage(context)
    const generation = Number(local.get(keyFor(profile)) ?? 0)
    const previous = local.get(key) as Snapshot | undefined
    if (previous?.revision === revision && previous.generation === generation && previous.board.recent === account.prefs.recent &&
        previous.board.zone === account.prefs.zone && (!refresh || previous.run !== enteredSnapshot?.run) && Date.now() - previous.at < 2500) return previous.board
    try {
      const failed = local.get(key + ':failure') as { revision: number; generation: number; at: number; source: string; retryAt: number } | undefined
      if (failed?.revision === revision && failed.generation === generation && (failed.at > started || failed.retryAt !== enteredWith?.retryAt) && failed.retryAt > Date.now())
        throw new LimitError(failed.source, undefined, failed.retryAt)
      const board = await load()
      if (generation === Number(local.get(keyFor(profile)) ?? 0)) local.set(key, { run: randomUUID(), at: Date.now(), revision, generation, board })
      return board
    } catch (error) {
      if (isLimit(error) && error.retryAt) local.set(key + ':failure', { revision, generation, at: Date.now(), source: error.source, retryAt: error.retryAt })
      if (!previous) throw error
      const message = error instanceof Error ? error.message : String(error)
      const { lists, prefs, revision: latestRevision } = await savedAccount(context, profile) ?? account
      const flags = (local.get(scope(profile) + 'ignored') ?? {}) as Record<string, unknown>
      const visible = new Set(lists.filter((list) => !list.hidden && !list.missing).map(({ id }) => id))
      const rows = previous.board.rows.flatMap((row) => {
        if (mode === 'ignored') return flags[row.guid] ? [row] : []
        if (flags[row.guid] || (mode === 'done' && (row.completedAt ?? 0) < Date.now() - prefs.recent * 86_400_000)) return []
        const where = row.where.filter(({ list }) => visible.has(list))
        const location = row.location && visible.has(row.location.list) ? row.location : where[0] ?? null
        return location || (previous.revision === latestRevision && !row.where.length && !row.location) ? [{ ...row, where, location }] : []
      })
      return { ...previous.board, lists, rows, recent: prefs.recent, zone: prefs.zone,
        stale: { message, ...(isLimit(error) && error.retryAt ? { retryAt: error.retryAt } : {}) } }
    }
  })
}

export async function familyRead(context: Context, profile: string, guid: string, revision: number, load: () => Promise<Family>, refresh = false): Promise<Family> {
  const key = `${scope(profile)}family:${guid}`
  return serial(context, key, async () => {
    const local = storage(context)
    const generation = Number(local.get(keyFor(profile)) ?? 0)
    const previous = local.get(key) as { at: number; revision: number; generation: number; family: Family } | undefined
    if (!refresh && previous?.revision === revision && previous.generation === generation && Date.now() - previous.at < 2500) return previous.family
    const family = await load()
    if (generation === Number(local.get(keyFor(profile)) ?? 0)) local.set(key, { at: Date.now(), revision, generation, family })
    return family
  })
}
