import { WindowEnd } from './read-window.js'
import { authFailure } from './access.js'
import { randomUUID } from 'node:crypto'
import { PluginError } from '@antumi/plugin-sdk'
import { deadlineOf } from './budget.js'
import { scope, type Context } from './config.js'
import type { Json } from './lark.js'
import type { Account, Mode } from './row.js'
import { storage } from './storage.js'
import { rateLimit, OperationGuardError } from './rate.js'
import type { Task } from './todos.js'
import { displayEvidence, viewScope } from './view-evidence.js'

export const YIELD_LIST = Symbol('yield-list')

// Only for the read-only list projection. Never use these pages for a claim or a write.
type Batch = {
  token: string; scope: string; started: number; observed: number; refresh: boolean
  expires: number; details: Record<string, ReturnType<typeof displayEvidence>>; units: number
  pages: Record<string, Json>; attempted: string[]; groups: string[]; failed: string[]; denied?: string[]
}

export class RevokedList extends PluginError {
  constructor(readonly list: string) { super('清单访问权限已失效，请刷新清单与项目') }
}
export { authFailure } from './access.js'
export function checkSyncError(error: unknown) {
  if (error instanceof WindowEnd || error instanceof OperationGuardError || authFailure(error) || error instanceof TypeError ||
      error instanceof ReferenceError || error instanceof RangeError || error instanceof SyntaxError) throw error
  const limit = rateLimit(error)
  if (limit) throw limit
}
const TTL = 60 * 60_000
function compact(page: Json, fields: Set<string>): Json {
  const items = page.items?.map((item: Json) => {
    const { guid, summary, updated_at, tasklists, section_guid, url, completed_at, due, parent_task_guid, ancestor_guid, subtask_count } = item
    return { guid, summary, updated_at, section_guid, url, completed_at, parent_task_guid, ancestor_guid, subtask_count,
      due: due && { timestamp: due.timestamp, is_all_day: due.is_all_day },
      tasklists: Array.isArray(tasklists) ? tasklists.map(({ tasklist_guid, section_guid }: Json) => ({ tasklist_guid, section_guid })) : undefined,
      custom_fields: Array.isArray(item.custom_fields) ? item.custom_fields.filter((f: Json) => fields.has(f?.guid))
        .map(({ guid, text_value, number_value }: Json) => ({ guid, text_value, number_value })) : undefined }
  })
  return { items, has_more: page.has_more, page_token: page.page_token }
}

export function listBatch(context: Context, account: Account, mode: Mode, refresh: boolean, token: string | undefined, begin: () => number, managed = false, allowance = 18) {
  const local = storage(context)
  const key = scope(account.profile) + (managed ? 'sync-batch:' : 'list-batch:') + mode
  const signature = JSON.stringify([viewScope(context, account), account.sessionField, account.prefs.numbering,
    account.lists.map(l => l.numberField), account.prefs.recent, account.prefs.zone])
  const prior = token ? local.get(key) as Batch | undefined : undefined
  const valid = prior && prior.scope === signature && prior.token === token && prior.expires > Date.now()
  if (!managed && token && !valid)
    throw new PluginError('同步进度已过期，请刷新待办')
  const batch: Batch = valid ? prior : { expires: Date.now() + TTL, units: 0, details: {}, token: '', scope: signature, started: Date.now(), observed: begin(), refresh, pages: {}, attempted: [], groups: [], failed: [] }
  const denied = batch.denied ??= []
  const initial = batch.units
  const samplesKey = scope(account.profile) + 'sync-versions:' + mode
  const priorDetails = managed ? local.get(samplesKey) as Pick<Batch, 'scope' | 'details'> | undefined : undefined
  const fields = new Set([account.sessionField, ...account.lists.map(l => l.numberField)].filter(Boolean))
  const attempted = new Set(batch.attempted)
  let requests = 0
  let paused = false
  // Leave room for queued requests, host lookups and rendering before the 25 s page deadline.
  const reserve = () => {
    if (paused || requests >= allowance || deadlineOf(context) - Date.now() < 11_000) {
      paused = true
      return false
    }
    requests++
    return true
  }
  const fetchPage = async (kind: string, id: string, params: Json, read: () => Promise<Json>) => {
    try {
      const page = await read()
      if (!Array.isArray(page?.items) || typeof page.has_more !== 'boolean' ||
          page.has_more && (!page.page_token || typeof page.page_token !== 'string' ||
            batch.pages[JSON.stringify([kind, id, page.page_token])] || page.page_token === params.page_token))
        throw new PluginError('飞书分页未完成，请重试')
      batch.units++
      return page
    } catch (error) {
      if (kind === 'list' && /\b(403|404)\b|forbidden|access.denied|permission.denied|无权限|权限不足|无权访问|清单不存在/i.test(String(error)))
        throw new RevokedList(id)
      if (managed) {
        checkSyncError(error)
        if (params.page_token && /page.?token|cursor|游标|分页未完成|分页.*失效/i.test(String(error))) {
          for (const key of Object.keys(batch.pages)) {
            const [k, resource] = JSON.parse(key)
            if (k === kind && resource === id) delete batch.pages[key]
          }
        }
      }
      throw error
    }
  }
  const checkpoint = (retryAt = 0) => {
    if (!requests && !managed) throw new PluginError('同步暂时无法继续，请稍后刷新待办')
    if (batch.units > initial) batch.expires = Date.now() + TTL
    if (retryAt > Date.now()) batch.expires += retryAt - Date.now()
    batch.token = randomUUID()
    batch.attempted = [...attempted]
    local.set(key, batch)
    return batch.token
  }
  return {
    managed, checkpoint, denied, started: batch.started, failed: batch.failed,
    get advanced() { return batch.units > initial },
    sample(task: Pick<Task, 'guid'>, previous = false): Task | undefined {
      const sample = previous ? (priorDetails?.scope === signature ? priorDetails.details[task.guid] : undefined) : batch.details[task.guid]
      if (sample) return { ...sample, description: '', descriptionKnown: false, assignees: [] }
    },
    remember(task: Task) {
      batch.details[task.guid] = displayEvidence(task, account)
      batch.units++
    },
    observed: batch.observed, refresh: batch.refresh, attempted, groups: batch.groups,
    get paused() { return paused },
    reserve,
    // Retain only the configured field's type and the continuation, never other field data.
    async fieldPage(list: string, params: Json, read: () => Promise<Json>): Promise<Json | typeof YIELD_LIST> {
      const id = JSON.stringify(['field', list, params.page_token ?? null])
      if (batch.pages[id]) return batch.pages[id]!
      if (!reserve()) return YIELD_LIST
      const page = await fetchPage('field', list, params, read)
      const items = page.items.filter((f: Json) => f?.guid === account.sessionField)
        .map(({ guid, type }: Json) => ({ guid, type }))
      return batch.pages[id] = { items, has_more: page.has_more, page_token: page.page_token }
    },
    async page(list: string, params: Json, read: () => Promise<Json>, kind = 'list'): Promise<Json | typeof YIELD_LIST> {
      const id = JSON.stringify([kind, list, params.page_token ?? null])
      if (batch.pages[id]) return batch.pages[id]!
      if (!reserve()) return YIELD_LIST
      const page = await fetchPage(kind, list, params, read)
      batch.pages[id] = kind === 'groups'
        ? { has_more: page.has_more, page_token: page.page_token, items: page.items.map(({ guid, name, is_default }: Json) => ({ guid, name, is_default })) }
        : compact(page, fields)
      return page
    },
    finish() {
      if (managed) local.set(samplesKey, { scope: signature, details: batch.details })
      local.delete(key)
    }
  }
}
