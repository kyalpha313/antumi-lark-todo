import { PluginError } from '@antumi/plugin-sdk'
import { BudgetError } from './budget.js'
import type { Json, Lark } from './lark.js'
import { YIELD_LIST, type listBatch } from './list-batch.js'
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

export function dueText(due: Json | null | undefined, zone: string): string | null {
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

const knownSection = (value: unknown): boolean => value === null || typeof value === 'string'
type LocationEvidence = { where: Membership[]; knownGroups: string[]; membershipsKnown: boolean }

function membershipEvidence(task: Json, fallback: Map<string, string | null | undefined>, detail: boolean): LocationEvidence {
  const where = new Map(fallback)
  const listed = Array.isArray(task.tasklists)
  const memberships = new Map<string, string | null | undefined>()
  let complete = listed
  for (const at of items(task.tasklists)) {
    const list = idOf(at?.tasklist_guid)
    if (!list) { complete = false; continue }
    const group = knownSection(at.section_guid) ? idOf(at.section_guid) || null : undefined
    const prior = memberships.get(list)
    memberships.set(list, prior !== undefined && group !== undefined && prior !== group ? undefined : group !== undefined ? group : prior)
  }
  if (complete && (detail || [...fallback.keys()].every((list) => memberships.has(list)))) {
    for (const list of where.keys()) if (!memberships.has(list)) where.delete(list)
  } else complete = false
  for (const [list, group] of memberships) {
    const prior = where.get(list)
    where.set(list, prior !== undefined && group !== undefined && prior !== group ? undefined : group !== undefined ? group : prior)
  }
  return {
    where: [...where].map(([list, group]) => ({ list, group: group ?? null })),
    knownGroups: [...where].filter(([, group]) => group !== undefined).map(([list]) => list),
    membershipsKnown: complete
  }
}

const taskVersion = (value: unknown) => {
  const text = typeof value === 'string' || typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : ''
  return /^(?:[1-9]\d*)$/.test(text) ? text : null
}

export const normalizeDescription = (text: string) => text.replaceAll('\\n', '\n').replace(/\r\n?/g, '\n')

function normalize(task: Json, guid: string, detail: boolean, fallback = new Map<string, string | null | undefined>()) {
  const assignees = items(task.members).filter(({ role }) => role === 'assignee').map(({ id }) => idOf(id)).filter(Boolean).sort()
  const children = typeof task.subtask_count === 'number' ? task.subtask_count : NaN
  const membership = membershipEvidence(task, fallback, detail)
  const parent = task.parent_task_guid ?? task.ancestor_guid
  return {
    guid, version: taskVersion(task.updated_at),
    validFieldSource: detail && task.guid === guid && (!Object.hasOwn(task, 'custom_fields') ||
      Array.isArray(task.custom_fields) && task.custom_fields.every((field: Json) => typeof field?.guid === 'string' && field.guid.trim())),
    exact: detail, detail: detail || (Array.isArray(task.tasklists) && Array.isArray(task.custom_fields)),
    ...membership, assigneesKnown: Array.isArray(task.members), groupKnown: membership.where.length === membership.knownGroups.length && (membership.where.length > 0 || membership.membershipsKnown),
    hasFields: detail || Array.isArray(task.custom_fields), fieldsReported: Array.isArray(task.custom_fields), completionKnown: completionKnown(task),
    titleKnown: typeof task.summary === 'string', title: String(task.summary ?? ('任务 ' + guid)), due: (task.due ?? null) as Json | null, completedAt: finished(task) || null,
    url: typeof task.url === 'string' ? task.url : null, urlKnown: typeof task.url === 'string' || task.url === null,
    parent: maybeGuid(parent), parentKnown: (Object.hasOwn(task, 'parent_task_guid') || Object.hasOwn(task, 'ancestor_guid')) &&
      (parent == null || parent === '' || Boolean(maybeGuid(parent))),
    children: Number.isInteger(children) && children >= 0 ? children : null,
    assignees, descriptionKnown: typeof task.description === 'string' || task.description === null,
    description: normalizeDescription(String(task.description ?? '')), fields: items(task.custom_fields)
  }
}
export type Task = ReturnType<typeof normalize>
export const attribute = (task: Task, field: string): Json | undefined => task.fields.find((item) => item?.guid === field && field)
export const sessionOf = (task: Task, field: string): string | null => idOf(attribute(task, field)?.text_value) || null

export function taskApi(run: Lark, profile: string, signal: AbortSignal) {
  const lark = (...args: string[]) => {
    if (signal.reason?.name === 'TimeoutError') throw new BudgetError(true)
    signal.throwIfAborted()
    return run([...args, '--profile', profile, '--as', 'user'], signal)
  }
  async function* pageRows(request: (params: Json) => Promise<Json | typeof YIELD_LIST>, before?: () => void) {
    const seen = new Set<string>()
    let token: string | undefined
    do {
      before?.()
      const page = await request({ page_size: 50, ...(token ? { page_token: token } : {}) })
      if (page === YIELD_LIST) return // The list batch has yielded before the next request.
      if (before && (!Array.isArray(page.items) || typeof page.has_more !== 'boolean')) throw new PluginError('飞书未提供可核实的分页范围')
      if (!Array.isArray(page.items) && (!Object.hasOwn(page, 'has_more') || page.items != null)) throw new PluginError('飞书返回的分页数据不完整，请重试')
      yield items(page.items)
      if (!page.has_more) return
      token = idOf(page.page_token)
      if (!token || seen.has(token)) throw new PluginError('飞书分页未完成，请重试')
      seen.add(token)
    } while (token)
  }
  const pages = async (request: (params: Json) => Promise<Json | typeof YIELD_LIST>, before?: () => void) => {
    const result: Json[] = []
    for await (const rows of pageRows(request, before)) result.push(...rows)
    return result
  }
  const get = async (guid: string): Promise<Task> => {
    const { task } = await lark('task', 'tasks', 'get', '--params', json({ task_guid: guid }))
    if (!task || (task.guid && maybeGuid(task.guid) !== guid)) throw new PluginError('飞书未返回指定任务')
    return normalize(task, guid, true)
  }
  const patch = (guid: string, task: Json) => lark('task', 'tasks', 'patch', '--params', json({ task_guid: guid }), '--data',
    json({ task, update_fields: Object.keys(task) }))
  const listRequest = (list: string, completed: boolean) => (params: Json) =>
    lark('task', 'tasklists', 'tasks', '--params', json({ ...params, tasklist_guid: list, completed }))
  const listed = (list: string, completed: boolean, before?: () => void) => pages(listRequest(list, completed), before)
  const groups = async (id: string, batch?: ReturnType<typeof listBatch>) => (await pages((params) => {
    const read = () => lark('task', 'sections', 'list', '--params', json({ ...params, resource_type: 'tasklist', resource_id: id }))
    return batch ? batch.page(id, params, read, 'groups') : read()
  }, () => undefined)).map((group) => {
    if (!idOf(group.guid) || typeof group.name !== 'string') throw new PluginError('飞书返回了缺少 ID 或名称的分组')
    return { id: String(group.guid), name: group.name as string, default: group.is_default === true }
  })
  const listTasks = async (lists: string[], completed: boolean, publish?: (snapshot: () => Task[]) => Promise<void>, batch?: ReturnType<typeof listBatch>) => {
    const unique = new Map<string, { raw: Json; version: string | null; places: Map<string, string | null | undefined>; direct: Map<string, string | null | undefined>; fields: Map<string, Json | null> }>()
    const all = () => [...unique].map(([guid, { raw, version, places, direct, fields }]) =>
      normalize({ ...raw, updated_at: version, tasklists: [...places].map(([tasklist_guid, section_guid]) => ({ tasklist_guid, section_guid })),
        custom_fields: [...fields.values()].filter((field) => field !== null) }, guid, false, direct))
    await limited(lists, async (list) => {
      const read = listRequest(list, completed)
      const request = (params: Json) => batch ? batch.page(list, params, () => read(params)) : read(params)
      for await (const rows of pageRows(request, () => undefined)) {
        for (const raw of rows) {
          const guid = maybeGuid(raw.guid)
          if (!guid) throw new PluginError('飞书任务列表缺少任务 GUID')
          const version = taskVersion(raw.updated_at)
          const saved = unique.get(guid) ?? { raw: {}, version, places: new Map(), direct: new Map(), fields: new Map() }
          if (saved.version !== version) saved.version = null
          const merge = (into: Map<string, string | null | undefined>, key: string, value: unknown) => {
            if (!knownSection(value)) { if (!into.has(key)) into.set(key, undefined); return }
            const group = idOf(value) || null
            const prior = into.get(key)
            into.set(key, prior !== undefined && prior !== group ? undefined : group)
          }
          merge(saved.direct, list, raw.section_guid)
          for (const location of items(raw.tasklists)) {
            if (idOf(location?.tasklist_guid)) merge(saved.places, location.tasklist_guid, location.section_guid)
          }
          for (const field of items(raw.custom_fields)) {
            const key = idOf(field?.guid)
            if (!key) continue
            const previous = saved.fields.get(key)
            if (previous === undefined || previous && JSON.stringify(previous) === JSON.stringify(field)) saved.fields.set(key, field)
            else saved.fields.set(key, null)
          }
          const values = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined))
          saved.raw = { ...saved.raw, ...values, ...(completed || completionKnown(raw) ? {} : { completed_at: 0 }) }
          unique.set(guid, saved)
        }
        if (publish && rows.length) await publish(all)
      }
    })
    return all()
  }
  const listCatalog = (before?: () => void) => pages((params) => lark('task', 'tasklists', 'list', '--params', json(params)), before)
  const childPages = (guid: string, before?: () => void, batch?: ReturnType<typeof listBatch>) => pages((params) => {
    const read = () => lark('task', 'subtasks', 'list', '--params', json({ ...params, task_guid: guid }))
    return batch ? batch.page(guid, params, read, 'children') : read()
  }, before)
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
    async childPage(parent: string, token?: string) {
      const page = await lark('task', 'subtasks', 'list', '--params',
        json({ task_guid: parent, page_size: 50, ...(token ? { page_token: token } : {}) }))
      const next = page.has_more ? idOf(page.page_token) : ''
      if (!Array.isArray(page.items) || typeof page.has_more !== 'boolean' || page.has_more && !next.trim())
        throw new PluginError('子任务分页未完成，请重试')
      return { tasks: inventoryRows(page.items, parent), next }
    },
    async inventoryChildren(parent: string, before: () => void, batch?: ReturnType<typeof listBatch>) {
      return inventoryRows(await childPages(parent, before, batch), parent)
    },
    async catalog() {
      const lists = await listCatalog()
      return limited(lists, async (list) => {
        const id = idOf(list.guid)
        if (!id || typeof list.name !== 'string') throw new PluginError('飞书返回了缺少 ID 或名称的清单')
        return { id, name: list.name as string, groups: await groups(id) }
      })
    },
    groups, listTasks,
    async tasks(lists: string[], completed: boolean, since = 0) {
      const tasks = (await listTasks(lists, completed)).filter((task) => !completed || !task.completedAt || task.completedAt >= since)
      const missing = tasks.filter((task) => !task.titleKnown || (completed && !task.completedAt)).slice(0, 6)
      const details = new Map(await limited(missing, async ({ guid }) => [guid, await get(guid)] as const))
      return tasks.map((task) => details.get(task.guid) ?? task)
        .filter((task) => completed ? (task.completedAt ?? 0) >= since && task.completedAt !== null : !task.completedAt)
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
    comments: (guid: string, before?: () => void) => pages((params) => lark('api', 'GET', '/open-apis/task/v2/comments', '--params',
      json({ ...params, resource_type: 'task', resource_id: guid })), before),
    comment: (guid: string, text: string) => lark('task', '+comment', '--task-id', guid, '--content', text),
    add: (guid: string, at: Membership) => lark('task', '+tasklist-task-add', '--tasklist-id', at.list, '--task-id', guid, ...(at.group ? ['--section-guid', at.group] : [])),
    remove: (guid: string, list: string) => lark('api', 'POST', `/open-apis/task/v2/tasks/${guid}/remove_tasklist`, '--data', json({ tasklist_guid: list })),
    complete: (guid: string) => lark('task', '+complete', '--task-id', guid),
    async field(guid: string) {
      const { custom_field } = await lark('task', 'custom_fields', 'get', '--params', json({ custom_field_guid: guid }))
      if (!custom_field || custom_field.guid !== guid) throw new PluginError('无法核实飞书字段')
      return custom_field as Json
    },
    async hasTextField(list: string, field: string, batch?: ReturnType<typeof listBatch>) {
      const request = (params: Json) => {
        const read = () => lark('task', 'custom_fields', 'list', '--params', json({ ...params, resource_type: 'tasklist', resource_id: list }))
        return batch ? batch.fieldPage(list, params, read) : read()
      }
      for await (const rows of pageRows(request, () => signal.throwIfAborted())) {
        const found = rows.find(item => item?.guid === field)
        if (found) {
          if (found.type !== 'text') throw new Error('「Antumi 会话」应为文本字段，请在设置中检查字段类型')
          return true
        }
      }
      return false
    },
    listFields: (list: string) => pages((params) => lark('task', 'custom_fields', 'list', '--params', json({ ...params, resource_type: 'tasklist', resource_id: list }))),
    addField: (field: string, list: string) => lark('task', 'custom_fields', 'add', '--params', json({ custom_field_guid: field }), '--data',
      json({ resource_type: 'tasklist', resource_id: list })),
    createField: (list: string, name: string, type: 'text' | 'number') => lark('task', 'custom_fields', 'create', '--data',
      json({ name, type, resource_type: 'tasklist', resource_id: list }))
  }
}
