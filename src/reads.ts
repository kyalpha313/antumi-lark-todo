import { PluginError } from '@antumi/plugin-sdk'
import { savedAccount, scope, type Context } from './config.js'
import { LimitError, isLimit } from './rate.js'
import { serial, storage } from './storage.js'
import { generationKey, viewScope } from './view-evidence.js'
import type { Account, Board, Family, Mode, Row } from './row.js'

export { invalidateViews } from './view-evidence.js'

export function listError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /接近插件时限|timeout|timed out|飞书没有及时响应/i.test(message)
    ? '列表同步超时，部分任务还未核实。请稍后刷新。' : message
}
const VIEW_TTL = 2500
export const VIEW_CHANGED = '待办范围已变化，请重新读取'
const boardKey = (profile: string, mode: Mode) => scope(profile) + 'read-board:' + mode
type Snapshot = { scope: string; at: number; board: Board }
type ReadFailure = { scope: string; at: number; source: string; retryAt?: number }
type FamilySnapshot = { scope: string; at: number; revision?: number; ready: Record<string, Family> }
const familySeedKey = (profile: string) => scope(profile) + 'read-children'

function priorBoard(context: Context, account: Account, mode: Mode): Snapshot | undefined {
  const local = storage(context)
  const old = local.get(scope(account.profile) + 'view:' + mode) as
    { at: number; revision: number; generation: number; board: Board } | undefined
  if (!old?.board || old.board.profile !== account.profile || old.revision !== account.revision ||
      old.generation !== Number(local.get(generationKey(account.profile)) ?? 0) || account.legacySource ||
      old.board.recent !== account.prefs.recent || old.board.zone !== account.prefs.zone) return
  const signature = viewScope(context, account)
  const rows = old.board.rows.map((row) => ({
    ...row, groupKnown: false, verified: false, ...(row.stage === '待领取' ? { stage: '待核实' as const, claimOwner: undefined } : {})
  }))
  return { at: old.at, scope: signature, board: { ...old.board, rows, scope: signature, syncedAt: old.at } }
}

export function boardSnapshot(context: Context, account: Account, mode: Mode): Board | null {
  const local = storage(context)
  const key = boardKey(account.profile, mode)
  const signature = viewScope(context, account)
  const snapshot = local.get(key) as Snapshot | undefined
  const progress = local.get(key + ':progress') as Snapshot | undefined
  const failure = local.get(key + ':failure') as ReadFailure | undefined
  const usable = snapshot?.scope === signature ? snapshot : progress?.scope === signature ? progress : priorBoard(context, account, mode)
  if (failure?.scope === signature && failure.at > (usable?.at ?? 0)) {
    const retryAt = failure.retryAt
    const message = retryAt ? new LimitError(failure.source, undefined, retryAt).message : listError(failure.source)
    if (usable) return { ...usable.board, stale: { message, retryAt } }
    if (retryAt && retryAt > Date.now()) return { profile: account.profile, scope: signature, lists: account.lists, rows: [],
      recent: account.prefs.recent, zone: account.prefs.zone, partial: true, stale: { message, retryAt } }
  }
  return usable?.board ?? null
}

export function latestBoardRow(context: Context, account: Account, guid: string): Row | undefined {
  const local = storage(context)
  const signature = viewScope(context, account)
  let latest: Row | undefined
  for (const mode of ['open', 'done'] as const) {
    const key = boardKey(account.profile, mode)
    for (const candidate of [key, key + ':progress']) {
      const snapshot = local.get(candidate) as Snapshot | undefined
      if (snapshot?.scope !== signature) continue
      const row = snapshot.board.rows.find((item) => item.guid === guid)
      if (row && (row.observed ?? 0) > (latest?.observed ?? 0)) latest = row
    }
  }
  return latest
}

export async function assertView(context: Context, account: Account, signature: string) {
  context.signal.throwIfAborted()
  const current = await savedAccount(context, account.profile) ?? account
  if (viewScope(context, current) !== signature) throw new PluginError(VIEW_CHANGED)
}

function fallback(context: Context, account: Account, mode: Mode, previous: Board, message: string, retryAt?: number): Board {
  const { profile, lists, prefs } = account
  const flags = (storage(context).get(scope(profile) + 'ignored') ?? {}) as Record<string, unknown>
  const visible = new Set(lists.filter((list) => !list.hidden && !list.missing).map(({ id }) => id))
  const signature = viewScope(context, account)
  const rows = previous.rows.flatMap((row) => {
    if (mode === 'ignored') return flags[row.guid] ? [row] : []
    if (flags[row.guid] || (mode === 'done' && (row.completedAt ?? 0) < Date.now() - prefs.recent * 86_400_000)) return []
    const where = row.where.filter(({ list }) => visible.has(list))
    const location = row.location && visible.has(row.location.list) ? row.location : where[0] ?? null
    if (!location && (signature !== previous.scope || row.where.length || row.location)) return []
    return [{ ...row, where, location, groupKnown: location?.list === row.location?.list && row.groupKnown }]
  })
  const sameScope = signature === previous.scope
  return { ...previous, profile, lists: sameScope ? previous.lists : lists, rows,
    scope: signature, recent: prefs.recent, zone: prefs.zone,
    partial: true, ...(sameScope ? {} : { syncedAt: undefined, familyRevision: undefined }), stale: { message, ...(retryAt ? { retryAt } : {}) } }
}

export async function boardRead(context: Context, account: Account, mode: Mode, load: (
  publish: (board: Board) => Promise<void>
) => Promise<{ board: Board; families?: Record<string, Family> }>, refresh = false, token?: string): Promise<Board> {
  const { profile } = account
  const key = boardKey(profile, mode)
  const local = storage(context)
  const signature = viewScope(context, account)
  const started = Date.now()
  const enteredFailure = local.get(key + ':failure') as ReadFailure | undefined
  const entered = local.get(key) as Snapshot | undefined
  return serial(context, key, async () => {
    await assertView(context, account, signature)
    const previous = local.get(key) as Snapshot | undefined
    const savedFailure = local.get(key + ':failure') as ReadFailure | undefined
    const recent = previous?.scope === signature && Date.now() - previous.at < VIEW_TTL
    if (token && (previous?.scope !== signature || previous.board.nextBatch !== token)) {
      if (previous?.scope === signature) return previous.board
      throw new PluginError(VIEW_CHANGED)
    }
    if (!token && recent && (!refresh || previous.at !== entered?.at)) return previous.board
    const publish = async (board: Board) => {
      await assertView(context, account, signature)
      local.set(key + ':progress', { scope: signature, at: Date.now(), board: { ...board, scope: signature, partial: true } })
    }
    try {
      if (savedFailure?.scope === signature && savedFailure.retryAt &&
          (savedFailure.at > started || savedFailure.retryAt !== enteredFailure?.retryAt) && savedFailure.retryAt > Date.now())
        throw new LimitError(savedFailure.source, undefined, savedFailure.retryAt)
      if (savedFailure?.scope === signature && savedFailure.at >= started && !savedFailure.retryAt)
        throw new PluginError(savedFailure.source)
      const { board, families } = await load(publish)
      await assertView(context, account, signature)
      const at = Date.now()
      const unresolved = board.rows.some(row => !row.ignored && (row.stage === '待核实' || !row.groupKnown))
      const syncedAt = board.warning || board.partial || unresolved ? (previous?.scope === signature ? previous.board.syncedAt : undefined) : at
      const familyRevision = board.familyRevision ?? (previous?.scope === signature ? previous.board.familyRevision : undefined)
      const finished = { ...board, scope: signature, ...(syncedAt ? { syncedAt } : {}), ...(familyRevision ? { familyRevision } : {}) }
      const record = { scope: signature, at, board: finished }
      if (mode === 'open' && board.familyRevision) {
        local.setMany([[key, record], [familySeedKey(profile), { scope: signature, at, revision: board.familyRevision, ready: families ?? {} }]])
      } else local.set(key, record)
      local.delete(key + ':progress')
      local.delete(key + ':failure')
      return finished
    } catch (error) {
      const current = await savedAccount(context, profile) ?? account
      if (viewScope(context, current) !== signature) throw new PluginError(VIEW_CHANGED)
      const message = listError(error)
      const retryAt = isLimit(error) ? error.retryAt : undefined
      const progress = local.get(key + ':progress') as Snapshot | undefined
      local.set(key + ':failure', { scope: signature, at: Date.now(), source: isLimit(error) ? error.source : message, ...(retryAt ? { retryAt } : {}) })
      const usable = (previous?.scope === signature ? previous : undefined) ??
        (progress?.scope === signature ? progress : undefined) ?? priorBoard(context, current, mode) ?? previous
      if (!usable) throw error
      return fallback(context, current, mode, usable.board, message, retryAt)
    }
  })
}

export async function familyRead(context: Context, account: Account, guid: string,
  load: () => Promise<{ family: Family; observed: number }>, refresh = false): Promise<Family> {
  const { profile } = account
  const key = scope(profile) + 'read-family:' + guid
  const local = storage(context)
  const signature = viewScope(context, account)
  type Entry = { at: number; scope: string; revision: number; observed: number; family: Family }
  const entered = local.get(key) as Entry | undefined
  return serial(context, key, async () => {
    await assertView(context, account, signature)
    const stored = local.get(key) as Entry | undefined
    const previous = stored?.scope === signature ? stored : undefined
    const seed = local.get(familySeedKey(profile)) as FamilySnapshot | undefined
    const revision = seed?.scope === signature ? seed.revision ?? 0 : 0
    if (!refresh && seed && revision > (previous?.observed ?? 0) && Date.now() - seed.at < 30_000) {
      const ready = seed.ready[guid]
      if (ready) return ready
    }
    if (previous?.family.complete && previous.revision === revision && Date.now() - previous.at < VIEW_TTL &&
        (!refresh || entered?.observed !== previous.observed)) return previous.family
    const { family, observed } = await load()
    await assertView(context, account, signature)
    // An incomplete query cannot be reused, but its order still supersedes an older seed.
    local.set(key, { at: Date.now(), scope: signature, revision, observed, family })
    return family
  })
}
