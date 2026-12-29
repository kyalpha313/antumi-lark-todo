import { randomUUID } from 'node:crypto'
import { PluginError } from '@antumi/plugin-sdk'
import { authFailure } from './access.js'
import { deadlineOf } from './budget.js'
import { scope, type Context } from './config.js'
import { OperationGuardError, retainLimit } from './rate.js'
import type { Account, IgnoreResult, Membership, Row } from './row.js'
import { serial, storage } from './storage.js'
import type { Task, taskApi } from './todos.js'
import { displayEvidence, viewScope } from './view-evidence.js'

export type IgnoreEntry = {
  undo: string; title: string; url: string | null
  redacted?: boolean; scope?: string; root?: string; parent?: string | null; where?: Membership[]
  listName?: string; groupName?: string; identity?: string
}
type Flags = Record<string, IgnoreEntry>

export function visiblePlaces(account: Account, where: Membership[]) {
  return where.filter(at => account.lists.some(list => list.id === at.list && !list.hidden && !list.missing))
}

export function visibleEntry(account: Account, item: IgnoreEntry) {
  if (!item.where) return true // Legacy records are recoverable individually.
  return item.identity === account.profileIdentity && visiblePlaces(account, item.where).length > 0
}

export function ignoredRows(account: Account, flags: Flags): Row[] {
  const rows: Row[] = []
  for (const [guid, item] of Object.entries(flags)) {
    if (!visibleEntry(account, item)) continue
    const where = visiblePlaces(account, item.where ?? [])
    const location = where[0] ?? null
    const legacy = !item.root || !item.where
    const redact = item.redacted || legacy && (account.profileIdentity || account.lists.some(list => list.hidden || list.missing))
    const root = item.root && flags[item.root]
    const grouped = !legacy && root && root.undo === item.undo && visibleEntry(account, root)
    const parent = item.parent && flags[item.parent]
    rows.push({
      guid, title: redact ? '旧版忽略记录' : item.title || guid, url: redact ? null : item.url ?? null,
      ignored: true, verified: false, stage: '待核实', due: null, completedAt: null, number: null, conversation: null,
      groupKnown: true, pending: false, children: 0, where, location, ignoreUndo: item.undo,
      ...(grouped ? { ignoreRoot: item.root } : {}),
      parent: grouped && parent && parent.undo === item.undo && visibleEntry(account, parent) ? item.parent ?? null : null
    })
  }
  return rows
}

const changed = (): never => { throw new PluginError('任务版本或子任务范围已经变化，请重试忽略') }
const blocked = '无法确定任务是否已有会话，请刷新后重试'
const topology = (task: Task) => JSON.stringify([task.parent, task.where.map(at => [at.list, at.group]).sort(),
  task.knownGroups.slice().sort(), task.membershipsKnown, task.children])
type Candidate = {
  sample: ReturnType<typeof displayEvidence>
  guid: string; parent: string | null; version: string | null; shape: string; places: Membership[]
  title: string; url: string | null; reason: string; done: boolean; claim: number
}
type Cursor = {
  at: number; signature: string; token: string; head: Candidate; queue: string[]; tokens: string[]
  batch: Task[]; entries: Record<string, Candidate>; previous?: Record<string, Candidate>; excluded: string[]
}
type Checks = {
  commit: (flags: Flags, tasks: Task[]) => Promise<void>
  check: () => Promise<void> | undefined
  places: (task: Task) => Promise<Membership[]>
  protectedBy: (task: Task) => string
  claim: (guid: string) => number
  localReason: (guid: string) => string
}

// Only the current branch is scanned. A continuation contains no descriptions,
// assignees, comments or unrelated field values. It never changes the flags.
export async function ignoreTree(context: Context, account: Account, api: ReturnType<typeof taskApi>,
  guid: string, checks: Checks, token?: string, expected?: { parent?: string | null; version?: string | null }): Promise<IgnoreResult> {
  const local = storage(context)
  const namespace = scope(account.profile)
  const key = namespace + 'ignore-scan:' + guid
  const signature = JSON.stringify([viewScope(context, account), account.revision])
  const candidate = (task: Task, places: Membership[]): Candidate => ({
    sample: displayEvidence(task, account), guid: task.guid, parent: task.parent, version: task.version, shape: topology(task), places,
    title: task.title, url: task.url, done: Boolean(task.completedAt), claim: checks.claim(task.guid),
    reason: checks.protectedBy(task)
  })
  let latest: Task
  async function readHead() {
    const task = latest = await api.get(guid)
    if (!task.parentKnown || !task.membershipsKnown || !task.validFieldSource ||
        expected?.parent !== undefined && expected.parent !== task.parent ||
        expected?.version && expected.version !== task.version) changed()
    const places = await checks.places(task)
    if (!places.length) throw new PluginError('所属任务不可见')
    const item = candidate(task, places)
    if (item.done) throw new PluginError('这条任务已完成')
    if (item.reason) throw new PluginError(item.reason === '待核实' ? blocked : '已有会话或未完成的领取，请先处理关联')
    return item
  }
  const prior = token ? local.get(key) as Cursor | undefined : undefined
  if (token && (!prior || prior.token !== token || prior.signature !== signature || Date.now() - prior.at > 600_000))
    throw new PluginError('核对进度已过期，请重试忽略')
  const excluded = new Set(prior?.excluded ?? Object.keys((local.get(namespace + 'ignored') ?? {}) as Flags))
  if (excluded.has(guid)) throw new PluginError('这条任务已忽略')
  const head = prior?.head ?? await readHead()
  // A child is ignored alone. Read its immediate children for promotion
  // into the local snapshot, never for cascading the ignore flag.
  const scan: Cursor = prior ?? { head, signature, at: Date.now(), token: '', queue: head.parent && head.sample.children === 0 ? [] : [guid],
    tokens: [], batch: [], entries: {}, excluded: [...excluded] }
  let requests = 0
  const pause = async () => {
    await checks.check()
    scan.at = Date.now()
    scan.token = randomUUID()
    local.update(key, () => scan, { prefix: namespace + 'ignore-scan:', since: scan.at - 600_000, limit: 32 })
    return { nextBatch: scan.token }
  }
  while (scan.queue.length || scan.batch.length) {
    if (requests >= 18 || deadlineOf(context) - Date.now() < 8000) return pause()
    if (!scan.batch.length) {
      const parent = scan.queue[0]!
      const page = await api.childPage(parent, scan.tokens.at(-1))
      requests++
      if (page.next) {
        if (scan.tokens.includes(page.next)) throw new PluginError('子任务分页未完成，请重试')
        scan.tokens.push(page.next)
      } else {
        scan.queue.shift()
        scan.tokens = []
      }
      scan.batch = page.tasks.filter(task => !task.membershipsKnown || !task.where.length ||
        visiblePlaces(account, task.where).length > 0).map(task => ({
        ...task, description: '', descriptionKnown: false, assignees: [], due: null,
        fields: task.fields.filter(field => field?.guid === account.sessionField ||
          !account.sessionField && typeof field?.text_value === 'string' && field.text_value.includes('｜'))
          .map(field => ({ guid: field.guid, text_value: field.text_value }))
      }))
    }
    while (scan.batch.length) {
      const summary = scan.batch[0]!
      if (summary.guid === guid || !summary.parent) return changed()
      const parent = summary.parent === guid ? head : scan.entries[summary.parent]
      if (!parent) return changed()
      let task = summary
      if (!summary.membershipsKnown || !summary.titleKnown || !summary.completionKnown ||
          !summary.fieldsReported || checks.protectedBy(summary) === '待核实') {
        if (requests >= 18 || deadlineOf(context) - Date.now() < 8000) return pause()
        requests++
        try {
          task = await api.get(summary.guid)
        } catch (error) {
          if (error instanceof OperationGuardError || authFailure(error) || context.signal.aborted) throw error
          retainLimit(null)(error)
          if (!summary.membershipsKnown) throw new PluginError('未能核实子任务归属，请重试忽略')
          task = { ...summary, completionKnown: false }
        }
        if (task.parent !== summary.parent || !task.membershipsKnown ||
            summary.version && task.version && task.version !== summary.version) changed()
      }
      scan.batch.shift()
      const places = task.where.length ? visiblePlaces(account, task.where) : parent.places
      if (!places.length) continue
      const item = candidate(task, places)
      const duplicate = scan.entries[item.guid]
      if (duplicate) {
        if (duplicate.shape !== item.shape || duplicate.version !== item.version || duplicate.reason !== item.reason) changed()
        continue
      }
      const original = scan.previous?.[item.guid]
      if (scan.previous && (!original || original.shape !== item.shape ||
          original.version !== item.version && !item.reason && !item.done)) changed()
      if (original) {
        item.reason ||= original.reason
        item.claim = original.claim
        item.done ||= original.done
      }
      scan.entries[item.guid] = item
      // Counts are hints. Even an advertised leaf can have a nonempty first page.
      if (!head.parent) scan.queue.push(item.guid)
    }
    if (!head.parent && !scan.queue.length && !scan.previous && Object.keys(scan.entries).length) {
      scan.previous = scan.entries
      scan.entries = {}
      scan.queue.push(guid)
    }
  }
  if (scan.previous && Object.keys(scan.entries).length !== Object.keys(scan.previous).length) changed()
  if (deadlineOf(context) - Date.now() < 5000) return pause()
  return serial(context, namespace, async () => {
    await checks.check()
    const fresh = await readHead()
    if (fresh.shape !== head.shape || fresh.version !== head.version || fresh.claim !== head.claim ||
        JSON.stringify(fresh.places) !== JSON.stringify(head.places)) changed()
    await checks.check()
    const flags = (local.get(namespace + 'ignored') ?? {}) as Flags
    if (flags[guid]) throw new PluginError('这条任务已忽略')
    const tasks: string[] = []
    const kept: Record<string, number> = {}
    const undo = randomUUID()
    for (const item of head.parent ? [fresh] : [fresh, ...Object.values(scan.entries)]) {
      if (flags[item.guid] || excluded.has(item.guid) || item.done) continue
      const reason = checks.localReason(item.guid) || item.reason || (checks.claim(item.guid) !== item.claim ? '待核实' : '')
      if (reason) {
        if (item.guid === guid) throw new PluginError(blocked)
        kept[reason] = (kept[reason] ?? 0) + 1
        continue
      }
      const at = item.places[0]!
      const list = account.lists.find(list => list.id === at.list)
      const group = list?.groups.find(group => group.id === at.group && !group.missing)
      tasks.push(item.guid)
      flags[item.guid] = { scope: viewScope(context, account), undo, title: item.title, url: item.url, root: guid, parent: item.parent,
        where: item.places, listName: list?.name, groupName: group?.name, identity: account.profileIdentity }
    }
    context.signal.throwIfAborted()
    if (token && (local.get(key) as Cursor | undefined)?.token !== token) changed()
    const branch = Object.values(scan.entries).map(({ sample }) => ({
      ...sample, description: '', descriptionKnown: false, assignees: []
    }))
    await checks.commit(flags, [latest!, ...branch])
    if (token) local.delete(key)
    return { undo, tasks, kept }
  })
}
