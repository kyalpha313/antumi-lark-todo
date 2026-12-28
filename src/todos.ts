import { PluginError } from '@antumi/plugin-sdk'
import { BudgetError } from './budget.js'
import type { Json, Lark } from './lark.js'
import type { Membership } from './row.js'

const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export function guidOf(task: string): string {
  let id = task
  if (!GUID.test(task)) {
    try { id = new URL(task).searchParams.get('guid') ?? '' } catch { /* 校验 GUID */ }
  }
  if (!GUID.test(id)) throw new PluginError('task 要写任务链接或 GUID')
  return id.toLowerCase()
}

const items = (value: unknown): Json[] => Array.isArray(value) ? value : []
const idOf = (value: unknown): string => typeof value === 'string' ? value : ''
const json = JSON.stringify
const finished = (task: Json): number => {
  const value = task.completed_at
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return 0
  const at = Number(value)
  return at > 0 && Number.isSafeInteger(at) && Number.isFinite(new Date(at).valueOf()) ? at : 0
}
const completionKnown = (task: Json) => task.completed_at === 0 || task.completed_at === '0' || finished(task) > 0
const maybeGuid = (value: unknown): string | null => typeof value === 'string' && GUID.test(value) ? value.toLowerCase() : null

export function holder(session: string | null): string | null {
  if (!session) return null
  const id = session.slice(session.lastIndexOf('｜') + 1).trim()
  return id || null
}

export function dateText(at: number, zone: string, dateOnly = false): string {
  if (!Number.isFinite(new Date(at).valueOf())) return ''
  const parts = new Intl.DateTimeFormat('en-CA', {
    ...(zone ? { timeZone: zone } : {}), year: 'numeric', month: '2-digit', day: '2-digit',
    ...(dateOnly ? {} : { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  }).formatToParts(at)
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}${dateOnly ? '' : ` ${part('hour')}:${part('minute')}`}`
}

export function dueText(due: Json | undefined, zone: string): string | null {
  const at = Number(due?.timestamp ?? 0)
  if (!at) return null
  return dateText(at, zone, due?.is_all_day === true) || null
}

export async function limited<T, R>(values: readonly T[], action: (value: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0
  let stopped = false
  let failure: unknown
  await Promise.all(Array.from({ length: Math.min(4, values.length) }, async () => {
    while (!stopped && next < values.length) {
      const index = next++
      try { results[index] = await action(values[index]!) } catch (error) {
        if (!stopped) { stopped = true; failure = error }
      }
    }
  }))
  if (stopped) throw failure
  return results
}

function normalize(task: Json, guid: string, detail: boolean, fallback: Membership[] = [], fallbackGroupsKnown = Object.hasOwn(task, 'section_guid')) {
  const assignees = items(task.members).filter(({ role }) => role === 'assignee').map(({ id }) => idOf(id)).filter(Boolean).sort()
  const children = typeof task.subtask_count === 'number' ? task.subtask_count : NaN
  return {
    guid, version: /^(?:[1-9]\d*)$/.test(String(task.updated_at ?? '')) ? String(task.updated_at) : null, exact: detail, detail: detail || (Array.isArray(task.tasklists) && Array.isArray(task.custom_fields)), membershipsKnown: Array.isArray(task.tasklists), assigneesKnown: Array.isArray(task.members), groupKnown: detail || Array.isArray(task.tasklists) || fallbackGroupsKnown,
    hasFields: detail || Array.isArray(task.custom_fields), fieldsReported: Array.isArray(task.custom_fields), completionKnown: completionKnown(task), title: String(task.summary ?? ('任务 ' + guid)), due: task.due as Json | undefined, completedAt: finished(task) || null,
    url: typeof task.url === 'string' ? task.url : null, parent: maybeGuid(task.parent_task_guid ?? task.ancestor_guid),
    children: Number.isInteger(children) && children >= 0 ? children : null,
    where: Array.isArray(task.tasklists) ? items(task.tasklists).flatMap((at): Membership[] => at.tasklist_guid ? [{ list: String(at.tasklist_guid), group: idOf(at.section_guid) || null }] : []) : fallback,
    assignees, description: String(task.description ?? '').replaceAll('\\n', '\n'), fields: items(task.custom_fields)
  }
}
export type Task = ReturnType<typeof normalize>
export const attribute = (task: Task, field: string): Json | undefined => task.fields.find(({ guid }) => field && guid === field)
export const sessionOf = (task: Task, field: string): string | null => idOf(attribute(task, field)?.text_value) || null

export function taskApi(run: Lark, profile: string, signal: AbortSignal) {
  const lark = (...args: string[]) => {
    if (signal.reason?.name === 'TimeoutError') throw new BudgetError(true)
    signal.throwIfAborted()
    return run([...args, '--profile', profile, '--as', 'user'], signal)
  }
  const pages = async (request: (params: Json) => Promise<Json>, before?: () => void) => {
    const result: Json[] = []
    const seen = new Set<string>()
    let token: string | undefined
    do {
      before?.()
      const page = await request({ page_size: 50, ...(token ? { page_token: token } : {}) })
      if (before && (!Array.isArray(page.items) || typeof page.has_more !== 'boolean')) throw new PluginError('飞书未提供可核实的分页范围')
      if (!Array.isArray(page.items) && (!Object.hasOwn(page, 'has_more') || page.items != null)) throw new PluginError('飞书返回的分页数据不完整，请重试')
      result.push(...items(page.items))
      if (!page.has_more) return result
      token = idOf(page.page_token)
      if (!token || seen.has(token)) throw new PluginError('飞书分页未完成，请重试')
      seen.add(token)
    } while (token)
    return result
  }
  const get = async (guid: string): Promise<Task> => {
    const { task } = await lark('task', 'tasks', 'get', '--params', json({ task_guid: guid }))
    if (!task || (task.guid && maybeGuid(task.guid) !== guid)) throw new PluginError('飞书未返回指定任务')
    return normalize(task, guid, true)
  }
  const patch = (guid: string, task: Json) => lark('task', 'tasks', 'patch', '--params', json({ task_guid: guid }), '--data',
    json({ task, update_fields: Object.keys(task) }))
  const listed = (list: string, completed: boolean, before?: () => void) => pages((params) =>
    lark('task', 'tasklists', 'tasks', '--params', json({ ...params, tasklist_guid: list, completed })), before)
  const listCatalog = (before?: () => void) => pages((params) => lark('task', 'tasklists', 'list', '--params', json(params)), before)
  const childPages = (guid: string, before?: () => void) => pages((params) =>
    lark('task', 'subtasks', 'list', '--params', json({ ...params, task_guid: guid })), before)
  const inventoryRows = (rows: Json[], parent?: string) => rows.map((raw) => {
    const guid = maybeGuid(raw.guid)
    if (!guid || (parent && raw.parent_task_guid != null && maybeGuid(raw.parent_task_guid) !== parent))
      throw new PluginError('飞书返回了无法核实的任务或父子归属')
    return normalize(parent ? { ...raw, parent_task_guid: parent } : raw, guid, false)
  })

  return {
    get, patch,
    async listIds(before: () => void) {
      const rows = await listCatalog(before)
      const ids = rows.map(({ guid }) => idOf(guid))
      if (ids.some((id) => !id) || ids.length !== new Set(ids).size) throw new PluginError('飞书返回的清单范围不完整')
      return ids
    },
    async inventoryList(list: string, completed: boolean, before: () => void) {
      return inventoryRows(await listed(list, completed, before))
    },
    async inventoryChildren(parent: string, before: () => void) {
      return inventoryRows(await childPages(parent, before), parent)
    },
    async catalog() {
      const lists = await listCatalog()
      return limited(lists, async (list) => {
        const id = idOf(list.guid)
        if (!id || typeof list.name !== 'string') throw new PluginError('飞书返回了缺少 ID 或名称的清单')
        const groups = await pages((params) => lark('task', 'sections', 'list', '--params', json({ ...params, resource_type: 'tasklist', resource_id: id })))
        return { id, name: list.name as string, groups: groups.map((group) => {
          if (!idOf(group.guid) || typeof group.name !== 'string') throw new PluginError('飞书返回了缺少 ID 或名称的分组')
          return { id: String(group.guid), name: group.name as string, default: group.is_default === true }
        }) }
      })
    },
    async tasks(lists: string[], completed: boolean, since = 0) {
      const feeds = await limited(lists, async (list) => ({ list, rows: await listed(list, completed) }))
      const unique = new Map<string, { raw: Json; where: Membership[]; groupsKnown: boolean }>()
      for (const { list, rows } of feeds) for (const raw of rows) {
        const guid = maybeGuid(raw.guid)
        if (!guid) throw new PluginError('飞书任务列表缺少任务 GUID')
        if (completed && finished(raw) && finished(raw) < since) continue
        const previous = unique.get(guid)
        unique.set(guid, { raw: { ...previous?.raw, ...raw }, groupsKnown: (previous?.groupsKnown ?? true) && Object.hasOwn(raw, 'section_guid'), where: [...(previous?.where ?? []), { list, group: idOf(raw.section_guid) || null }] })
      }
      const missing = [...unique].filter(([, { raw }]) => typeof raw.summary !== 'string' || (completed && !finished(raw))).slice(0, 6)
      const details = new Map(await limited(missing, async ([guid]) => [guid, await get(guid)] as const))
      const tasks = [...unique].map(([guid, { raw, where, groupsKnown }]) => details.get(guid) ?? normalize(raw, guid, false, where, groupsKnown))
      return tasks.filter((task) => completed ? (task.completedAt ?? 0) >= since && task.completedAt !== null : !task.completedAt)
    },
    async children(guid: string) {
      const rows = await childPages(guid)
      const unique = new Map<string, Json>()
      for (const raw of rows) {
        const id = maybeGuid(raw.guid)
        if (!id) throw new PluginError('飞书未返回全部子任务的 GUID')
        unique.set(id, raw)
      }
      const missing = [...unique].filter(([, raw]) => typeof raw.summary !== 'string').slice(0, 6)
      const details = new Map(await limited(missing, async ([id]) => [id, await get(id)] as const))
      return [...unique].map(([id, raw]) => details.get(id) ?? normalize({ parent_task_guid: guid, ...raw }, id, false))
    },
    comments: (guid: string) => pages((params) => lark('api', 'GET', '/open-apis/task/v2/comments', '--params',
      json({ ...params, resource_type: 'task', resource_id: guid }))),
    comment: (guid: string, text: string) => lark('task', '+comment', '--task-id', guid, '--content', text),
    add: (guid: string, at: Membership) => lark('task', '+tasklist-task-add', '--tasklist-id', at.list, '--task-id', guid, ...(at.group ? ['--section-guid', at.group] : [])),
    remove: (guid: string, list: string) => lark('api', 'POST', `/open-apis/task/v2/tasks/${guid}/remove_tasklist`, '--data', json({ tasklist_guid: list })),
    complete: (guid: string) => lark('task', '+complete', '--task-id', guid),
    async field(guid: string) {
      const { custom_field } = await lark('task', 'custom_fields', 'get', '--params', json({ custom_field_guid: guid }))
      if (!custom_field || custom_field.guid !== guid) throw new PluginError('无法核实飞书字段')
      return custom_field as Json
    },
    listFields: (list: string) => pages((params) => lark('task', 'custom_fields', 'list', '--params', json({ ...params, resource_type: 'tasklist', resource_id: list }))),
    addField: (field: string, list: string) => lark('task', 'custom_fields', 'add', '--params', json({ custom_field_guid: field }), '--data',
      json({ resource_type: 'tasklist', resource_id: list })),
    createField: (list: string, name: string, type: 'text' | 'number') => lark('task', 'custom_fields', 'create', '--data',
      json({ name, type, resource_type: 'tasklist', resource_id: list }))
  }
}
