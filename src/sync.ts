import { readWindow, retryTime, WindowEnd, transient } from './read-window.js'
import { randomUUID } from 'node:crypto'
import { PluginError } from '@antumi/plugin-sdk'
import { BudgetError, deadlineOf } from './budget.js'
import { compactChanges } from './board-changes.js'
import { checkSaved, savedAccount, scope, type Context } from './config.js'
import type { Lark } from './lark.js'
import { authFailure, listBatch, RevokedList } from './list-batch.js'
import { profileGuard, type ProfileReader } from './profiles.js'
import { coolingOff, OperationGuardError, rateLimit, type Transport } from './rate.js'
import { boardKey, boardSnapshot, saveSnapshot, VIEW_CHANGED } from './reads.js'
import type { Account, Board, SyncInfo } from './row.js'
import { serial, storage } from './storage.js'
import { viewEvidence, viewScope } from './view-evidence.js'
import { work } from './work.js'

type State = {
  scope: string; failures: number; clicked?: number; completed?: number; transientFailure?: boolean; retryAt?: number; message?: string
  run?: { mode: 'open' | 'done'; token?: string; step: string; through?: number }
}
const key = (profile: string) => scope(profile) + 'sync'
const stateFor = (context: Context, account: Account): State => {
  const saved = storage(context).get(key(account.profile)) as State | undefined
  const signature = viewScope(context, account)
  return saved?.scope === signature ? saved : { scope: signature, failures: 0 }
}

export function syncInfo(context: Context, account: Account): SyncInfo {
  const state = stateFor(context, account)
  const local = storage(context)
  const paused = !!local.get(scope(account.profile) + 'sync-paused')
  const limited = coolingOff(context, account.profile)
  const retryAt = Math.max(state.retryAt ?? 0, limited?.retryAt ?? 0)
  return { pending: !!state.run || !!local.get(scope(account.profile) + 'sync-request'), failures: state.failures,
    ...(state.transientFailure && !limited && !paused && retryAt > Date.now() ? { canRefresh: true } : {}),
    error: paused || state.failures >= 3, ...(paused ? { paused, message: '档案授权已失效，请重新核对连接。' } :
      state.message ? { message: state.message } : {}), ...(retryAt > Date.now() ? { retryAt } : {}) }
}

export function pauseIfUnauthorized(context: Context, account: Account, signature: string, error: unknown) {
  if (account.legacySource || !authFailure(error)) return false
  return pauseSync(context, account, signature)
}

function pauseSync(context: Context, account: Account, signature: string) {
  const local = storage(context)
  const prefix = scope(account.profile)
  const epoch = local.get(prefix + 'access-epoch')
  if (signature !== viewScope(context, account)) return false
  let paused = false
  local.updateMany(get => {
    const saved = get('v4:account:' + encodeURIComponent(account.profile)) as Account | undefined
    if (saved?.revision !== account.revision || saved.profileIdentity !== account.profileIdentity ||
        get(prefix + 'access-epoch') !== epoch || get(prefix + 'sync-paused')) return []
    paused = true
    return [[prefix + 'access-epoch', randomUUID()], [prefix + 'sync-paused', true], [prefix + 'sync-request', false]]
  })
  return paused
}

// A list-level rejection is different from a denied detail. Keep the other
// lists available and require catalog discovery before trusting this list again.
export function revoke(context: Context, account: Account, list: string) {
  const local = storage(context)
  const modes = ['open', 'done'] as const
  const boards = modes.map(mode => boardSnapshot(context, account, mode))
  const next = { ...account, lists: account.lists.map(l => l.id === list ? { ...l, missing: true } : l) }
  const prefix = scope(account.profile)
  local.setMany([[prefix + 'access-epoch', randomUUID()], [prefix + 'sync-request', true],
    [prefix + 'revoked', next.lists.filter(l => l.missing).map(l => l.id)]])
  for (const [i, mode] of modes.entries()) {
    const board = boards[i]
    if (!board) continue
    const rows = board.rows.flatMap(row => {
      const where = row.where.filter(at => at.list !== list)
      const location = row.location && row.location.list !== list ? row.location : where[0]
      if (!location) return []
      return [{ ...row, where, location, children: null, ...(row.location?.list === list ? { groupKnown: false, number: null } : {}) }]
    })
    saveSnapshot(context, next, mode, { ...board, rows, lists: next.lists, partial: true, syncedAt: undefined,
      familyRevision: undefined, warning: { message: '清单访问范围已变化，请刷新清单与项目。' } }, 0)
  }
}

const expected = (error: unknown) => error instanceof BudgetError || error instanceof OperationGuardError ||
  /timeout|timed out|network|fetch failed|socket|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|offline|\b5\d\d\b|超时|网络|暂时|无法连接|未能连接|没有及时响应|分页|游标|page.?token|cursor|飞书未提供|飞书操作失败|本机没有找到 lark-cli/i.test(String(error))

// The host starts a separate process for each invocation. Only this short-lived
// sync lock is held over network I/O. Never wait for it behind an account write.
export async function syncActive(context: Context, lark: Lark, transport: Transport, profiles?: ProfileReader,
  request?: { profile: string; step?: string; initialize?: boolean }): Promise<string | undefined> {
  const local = storage(context)
  const profile = local.get('v4:active')
  if (typeof profile !== 'string' || request && request.profile !== profile) return
  const prefix = scope(profile)
  const entered = Date.now()
  const manual = request && !request.initialize
  try {
    return await serial(context, key(profile), async () => {
      const account = await savedAccount(context, profile)
      if (!account || local.get('v4:active') !== profile) return
      const state = stateFor(context, account)
      const current = () => local.get('v4:active') === profile && state.scope === viewScope(context, account) &&
        (local.get('v4:account:' + encodeURIComponent(profile)) as Account | undefined)?.revision === account.revision
      const guard = profileGuard(context, account, profiles, () => {
        checkSaved(context, account)
        if (!current()) throw new PluginError(VIEW_CHANGED)
      })
      const paused = !!local.get(prefix + 'sync-paused')
      if (paused && !account.profileIdentity && !request) return
      if (!account.profileIdentity && profiles) return
      const window = readWindow(lark, manual ? 2 : Infinity)
      let slice: ReturnType<typeof listBatch> | undefined
      try {
        // A bound identity can be checked locally even when the next round isn't due.
        await guard?.()
        if (paused) local.delete(prefix + 'sync-paused')
        if (coolingOff(context, profile) || ((state.retryAt ?? 0) > Date.now() && !(manual && state.transientFailure))) return
        if (manual) {
          if (request?.step || state.clicked && entered - state.clicked < 2500) return
          if (state.transientFailure) {
            delete state.retryAt
            delete state.message
            delete state.transientFailure
          }
          state.clicked = entered
          local.set(key(profile), state)
        }
        if (!state.run) {
          if (!local.get(prefix + 'sync-request') && state.completed &&
              (manual ? state.completed >= entered : Date.now() - state.completed < 15 * 60_000)) return
          state.run = { mode: 'open', step: randomUUID() }
          local.setMany([[key(profile), state], [prefix + 'sync-request', false]])
        }
        const service = work(context, account, window.read, transport, guard, true)
        const evidence = viewEvidence(context, account)
        while (state.run) {
          const { mode, token } = state.run
          slice = listBatch(context, account, mode, !!manual, token, evidence.begin, true, Math.min(18, window.left()))
          const result = await serial(context, boardKey(profile, mode),
            () => service.board(mode, async () => {}, !!manual, token, slice), false)
          await guard?.()
          const board: Board = result.board
          if (board.nextBatch) {
            state.run = { ...state.run, token: board.nextBatch, step: randomUUID() }
            if (slice.advanced) state.failures = 0
            delete state.message
            delete state.retryAt
            const { nextBatch: _, ...partial } = board
            const progress = { scope: state.scope, at: Date.now(), observed: slice.observed, field: account.sessionField,
              board: { ...partial, scope: state.scope } }
            local.setMany([[boardKey(profile, mode) + ':progress', progress], [key(profile), state]])
            return state.run.step
          }
          if (board.partial || board.warning?.retryAt) {
            // A completed page with unresolved membership cannot fix itself by replay.
            // A future pass must re-check that evidence instead of trusting a poisoned cursor.
            if (!board.warning?.retryAt) {
              delete state.run.token
              slice = undefined
            }
            throw coolingOff(context, profile) ?? new PluginError('分页范围仍待确认')
          }
          const at = Date.now()
          saveSnapshot(context, account, mode, { ...board, syncedAt: at }, slice.observed, result.members, result.families, state.scope, result.ignored)
          service.observeProgress(result.members ?? board.rows)
          slice.finish()
          state.failures = 0
          delete state.message
          delete state.retryAt
          if (mode === 'open') {
            state.run = { mode: 'done', step: randomUUID(), through: slice.observed }
            local.set(key(profile), state)
            if (!window.left() || deadlineOf(context) - at < 11_000) return state.run.step
          } else {
            compactChanges(context, account, state.run.through ?? 0)
            delete state.run
            state.completed = at
            local.set(key(profile), state)
          }
        }
      } catch (error) {
        if (!current()) return
        if (error instanceof RevokedList) { revoke(context, account, error.list); return }
        if (!context.signal.aborted && (authFailure(error) || error instanceof OperationGuardError && !/超时|未能刷新/.test(error.message))) {
          pauseSync(context, account, state.scope)
          return
        }
        const limit = coolingOff(context, profile) ?? rateLimit(error)
        if (error instanceof WindowEnd && slice && state.run && !limit) {
          state.run = { ...state.run, token: slice.checkpoint(), step: randomUUID() }
          local.set(key(profile), state)
          return
        }
        if (!limit && !transient(error) && !expected(error) && !context.signal.aborted) throw error
        const retryAt = retryTime(limit ?? error, state.failures)
        if (slice && state.run) state.run = { ...state.run, token: slice.checkpoint(retryAt), step: randomUUID() }
        state.failures = slice?.advanced ? 0 : state.failures + 1
        state.retryAt = retryAt
        state.transientFailure = !limit && transient(error)
        if (limit) state.message = '飞书请求已限流。'
        else if (state.failures >= 3) state.message = '同步暂未完成，后台会继续重试。'
        else delete state.message
        local.set(key(profile), state)
      } finally {
        if (current()) local.set(prefix + 'sync-sample', { ...window.stats(), manual: !!manual, retries: state.failures })
      }
    }, false)
  } catch (error) {
    if (error instanceof PluginError && error.message === '正在刷新此账号的清单，请稍后重试') return
    throw error
  }
}
