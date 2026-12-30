import { PluginError } from '@antumi/plugin-sdk'
import { BudgetError, deadlineOf } from './budget.js'
import type { Context } from './config.js'
import type { Lark } from './lark.js'
import { coolingOff, rateLimit, type Transport } from './rate.js'
import { readWindow, retryTime, transient, WindowEnd } from './read-window.js'
import { storage } from './storage.js'

export const JOB = 'v4:discovery:'
type Item = { id: string; name: string; default?: boolean }
export type Discovery = {
  id: string; profile: string; revision: number; identity?: string; source?: string; epoch?: string; groupOf?: string
  items: Item[]; cursors: string[]; retryAt?: number; failures: number; at: number
}
export const discoveryPrefix = (profile: string) => JOB + encodeURIComponent(profile) + ':'
export const discoveryKey = (profile: string, groupOf?: string) => discoveryPrefix(profile) + encodeURIComponent(groupOf ?? '')
export const pendingDiscovery = (context: Context, profile: string, groupOf?: string) =>
  storage(context).get(discoveryKey(profile, groupOf)) as Discovery | undefined
export const resultKey = (profile: string, groupOf?: string) =>
  'v4:profile:' + encodeURIComponent(profile) + ':catalog-checked' + (groupOf ? ':' + groupOf : '')
export type Receipt = Pick<Discovery, 'id' | 'identity' | 'source' | 'revision' | 'at'> & { error?: string }

export function failDiscovery(context: Context, job: Discovery, message: string) {
  const key = discoveryKey(job.profile, job.groupOf)
  // The caller holds the catalog lock. Publish the outcome and retire the job together.
  if (pendingDiscovery(context, job.profile, job.groupOf)?.id === job.id)
    storage(context).setMany([[resultKey(job.profile, job.groupOf), { id: job.id, at: Date.now(),
      revision: job.revision, ...(job.identity ? { identity: job.identity } : {}), ...(job.source ? { source: job.source } : {}), error: message }]], [key])
}

// Only explicit directory discovery and expansion of a single list use this queue.
// Items stay separate from the visible catalog until the last page is validated.
export async function advance(context: Context, job: Discovery, lark: Lark, transport: Transport, background: boolean, check: () => Promise<void>) {
  const local = storage(context)
  const key = discoveryKey(job.profile, job.groupOf)
  const window = readWindow(lark, background ? 8 : 2)
  const read = transport(context, job.profile, window.read)
  let pages = job.cursors.length
  const seen = new Set(job.items.map(item => item.id))
  try {
    while (window.left() && deadlineOf(context) - Date.now() > 4000) {
      await check()
      const token = job.cursors.at(-1)
      const params = { page_size: 100, page_token: token,
        ...(job.groupOf ? { resource_type: 'tasklist', resource_id: job.groupOf } : {}) }
      const page = await read(['task', job.groupOf ? 'sections' : 'tasklists', 'list', '--params',
        JSON.stringify(params), '--profile', job.profile, '--as', 'user'], context.signal)
      await check()
      if (!Array.isArray(page.items) || typeof page.has_more !== 'boolean' ||
          page.has_more && (typeof page.page_token !== 'string' || !page.page_token.trim() || job.cursors.includes(page.page_token)))
        throw new PluginError('飞书分页未完成，请重试')
      const items = page.items.map(({ guid, name, is_default }: Record<string, unknown>) => {
        if (typeof guid === 'string' && seen.has(guid) && job.cursors.length)
          throw new PluginError('跨页重复标识')
        if (typeof guid !== 'string' || !guid.trim() || seen.has(guid) || typeof name !== 'string')
          throw new PluginError('飞书分页未完成，清单或分组标识异常')
        seen.add(guid)
        return { id: guid, name, ...(job.groupOf ? { default: is_default === true } : {}) }
      })
      pages++
      job.items.push(...items)
      job.failures = 0
      delete job.retryAt
      if (!page.has_more) return job.items
      job.cursors.push(page.page_token)
      local.set(key, job)
    }
  } catch (error) {
    const limit = coolingOff(context, job.profile) ?? rateLimit(error)
    if (job.cursors.length && /page.?token|cursor|游标|跨页重复标识/i.test(String(error))) {
      job.items = []
      job.cursors = []
    } else if (!limit && !transient(error) && !(error instanceof BudgetError || error instanceof WindowEnd)) {
      throw error
    }
    job.retryAt = retryTime(limit ?? error, job.failures++)
  } finally {
    local.set('v4:discovery-sample:' + encodeURIComponent(job.profile), { ...window.stats(), background, pages, retries: job.failures })
  }
  local.set(key, job)
}
