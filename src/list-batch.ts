import { randomUUID } from 'node:crypto'
import { PluginError } from '@antumi/plugin-sdk'
import { deadlineOf } from './budget.js'
import { scope, type Context } from './config.js'
import type { Json } from './lark.js'
import type { Account, Mode } from './row.js'
import { storage } from './storage.js'
import { viewScope } from './view-evidence.js'

export const YIELD_LIST = Symbol('yield-list')

// Only for the read-only list projection. Never use these pages for a claim or a write.
type Batch = {
  token: string; scope: string; started: number; observed: number; refresh: boolean
  pages: Record<string, Json>; attempted: string[]; groups: string[]
}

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

export function listBatch(context: Context, account: Account, mode: Mode, refresh: boolean, token: string | undefined, begin: () => number) {
  const local = storage(context)
  const key = scope(account.profile) + 'list-batch:' + mode
  const signature = viewScope(context, account)
  const prior = token ? local.get(key) as Batch | undefined : undefined
  if (token && (!prior || prior.scope !== signature || prior.token !== token || Date.now() - prior.started >= 600_000))
    throw new PluginError('同步进度已过期，请刷新待办')
  const batch: Batch = prior ?? { token: '', scope: signature, started: Date.now(), observed: begin(), refresh, pages: {}, attempted: [], groups: [] }
  const fields = new Set([account.sessionField, ...account.lists.map(l => l.numberField)].filter(Boolean))
  const attempted = new Set(batch.attempted)
  let requests = 0
  let paused = false
  // Leave room for queued requests, host lookups and rendering before the 25 s page deadline.
  const reserve = () => {
    if (paused || requests >= 18 || deadlineOf(context) - Date.now() < 11_000) {
      paused = true
      return false
    }
    requests++
    return true
  }
  return {
    observed: batch.observed, refresh: batch.refresh, attempted, groups: batch.groups,
    get paused() { return paused },
    reserve,
    // Retain only the configured field's type and the continuation, never other field data.
    async fieldPage(list: string, params: Json, read: () => Promise<Json>): Promise<Json | typeof YIELD_LIST> {
      const id = JSON.stringify(['field', list, params.page_token ?? null])
      if (batch.pages[id]) return batch.pages[id]!
      if (!reserve()) return YIELD_LIST
      const page = await read()
      if (!Array.isArray(page?.items) || typeof page.has_more !== 'boolean')
        throw new PluginError('飞书未提供完整的字段列表')
      const items = page.items.filter((f: Json) => f?.guid === account.sessionField)
        .map(({ guid, type }: Json) => ({ guid, type }))
      return batch.pages[id] = { items, has_more: page.has_more, page_token: page.page_token }
    },
    async page(list: string, params: Json, read: () => Promise<Json>): Promise<Json | typeof YIELD_LIST> {
      const id = JSON.stringify([list, params.page_token ?? null])
      if (batch.pages[id]) return batch.pages[id]!
      if (!reserve()) return YIELD_LIST
      const page = await read()
      if (!page || !Array.isArray(page.items) || typeof page.has_more !== 'boolean')
        throw new PluginError('飞书未提供可核实的分页范围')
      batch.pages[id] = compact(page, fields)
      return page
    },
    checkpoint() {
      if (!requests) throw new PluginError('同步暂时无法继续，请稍后刷新待办')
      batch.token = randomUUID()
      batch.attempted = [...attempted]
      local.set(key, batch)
      return batch.token
    },
    finish() { local.delete(key) }
  }
}
