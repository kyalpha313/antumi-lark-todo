import { createHash } from 'node:crypto'
import { PluginError } from '@antumi/plugin-sdk'
import { BudgetError, deadlineOf, requireTime } from './budget.js'
import { DAY, scope, type Context } from './config.js'
import { storage } from './storage.js'
import type { Account } from './row.js'
import { attribute, holder, sessionOf, type Task, type taskApi } from './todos.js'

type Api = ReturnType<typeof taskApi>
const insufficient = (reason: string): never => { throw new PluginError('关联范围待核实。' + reason) }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const reserve = 2500
const view = (task: Task, field: string) => [task.guid, task.completedAt, task.completionKnown, task.parent, task.children,
  task.where.map(({ list, group }) => JSON.stringify([list, group])).sort(), task.version, task.fieldsReported, attribute(task, field), task.assigneesKnown, [...task.assignees].sort()]
const valueOf = (task: Task, field: string) => {
  const data = attribute(task, field)
  if (data && Object.hasOwn(data, 'text_value') && data.text_value !== null && typeof data.text_value !== 'string')
    insufficient('任务的会话字段无法解释')
  return data && Object.hasOwn(data, 'text_value') ? data.text_value as string | null : undefined
}

function audit(context: Context, account: Account, api: Api, allowance = Infinity) {
  const { sessionField: field, revision } = account
  const local = storage(context)
  let requests = 0
  let persisted = 0
  const before = () => {
    requireTime(context, reserve)
    if (++requests > allowance) insufficient('前台核验已到限额。请在原会话中用 sync_todo_title 继续；无需重复完成任务')
  }
  const owner = (task: Task) => holder(sessionOf(task, field))
  const assertConsistent = (prior: Task, task: Task) => {
    const left = valueOf(prior, field), right = valueOf(task, field)
    if (left !== undefined && right !== undefined && owner(prior) !== owner(task) ||
        prior.completionKnown && task.completionKnown && prior.completedAt !== task.completedAt ||
        prior.version && task.version && prior.version !== task.version)
      insufficient('任务摘要与详情不一致，或在核验期间发生变化')
  }
  async function catalog() {
    if (!field) insufficient('没有会话关联字段')
    const ids = (await api.listIds(before)).sort()
    const set = new Set(ids)
    if (!ids.length || account.lists.some(({ id }) => !set.has(id))) insufficient('账号清单缺失或不可读')
    before()
    if ((await api.field(field)).type !== 'text') insufficient('会话关联字段类型无法核实')
    return ids
  }
  function add(tasks: Map<string, Task>, task: Task) {
    valueOf(task, field)
    const prior = tasks.get(task.guid)
    if (prior) assertConsistent(prior, task)
    if (!prior || !prior.exact && (valueOf(task, field) !== undefined || valueOf(prior, field) === undefined) &&
        (task.completionKnown || !prior.completionKnown) && (task.children !== null || prior.children === null)) tasks.set(task.guid, task)
  }
  async function surface(ids: string[], statuses: boolean[] = [false, true]) {
    const tasks = new Map<string, Task>()
    const marks = new Map<boolean, string>()
    for (const completed of statuses) {
      const rowsByList = []
      for (const list of ids) {
        const rows = await api.inventoryList(list, completed, before)
        if (new Set(rows.map(({ guid }) => guid)).size !== rows.length) insufficient('清单分页重复')
        for (const task of rows) {
          if (task.completionKnown && Boolean(task.completedAt) !== completed) insufficient('清单分页与任务完成状态不一致')
          add(tasks, task)
        }
        rowsByList.push([list, rows.map((row) => view(row, field)).sort((a,b) => String(a[0]).localeCompare(String(b[0])))])
      }
      marks.set(completed, digest(rowsByList))
    }
    return { tasks, marks }
  }
  async function exact(guid: string, summary?: Task, cacheKey?: string) {
    const key = cacheKey && summary?.version ? scope(account.profile) + 'inventory-detail:' + guid : undefined
    const stamp = key && summary ? digest([revision, cacheKey, view(summary, field)]) : ''
    const saved = key ? local.get(key) as { stamp: string; at: number; task: Task } | undefined : undefined
    if (saved?.stamp === stamp && Date.now() - saved.at < 30 * 60_000) return saved.task
    before()
    const task = await api.get(guid)
    if (!task.fieldsReported || !task.completionKnown) insufficient('飞书详情缺少可核实的关联字段或完成状态，请检查任务权限和字段挂载')
    if (summary) assertConsistent(summary, task)
    valueOf(task, field)
    if (key && summary?.version === task.version) {
      const evidence = { ...task, description: '', assignees: [] }
      local.set(key, JSON.parse(JSON.stringify({ stamp, at: Date.now(), task: evidence })))
      persisted++
    }
    return task
  }
  async function resolve(ids: string[], tasks: Map<string, Task>, known: Iterable<string>, options: {
    old: (at: number | null) => boolean; forArchive?: boolean; cacheKey?: string; positives?: Map<string, Task>;
    evidence?: Map<string, Task[]>; details?: Map<string, Task>;
  }) {
    const catalog = new Set(ids)
    const seen = new Set<string>()
    const childrenOf = new Map<string, Set<string>>()
    const seeds = new Set(known)
    const pending = new Set([...seeds, ...tasks.keys()])
    for (const guid of pending) {
      if (seen.has(guid)) continue
      seen.add(guid)
      let task = tasks.get(guid)
      const exactPositive = options.positives?.get(guid)
      if (exactPositive) {
        if (task) assertConsistent(task, exactPositive)
        task = exactPositive
      }
      const value = task && valueOf(task, field)
      const old = task?.completionKnown && options.old(task.completedAt)
      // An old, completed task cannot block archival unless it has a relevant change or unvisited descendants.
      if (!task || !task.exact && (!task.completionKnown || task.children === null ||
          (seeds.has(guid) && !value) || (options.forArchive && !old) || (!old && !value) || value === undefined)) {
        task = await exact(guid, task, options.cacheKey)
      }
      if (task.exact) options.details?.set(guid, task)
      tasks.set(guid, task)
      if (task.where.some(({ list }) => !catalog.has(list))) insufficient('任务还有未覆盖的清单')
      if (task.parent && !tasks.has(task.parent)) pending.add(task.parent)
      const children = new Set<string>()
      childrenOf.set(guid, children)
      if (task.children !== 0) {
        const rows = await api.inventoryChildren(guid, before)
        options.evidence?.set(guid, rows)
        for (const child of rows) {
          if (children.has(child.guid)) insufficient('子任务分页重复')
          children.add(child.guid)
          add(tasks, child)
          pending.add(child.guid)
        }
        if (task.children !== null && children.size !== task.children) insufficient('子任务分页和父项数量不一致')
      }
    }
    const result = new Map<string, Task[]>()
    for (const task of tasks.values()) {
      if (task.parent && !childrenOf.get(task.parent)?.has(task.guid)) insufficient('子任务与父项分页无法相互核实')
      const id = owner(task)
      if (id) {
        const list = result.get(id)
        if (list) list.push(task)
        else result.set(id, [task])
      }
    }
    return result
  }
  const branch = (guid: string) => api.inventoryChildren(guid, before)
  return { catalog, owner, surface, exact, resolve, branch, requests: () => requests, persisted: () => persisted }
}

export async function associationInventory(context: Context, account: Account, api: Api, known: Iterable<string>, mode: 'foreground' | 'page' | 'tool' | 'schedule') {
  const probe = audit(context, account, api, mode === 'foreground' ? 18 : Infinity)
  try {
    const ids = await probe.catalog()
    const { tasks } = await probe.surface(ids)
    const cutoff = Date.now() - 7 * DAY
    return await probe.resolve(ids, tasks, known, { old: (at) => at !== null && at <= cutoff, cacheKey: digest(ids) })
  } catch (error) {
    if (mode === 'schedule' || !(error instanceof BudgetError)) throw error
    if (probe.persisted()) insufficient('已保留本轮可按版本复用的详情，可再次同步继续核验。')
    if (mode !== 'tool') insufficient('本次页面时限内无法核实完整范围。请在原会话中用 sync_todo_title 核验。')
    return insufficient('会话工具时限内无法核实完整范围，本轮没有可按版本复用的新进度。原样重试可能重复同样的读取。请在飞书人工核对关联，并在 Antumi 手动调整会话标题。')
  }
}

export async function archivalInventory(context: Context, account: Account, api: Api, known: Iterable<string>, candidates: Set<string>, cutoff: number) {
  const probe = audit(context, account, api)
  const ids = await probe.catalog()
  const initial = await probe.surface(ids)
  const old = (at: number | null) => at !== null && at <= cutoff
  const positives = new Map<string, Task>()
  // Check likely candidates before the traversal, then verify the entire observed scope before archiving.
  const eligible = new Map<string, Task[]>()
  const blocked = new Set<string>()
  for (const task of initial.tasks.values()) {
    const id = probe.owner(task)
    if (!id || !candidates.has(id)) continue
    if (!old(task.completedAt)) { blocked.add(id); continue }
    const list = eligible.get(id) ?? []
    if (!list.length) eligible.set(id, list)
    list.push(task)
  }
  // Leave time for the two subsequent range checks. A large candidate cannot use the other candidates' allocation.
  const used = probe.requests()
  const uncertain = [...initial.tasks.values()].filter((task) => !old(task.completedAt) || task.children === null || valueOf(task, account.sessionField) === undefined)
  const cost = uncertain.reduce((total, task) => total + (task.version ? 1 : 2), 0)
  const capacity = (Math.floor((deadlineOf(context) - Date.now() - reserve) / 320) - used - cost) / 2
  const queue = [...eligible].filter(([id]) => !blocked.has(id)).sort((a, b) => a[1].length - b[1].length)
  const local = storage(context)
  const cursorKey = scope(account.profile) + 'archive-candidate-cursor'
  const nextCandidate = local.get(cursorKey)
  const cursor = queue.findIndex(([id]) => id === nextCandidate)
  const order = cursor > 0 ? queue.slice(cursor).concat(queue.slice(0, cursor)) : queue
  const examined = new Set<string>()
  let deferred: string | undefined
  for (const [id, tasks] of order) {
    if (positives.size + tasks.length > Math.max(0, capacity)) {
      deferred ??= id
      local.set(cursorKey, deferred)
      continue
    }
    for (const task of tasks) positives.set(task.guid, await probe.exact(task.guid, task))
    examined.add(id)
  }
  if (!deferred) local.delete(cursorKey)
  const branches = new Map<string, Task[]>()
  const details = new Map(positives)
  const result = await probe.resolve(ids, initial.tasks, known, { old, forArchive: true, positives, evidence: branches, details })
  for (const [id, tasks] of result) {
    if (!candidates.has(id) || (!examined.has(id) && eligible.has(id)) || tasks.some((task) => !old(task.completedAt))) {
      result.delete(id)
      continue
    }
    for (const [index, task] of tasks.entries()) {
      if (!task.exact) {
        tasks[index] = await probe.exact(task.guid, task)
        details.set(task.guid, tasks[index]!)
      }
    }
  }
  if (!result.size) return { tasks: result, deferred: Boolean(deferred) }

  const field = account.sessionField
  if (digest(await probe.catalog()) !== digest(ids)) insufficient('归档复核期间可见清单发生变化')
  const current = await probe.surface(ids)
  if ([false, true].some((status) => initial.marks.get(status) !== current.marks.get(status)))
    insufficient('归档复核期间关联范围发生变化')
  const branchMark = (rows: Task[]) => digest(rows.map((row) => view(row, field)).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
  const summaryVersions = new Map([...current.tasks].map(([guid, task]) => [guid, task.version]))
  for (const [parent, previous] of branches) {
    const latest = await probe.branch(parent)
    if (branchMark(previous) !== branchMark(latest)) insufficient('归档前子任务的范围、归属或完成状态发生变化')
    for (const task of latest) {
      if (!summaryVersions.has(task.guid)) summaryVersions.set(task.guid, task.version)
      else if (summaryVersions.get(task.guid) !== task.version) summaryVersions.set(task.guid, null)
    }
  }
  // Without matching update markers, repeat authoritative reads rather than accepting empty or stale summaries.
  for (const task of [...details.values()].reverse()) {
    if (task.version && summaryVersions.get(task.guid) === task.version) continue
    const latest = await probe.exact(task.guid, task)
    if (digest(view(latest, field)) !== digest(view(task, field))) insufficient('归档前的任务详情发生变化')
  }
  return { tasks: result, deferred: Boolean(deferred) }
}
