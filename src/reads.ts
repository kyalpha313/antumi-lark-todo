import { WindowEnd } from './read-window.js'
import { PluginError } from '@antumi/plugin-sdk'
import { authFailure, RevokedList } from './list-batch.js'
import { changes, projectRows } from './board-changes.js'
import { savedAccount, scope, type Context } from './config.js'
import { LimitError, isLimit } from './rate.js'
import { serial, storage } from './storage.js'
import type { Task } from './todos.js'
import { displayEvidence, generationKey, viewScope } from './view-evidence.js'
import type { Account, Board, Family, Mode, Row } from './row.js'

export { invalidateViews } from './view-evidence.js'

export function listError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /接近插件时限|timeout|timed out|飞书没有及时响应/i.test(message)
    ? '列表同步超时，部分任务还未核实。请稍后刷新。' : message
}
const VIEW_TTL = 2500
export const VIEW_CHANGED = '待办范围已变化，请重新读取'
export const boardKey = (profile: string, mode: Mode) => scope(profile) + 'read-board:' + mode
type IgnoredSamples = { started: number; tasks: Record<string, ReturnType<typeof displayEvidence>> }
type Snapshot = { ignored?: IgnoredSamples; scope: string; at: number; board: Board; observed?: number; members?: Row[]; generation?: number; field?: string }

export function saveSnapshot(context: Context, account: Account, mode: Mode, board: Board, observed: number, members?: Row[], families?: Record<string, Family>,
  signature = viewScope(context, account), ignored?: IgnoredSamples) {
  const local = storage(context)
  if (signature !== viewScope(context, account)) throw new PluginError(VIEW_CHANGED)
  const key = boardKey(account.profile, mode)
  const at = Date.now()
  const record: Snapshot = { ignored, scope: signature, at, observed, field: account.sessionField,
    generation: Number(local.get(generationKey(account.profile)) ?? 0), board: { ...board, scope: signature }, ...(members && members.length !== board.rows.length ? { members } : {}) }
  if (mode === 'open' && board.familyRevision) {
    local.setMany([[key, record], [familySeedKey(account.profile), { scope: signature, at, revision: board.familyRevision, ready: families ?? {} }]])
  } else local.set(key, record)
  local.delete(key + ':progress')
  local.delete(key + ':failure')
}

// Ignore flags are local. Keep only the display fields already seen in a
// complete list, without fetching ignored details or exposing them as rows.
export function ignoredSamples(context: Context, account: Account) {
  const local = storage(context)
  const signature = viewScope(context, account)
  const read = (mode: Mode) => {
    const value = local.get(boardKey(account.profile, mode)) as Snapshot | undefined
    if (value?.scope === signature && !value.board.partial && value.board.syncedAt) return value
  }
  const open = read('open')
  const done = read('done')
  const through = Math.max(open?.observed ?? 0, done?.observed ?? 0)
  function sample(guid: string): { task: Task; at: number; order: number } | undefined {
    // A newer open pass invalidates the previous done pass. If a task
    // crossed modes during a round, resolve the contradiction by GUID.
    const active = open?.ignored?.tasks[guid]
    const finished = (done?.observed ?? 0) >= (open?.observed ?? 0) && done?.ignored?.tasks[guid]
    if (!!active === !!finished) return
    const source = active ? open : done
    const item = source?.ignored?.tasks[guid]
    if (!item || source?.field !== account.sessionField || !source.ignored) return
    return { task: { ...item, description: '', descriptionKnown: false, assignees: [] },
      at: source.ignored.started, order: source.observed ?? 0 }
  }
  return { through, sample }
}

function materialize(context: Context, account: Account, mode: Mode, saved: Snapshot) {
  const board = projectRows(context, account, mode, saved.board, saved.observed ?? 0, saved.members)
  const lists = account.lists.map(list => {
    const old = board.lists.find(previous => previous.id === list.id)
    return old ? { ...list, groups: old.groups } : list
  })
  const rows = board.rows.map(row => {
    const fieldChanged = saved.field !== undefined && saved.field !== account.sessionField
    const id = row.location?.list
    const numberChanged = board.lists.find(list => list.id === id)?.numberField !== lists.find(list => list.id === id)?.numberField
    if (row.prepareField && id) {
      const ready = storage(context).get(scope(account.profile) + 'field-ready:' + id) as
        { field: string; scope: string; order: number } | undefined
      if (ready?.scope === saved.scope && ready.field === account.sessionField && ready.order > (row.observed ?? 0))
        return { ...row, prepareField: false, verified: false, claimExact: false }
    }
    if (fieldChanged) return { ...row, statusDelayed: undefined, stage: row.completedAt ? '已完成' as const : '待核实' as const,
      claimOwner: undefined, claimExact: false, verified: false, conversation: null, number: null }
    return numberChanged ? { ...row, number: null } : row
  })
  return { ...board, rows, lists }
}
type ReadFailure = { scope: string; at: number; source: string; retryAt?: number }
type FamilySnapshot = { scope: string; at: number; revision?: number; ready: Record<string, Family> }
const familySeedKey = (profile: string) => scope(profile) + 'read-children'

function priorBoard(context: Context, account: Account, mode: Mode): Snapshot | undefined {
  const local = storage(context)
  const old = local.get(scope(account.profile) + 'view:' + mode) as
    { at: number; revision: number; generation: number; board: Board } | undefined
  if (local.get(scope(account.profile) + 'access-epoch') || account.profileIdentity || !old?.board || old.board.profile !== account.profile || old.revision !== account.revision ||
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
    if (usable) return { ...materialize(context, account, mode, usable), stale: { message, retryAt } }
    if (retryAt && retryAt > Date.now()) return { profile: account.profile, scope: signature, lists: account.lists, rows: [],
      recent: account.prefs.recent, zone: account.prefs.zone, partial: true, stale: { message, retryAt } }
  }
  return usable ? materialize(context, account, mode, usable) : null
}

// Index once per read. A matching snapshot supplies display data only, never
// an owner proof for a mutation. Later local edits and removals take priority.
export function previousStatuses(context: Context, account: Account) {
  const signature = viewScope(context, account)
  const local = storage(context)
  const rows = new Map<string, Row>()
  for (const mode of ['open', 'done'] as const) {
    const snapshot = local.get(boardKey(account.profile, mode)) as Snapshot | undefined
    if (snapshot?.scope !== signature || snapshot.field !== account.sessionField) continue
    for (const item of snapshot.members ?? snapshot.board.rows) {
      const prior = rows.get(item.guid)
      if (!prior || (item.observed ?? 0) > (prior.observed ?? 0)) rows.set(item.guid, item)
    }
  }
  for (const [guid, change] of Object.entries(changes(context, account))) {
    const prior = rows.get(guid)
    if (!prior || change.order <= (prior.observed ?? 0)) continue
    if (change.row) rows.set(guid, change.row)
    else rows.delete(guid)
  }
  return rows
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
      const row = (snapshot.members ?? snapshot.board.rows).find((item) => item.guid === guid)
      if (row && (row.observed ?? 0) > (latest?.observed ?? 0)) latest = row
    }
  }
  return latest
}

export async function assertView(context: Context, account: Account, signature: string) {
  context.signal.throwIfAborted()
  const current = await savedAccount(context, account.profile) ?? account
  if (current.revision !== account.revision || viewScope(context, current) !== signature) throw new PluginError(VIEW_CHANGED)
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
) => Promise<{ board: Board; families?: Record<string, Family>; members?: Row[]; observed?: number }>, refresh = false, token?: string): Promise<Board> {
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
    const recent = previous?.scope === signature && previous.generation === Number(local.get(generationKey(profile)) ?? 0) && Date.now() - previous.at < VIEW_TTL
    if (token && (previous?.scope !== signature || previous.board.nextBatch !== token)) {
      if (previous?.scope === signature) return materialize(context, account, mode, previous)
      throw new PluginError(VIEW_CHANGED)
    }
    if (!token && recent && (!refresh || previous.at !== entered?.at)) return materialize(context, account, mode, previous)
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
      const { board, families, members, observed } = await load(publish)
      await assertView(context, account, signature)
      const at = Date.now()
      const syncedAt = board.partial || board.warning?.retryAt ? (previous?.scope === signature ? previous.board.syncedAt : undefined) : at
      const familyRevision = board.familyRevision ?? (previous?.scope === signature ? previous.board.familyRevision : undefined)
      const finished = { ...board, scope: signature, ...(syncedAt ? { syncedAt } : {}), ...(familyRevision ? { familyRevision } : {}) }
      saveSnapshot(context, account, mode, finished, observed ?? 0, members, families, signature)
      return projectRows(context, account, mode, finished, observed ?? 0, members)
    } catch (error) {
      const current = await savedAccount(context, profile) ?? account
      if (current.revision !== account.revision || viewScope(context, current) !== signature) throw new PluginError(VIEW_CHANGED)
      if (error instanceof RevokedList || authFailure(error)) throw error
      if (error instanceof WindowEnd && account.legacySource && previous?.scope === signature) {
        // A legacy account cannot run scheduled sync before import. Keep the last
        // completed read and its timestamp rather than marking a new one complete.
        return { ...materialize(context, current, mode, previous),
          stale: { message: '显示上次读取的任务，确认导入旧版设置后将继续同步。' } }
      }
      const message = listError(error)
      const retryAt = isLimit(error) ? error.retryAt : undefined
      const progress = local.get(key + ':progress') as Snapshot | undefined
      local.set(key + ':failure', { scope: signature, at: Date.now(), source: isLimit(error) ? error.source : message, ...(retryAt ? { retryAt } : {}) })
      const usable = (previous?.scope === signature ? previous : undefined) ??
        (progress?.scope === signature ? progress : undefined) ?? priorBoard(context, current, mode)
      if (!usable) throw error
      return fallback(context, current, mode, materialize(context, current, mode, usable), message, retryAt)
    }
  })
}

// A branch read while its child was ignored has no row for that child.
// Reapply newer confirmed changes before counting or drawing the cached branch.
function projectFamily(context: Context, account: Account, guid: string, family: Family, observed: number) {
  const rows = new Map(family.rows.map(row => [row.guid, row]))
  const flags = storage(context).get(scope(account.profile) + 'ignored') as Record<string, unknown> | undefined
  for (const [id, change] of Object.entries(changes(context, account))) {
    if (change.order <= observed) continue
    if (change.row?.parent === guid) rows.set(id, change.row)
    else rows.delete(id)
  }
  for (const id of rows.keys()) if (flags?.[id]) rows.delete(id)
  const items = [...rows.values()]
  const done = (list: Row[]) => list.filter(item => item.completedAt).length
  return { ...family, rows: items, total: family.total + items.length - family.rows.length,
    done: family.done + done(items) - done(family.rows) }
}

export function familySnapshot(context: Context, account: Account, guid: string) {
  const signature = viewScope(context, account)
  const local = storage(context)
  const stored = local.get(scope(account.profile) + 'read-family:' + guid) as { scope: string; observed: number; family: Family } | undefined
  const seed = local.get(familySeedKey(account.profile)) as FamilySnapshot | undefined
  if (seed?.scope === signature && (seed.revision ?? 0) > (stored?.observed ?? 0)) {
    const ready = seed.ready[guid]
    return ready && projectFamily(context, account, guid, ready, seed.revision ?? 0)
  }
  if (stored?.scope === signature) return projectFamily(context, account, guid, stored.family, stored.observed)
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
      if (ready) return projectFamily(context, account, guid, ready, revision)
    }
    if (previous?.family.complete && previous.revision === revision && Date.now() - previous.at < VIEW_TTL &&
        (!refresh || entered?.observed !== previous.observed)) return projectFamily(context, account, guid, previous.family, previous.observed)
    const { family, observed } = await load()
    await assertView(context, account, signature)
    // An incomplete query cannot be reused, but its order still supersedes an older seed.
    local.set(key, { at: Date.now(), scope: signature, revision, observed, family })
    return projectFamily(context, account, guid, family, observed)
  })
}
