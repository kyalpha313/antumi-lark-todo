import { associationInventory } from './associations.js'
import { BudgetError, deadlineOf } from './budget.js'
import { checkSaved, savedAccount, scope, type Context } from './config.js'
import type { Lark } from './lark.js'
import { profileGuard, type ProfileReader } from './profiles.js'
import { isLimit, type Transport } from './rate.js'
import { serial, storage } from './storage.js'
import { pauseIfUnauthorized, syncInfo } from './sync.js'
import { generationKey, viewScope } from './view-evidence.js'
import { conversationKey, work } from './work.js'

// Run only on the schedule. A single inventory is shared across pending titles.
// The expensive read is outside the account lock. A write invalidates the result.
export async function recoverTitles(context: Context, lark: Lark, transport: Transport, profiles?: ProfileReader) {
  const local = storage(context)
  const profile = local.get('v4:active')
  if (typeof profile !== 'string' || context.signal.aborted || deadlineOf(context) - Date.now() < 8000) return
  const shortWindow = deadlineOf(context) - Date.now() < 40_000
  const account = await savedAccount(context, profile)
  if (!account || account.prefs.prefix !== true || !account.sessionField || (!account.profileIdentity && profiles)) return
  const state = syncInfo(context, account)
  if (state.pending || state.paused || state.retryAt || state.failures) return
  const prefix = scope(profile)
  const notices = prefix + 'title-notice:'
  const ids = local.keys(notices).map(k => k.slice(notices.length)).filter(id =>
    (local.get(conversationKey(id)) as { profile?: string } | undefined)?.profile === profile)
  if (!ids.length) return
  const signature = viewScope(context, account)
  const generation = local.get(generationKey(profile))
  const guard = profileGuard(context, account, profiles, () => {
    checkSaved(context, account)
    if (local.get('v4:active') !== profile || viewScope(context, account) !== signature ||
        local.get(generationKey(profile)) !== generation || local.get(prefix + 'sync-paused')) throw new Error('同步范围已变化')
  })
  try {
    await serial(context, prefix + 'title-recovery', async () => {
      const service = work(context, account, lark, transport, guard)
      const cursor = prefix + 'title-offset'
      const start = Number(local.get(cursor) ?? 0) % ids.length
      type Retry = { failures: number; retryAt: number; scope: string }
      const retryKey = (id: string) => prefix + 'title-retry:' + id
      const retry = (id: string) => {
        const saved = local.get(retryKey(id)) as Retry | undefined
        return saved?.scope === signature ? saved : undefined
      }
      const defer = (id: string) => {
        const failures = Math.min(5, (retry(id)?.failures ?? 0) + 1)
        const retryAt = Date.now() + 15 * 60_000 * 2 ** (failures - 1)
        local.set(retryKey(id), { scope: signature, failures, retryAt })
      }
      const active: string[] = []
      let visited = 0
      for (const id of ids.slice(start).concat(ids.slice(0, start))) {
        if (active.length >= 8 || visited >= 32 || deadlineOf(context) - Date.now() < 8000) break
        visited++
        if ((retry(id)?.retryAt ?? 0) > Date.now() || !service.titleNotice(id)) continue
        await guard?.()
        try {
          const { conversation } = await context.host.call('conversations.get', { id })
          if (!conversation.archived && !service.manualBlocked(id, conversation.title)) active.push(id)
        } catch { /* A missing conversation must not prevent other retries. */ }
      }
      local.set(cursor, (start + visited) % ids.length)
      if (!active.length) return
      // A busy list sync can leave only a fraction of this tick. Give the
      // inventory a fresh tick before backing off for repeated full-budget failures.
      const inventory = await associationInventory(context, account, service.api, service.associationIds(), 'schedule')
        .catch(error => {
          // Rate limits have a shared Retry-After gate. Other failures back off per conversation.
          const outOfTime = error instanceof BudgetError || context.signal.reason?.name === 'TimeoutError'
          if (!(shortWindow && outOfTime) && !isLimit(error) && local.get(generationKey(profile)) === generation)
            for (const id of active) if (service.titleNotice(id)) defer(id)
          throw error
        })
      for (const id of active) {
        if (deadlineOf(context) - Date.now() < 2500) return
        await serial(context, prefix, () => serial(context, conversationKey(id), async () => {
          await guard?.()
          const before = service.titleNotice(id)
          if (!before) return
          const problem = await service.syncTitle(id, false, 'tool', inventory)
          if (problem && !local.get(prefix + 'title-manual:' + id)) defer(id)
          if (before !== service.titleNotice(id)) local.update(prefix + 'title-revision', n => Number(n ?? 0) + 1)
        }, false), false)
      }
    }, false)
  } catch (error) {
    // Keep outstanding notices for the next tick, including lock contention and rate limits.
    pauseIfUnauthorized(context, account, signature, error)
  }
}
