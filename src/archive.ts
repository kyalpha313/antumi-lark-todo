import { JOB, pendingDiscovery } from './discovery.js'
import { viewScope } from './view-evidence.js'
import { verifyProfileSelection } from './profiles.js'
import { pushPageBadge } from './page-badge.js'
import { PluginHostError, type PluginSchedules } from '@antumi/plugin-sdk'
import { recoverTitles } from './title-recovery.js'
import { pauseIfUnauthorized, syncActive } from './sync.js'
import { isLimit, regulatedLark, type Transport } from './rate.js'
import { invalidateViews } from './reads.js'
import { serial, storage } from './storage.js'
import { checkSaved, DAY, refreshLists, savedAccount, scope, settingsView } from './config.js'
import { readLegacy, runLark, type Lark } from './lark.js'
import { archivalInventory } from './associations.js'
import { BudgetError, deadlineOf, requireTime, withBudget } from './budget.js'
import { conversationKey, type Link, work } from './work.js'
import { archiveEnabled, periodicNumbering } from './preferences.js'
import { profileGuard, type ProfileReader } from './profiles.js'

export function createSchedules(lark: Lark = runLark, transport: Transport = regulatedLark, profiles?: ProfileReader): PluginSchedules {
  return {
    async sync(original) {
      const context = withBudget(original, 45_000)
      try {
        await syncActive(context, lark, transport, profiles)
        if (deadlineOf(context) - Date.now() > 6000) {
          const local = storage(context)
          const queue = local.keys(JOB)
          const offset = Number(local.get('v4:discovery-offset') ?? 0) % Math.max(queue.length, 1)
          for (const key of queue.slice(offset).concat(queue.slice(0, offset))) {
            const profile = decodeURIComponent(key.slice(JOB.length))
            const job = pendingDiscovery(context, profile)
            if (!job || (job.retryAt ?? 0) > Date.now()) continue
            const base = (await settingsView(context, job.source ? readLegacy : async () => null, profile, false, false)).account
            const signature = viewScope(context, base)
            if (base.revision !== job.revision || base.legacySource !== job.source || job.epoch !== local.get(scope(profile) + 'access-epoch')) {
              local.delete(key)
              continue
            }
            local.set('v4:discovery-offset', queue.indexOf(key) + 1)
            try {
              await refreshLists(context, base, lark, transport, job.revision,
                current => verifyProfileSelection(context, current, job.identity, profiles), job.identity, job.groupOf, true)
            } catch (error) {
              pauseIfUnauthorized(context, base, signature, error)
            }
            break
          }
        }
        await recoverTitles(context, lark, transport, profiles)
      } finally { await pushPageBadge(original) }
    },
    async archive(original) {
      const context = withBudget(original, 46_000)
      const { host } = context
      const local = storage(context)
      const accounts = new Map<string, string[]>()
      for (const key of local.keys(conversationKey(''))) {
        const state = local.get(key) as { profile: string; origin?: 'page' } | undefined
        if (state?.origin === 'page') accounts.set(state.profile, [...(accounts.get(state.profile) ?? []), key.slice(conversationKey('').length)])
      }
      const entries = [...accounts]
      const accountStart = Number(local.get('v4:archive-account-offset') ?? 0) % Math.max(1, entries.length)
      if (entries.length > 1) local.set('v4:archive-account-offset', (accountStart + 1) % entries.length)
      for (const [profile, ids] of entries.slice(accountStart).concat(entries.slice(0, accountStart))) {
        if (context.signal.aborted) break
        await serial(context, scope(profile), async () => {
          const account = await savedAccount(context, profile)
          if (!account || !archiveEnabled(account.prefs.archive)) return
          const check = profileGuard(context, account, profiles, () => checkSaved(context, account))
          try { await check?.() } catch { return }
          const service = work(context, account, lark, transport, check)
          const age = account.prefs.archive * DAY
          const old = (at: number) => Number.isSafeInteger(at) && at > 0 && Date.now() - at >= age
          const prefix = scope(profile) + 'link:'
          const links = local.keys(prefix).map((key) => ({ guid: key.slice(prefix.length), state: local.get(key) as Link }))
          const pendingIds = new Set(['bind:', 'pending:', 'start:', 'bind-write:', 'release:'].flatMap((suffix) =>
            local.keys(scope(profile) + suffix).flatMap((key) => {
              const value = local.get(key) as { id?: string } | string | undefined
              const id = typeof value === 'string' ? value : value?.id
              return id ? [id] : []
            })))
          const candidates = []
          for (const id of ids) {
            if (pendingIds.has(id)) continue
            const related = links.filter(({ state }) => state.id === id)
            if (!related.length || related.some(({ state }) => !old(state.updated))) continue
            try {
              const { conversation } = await host.call('conversations.get', { id })
              if (!conversation.archived && conversation.state === 'idle' && old(conversation.updatedAt)) candidates.push(conversation)
            } catch (error) {
              if (error instanceof PluginHostError && error.code === 'not-found') {
                try {
                  await check?.()
                  local.delete(conversationKey(id))
                } catch { return }
              }
            }
          }
          if (!candidates.length) return
          const auditKey = scope(profile) + 'archive-progress'
          const inventory = await archivalInventory(context, account, service.api, service.associationIds(),
            new Set(candidates.map(({ id }) => id)), Date.now() - age).catch((error: unknown) => {
            const message = error instanceof BudgetError
              ? '本轮来不及核实完整关联范围，会话已保留。若任务持续缺少可靠版本或范围过大，请在飞书人工核对关联后再决定是否在 Antumi 手动归档。'
              : (error instanceof Error ? error.message : String(error)) + '。会话已保留；请确认相关任务、子项及清单权限。'
            local.set(auditKey, message)
            return null
          })
          if (!inventory) return
          if (inventory.deferred) local.set(auditKey, '部分会话的关联详情超出本轮时限，已保留并轮转到下次核验。若持续出现，可在 Antumi 手动核对并归档相应会话。')
          else local.delete(auditKey)
          for (const conversation of candidates) {
            const tasks = inventory.tasks.get(conversation.id)
            if (!tasks?.some((task) => task.exact && service.owner(task) === conversation.id) ||
                tasks.some((task) => task.completedAt === null || !old(task.completedAt))) continue
            try {
              requireTime(context, 1500)
              const { conversation: current } = await host.call('conversations.get', { id: conversation.id })
              if (current.id !== conversation.id || current.archived || current.state !== 'idle' || current.updatedAt !== conversation.updatedAt ||
                current.lastTurn !== conversation.lastTurn || !old(current.updatedAt)) continue
              await check?.()
              await host.call('conversations.archive', { id: current.id })
            } catch { /* 核实失败或宿主拒绝时保留会话。 */ }
          }
        })
      }
    },
    async numbering(context) {
      const local = storage(context)
      for (const key of await local.keys('v4:account:')) {
        const profile = decodeURIComponent(key.slice('v4:account:'.length))
        await serial(context, scope(profile), async () => {
          const account = await savedAccount(context, profile)
          if (!account || account.prefs.numbering !== true || !periodicNumbering(account.prefs.interval)) return
          const lastKey = `${scope(profile)}last-numbering`
          if (Date.now() - Number(await local.get(lastKey) ?? 0) < account.prefs.interval * 60_000) return
          const check = profileGuard(context, account, profiles, () => checkSaved(context, account))
          try { await check?.() } catch { return }
          local.set(lastKey, Date.now())
          const errorKey = `${scope(profile)}numbering-problems`
          try {
            const service = work(context, account, lark, transport, check)
            const result = await service.backfill().finally(() => service.publishChanges())
            if (result.written) invalidateViews(context, profile)
            local.set(errorKey, result.errors)
          } catch (error) {
            local.set(errorKey, [{ task: '', reason: error instanceof Error ? error.message : String(error) }])
            if (isLimit(error) && error.retryAt) local.set(lastKey, Math.max(0, error.retryAt - account.prefs.interval * 60_000))
          }
        })
      }
    }
  }
}
