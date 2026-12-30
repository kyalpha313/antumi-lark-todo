import { PluginError, PluginHostError } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { createHash, randomUUID } from 'node:crypto'
import { conversations, directoryFor, inProject, scope } from './config.js'
import type { Context } from './config.js'
import type { Account, AgentChoice, Board, ClaimFeedback, ClaimPreview, Directory, Family, Membership, Row } from './row.js'
import { attribute, dueText, guidOf, holder, limited, normalizeDescription, sessionOf, taskApi } from './todos.js'
import type { Task } from './todos.js'
import { rejectedWrite, type Lark } from './lark.js'
import { coolingOff, guardedLark, isLimit, OperationGuardError, regulatedLark, retainLimit, type OperationGuard, type Transport } from './rate.js'
import { agentCatalog, chooseAgent, createTarget } from './agents.js'
import { associationInventory } from './associations.js'
import { storage } from './storage.js'
import { BudgetError, deadlineOf } from './budget.js'
import { readPreferences } from './preferences.js'
import { changes, saveRows } from './board-changes.js'
import { checkSyncError, listBatch } from './list-batch.js'
import { ignoredSamples, latestBoardRow, listError, previousStatuses } from './reads.js'
import { readCatalog } from './read-catalog.js'
import { displayEvidence, viewEvidence, viewScope } from './view-evidence.js'
import { ignoreTree, ignoredRows, visibleEntry, visiblePlaces, type IgnoreEntry } from './ignore.js'
import { accessibleInView, matchesDetailVersion, mergeDetail, needsDetail, problemText, sessionEvidence, visibleLocation } from './view-projection.js'

export type Link = { id: string; stage: '进行中' | '待验收' | '已完成' | '已释放'; updated: number; summary?: string; list?: string }
type ResumePlan = {
  token: string; at: number; from: string; to: string; stamp: string; field: string
  sent?: boolean; observed?: number; observedFor?: string
}
type Move = { id: string; source: Membership | null; target: Membership; before: string; during: string; after: string; people: string; oldComment?: string }
type Pending = {
  id?: string; creating?: boolean; createdHere?: boolean; attempt?: string; path: string; title: string; agent: string; selectedAgent?: AgentChoice; move?: Move
  creationVersion?: string; expected: string; people: string; field: string; list?: string; attemptedAt?: number; number?: boolean; note?: boolean; start?: boolean; notify?: boolean
}
type BindingIntent = { version?: string; id: string; at: number; field: string; attempt?: string; snapshot: string; empty?: number[]; blocked?: boolean }
type StartRecord = { id: string; text: string; state: 'ready' | 'unknown' | 'rejected' }

type TitleHistory = { observed: string; prefix: string; manual?: string; pending?: { title: string; prefix: string } }
type ConversationState = { profile: string; managed: boolean; origin?: 'page'; theme?: string }
export const conversationKey = (id: string) => `v4:conversation:${id}`
export const linkKey = (profile: string, guid: string) => `${scope(profile)}link:${guid}`
const fail = (message: string): never => { throw new PluginError(message) }
export const problem = (error: unknown): string => error instanceof Error ? error.message : String(error)
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const briefly = (task: Task) => ({ id: task.guid, title: task.title, url: task.url })
const compare = (a: Membership, b: Membership) => a.list.localeCompare(b.list) || (a.group ?? '').localeCompare(b.group ?? '')
export const taskNumber = (task: Task, field: string): number | null => {
  const number = Number(attribute(task, field)?.number_value)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

export function fitTitle(input: string, limit: 100 | 200): string {
  const text = input.trim().replace(/[\uD800-\uDFFF]/gu, '�') || '飞书待办'
  if (text.length <= limit) return text
  let title = ''
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (title.length + segment.length > limit) break
    title += segment
  }
  return title.trimEnd() || '飞书待办'
}

export function work(context: Context, account: Account, lark: Lark, transport: Transport = regulatedLark, check?: OperationGuard, background = false) {
  const { host } = context
  const local = storage(context)
  const { profile, lists, sessionField } = account
  const { prefs } = readPreferences(account.prefs)
  const api = taskApi(guardedLark(context, profile, lark, transport, check), profile, context.signal)
  const checkCurrent = () => check?.()
  const verifyWrite = async <T>(verify: () => Promise<T> | T) => {
    try { return await verify() } catch (error) {
      // This check failed before the verification request, after the original write.
      if (error instanceof OperationGuardError && error.notDispatched) throw new OperationGuardError(error, false)
      throw error
    }
  }
  const namespace = scope(profile)
  const ignoreKey = `${namespace}ignored`
  const pendingKey = (guid: string) => `${namespace}pending:${guid}`
  const bindingWriteKey = (guid: string) => namespace + 'bind-write:' + guid
  const bindKey = (guid: string) => `${namespace}bind:${guid}`
  const claimVersionKey = (guid: string) => namespace + 'claim-version:' + guid
  const claimRevision = (guid: string) => {
    const stored = local.get(claimVersionKey(guid)) as number | { version: number; at: number } | undefined
    return typeof stored === 'object' ? stored : { version: stored ?? 0, at: 0 }
  }
  const claimVersion = (guid: string) => claimRevision(guid).version
  const bumpClaim = (guid: string) => local.set(claimVersionKey(guid), { version: claimVersion(guid) + 1, at: Date.now() })
  const feedbackKey = (guid: string) => namespace + 'claim-feedback:' + guid
  const claimFeedback = (guid: string): ClaimFeedback | undefined => {
    const feedback = local.get(feedbackKey(guid)) as ClaimFeedback | undefined
    if (feedback?.kind !== 'linked') return feedback
    const start = startRecord(guid)
    if (!start || feedback.conversation !== start.id) return feedback.startRetry
      ? { ...feedback, startRetry: false, message: '请打开原会话核对开工消息' } : feedback
    if (feedback.stage === '开工消息') return start.state === 'unknown' && feedback.startRetry
      ? { ...feedback, startRetry: false, message: '开工结果待核实，请打开原会话查看' } : feedback
    return { ...feedback, stage: '开工消息', message: start.state === 'unknown' ? '开工结果待核实，请打开原会话查看' : '可在原任务补发开工消息',
      ...(start.state !== 'unknown' ? { startRetry: true } : {}) }
  }
  const saveFeedback = (guid: string, feedback: ClaimFeedback) => {
    const current = { ...feedback, version: claimVersion(guid), sequence: (claimFeedback(guid)?.sequence ?? 0) + 1 }
    local.set(feedbackKey(guid), current)
    return current
  }
  const progress = (guid: string, stage: string) => saveFeedback(guid, { kind: 'unknown', stage, message: '上次操作结果待核实' })
  const startKey = (guid: string) => namespace + 'start:' + guid
  const startRecord = (guid: string): StartRecord | undefined => {
    const item = local.get(startKey(guid)) as StartRecord | undefined
    if (typeof item?.id === 'string' && item.id && typeof item.text === 'string' &&
      (item.state === 'ready' || item.state === 'unknown' || item.state === 'rejected')) return item
  }
  const releaseKey = (guid: string) => `${namespace}release:${guid}`
  const ignored = async () => (await local.get(ignoreKey) ?? {}) as Record<string, IgnoreEntry>
  const pending = async (guid: string): Promise<Pending | undefined> => {
    const value = local.get(pendingKey(guid)) as Pending | undefined
    if (!value) return undefined
    return { ...value, attempt: value.attempt ?? fingerprint([guid, value.id, value.attemptedAt, value.expected, value.people, value.field]),
      start: value.start === true, notify: value.notify === true, number: value.number === true, note: value.note === true,
      creating: value.creating !== undefined && value.creating !== false, createdHere: value.createdHere === true }
  }
  const bindingIntent = (guid: string) => local.get(bindingWriteKey(guid)) as BindingIntent | string | undefined
  const unresolvedWrite = (guid: string) => Boolean(bindingIntent(guid) || local.get(bindKey(guid)) ||
    local.get(releaseKey(guid)) || local.get(namespace + 'move:' + guid))
  const intended = (binding: BindingIntent | string | undefined) => typeof binding === 'string' ? binding : binding?.id

  const link = async (guid: string) => await local.get(linkKey(profile, guid)) as Link | undefined
  const resumeKey = (guid: string) => namespace + 'resume:' + guid
  const reviewSummary = (task: Task, record: Link) =>
    record.stage === '已完成' && !task.completedAt ? undefined : record.summary
  const setLink = (guid: string, id: string, stage: Link['stage'], summary?: string, list?: string) => {
    const previous = local.get(linkKey(profile, guid)) as Link | undefined
    const current = { id, stage, ...(summary === undefined ? {} : { summary }),
      ...((list ?? (previous?.id === id ? previous.list : undefined)) ? { list: (list ?? previous?.list)! } : {}) }
    if (previous && same({ ...previous, updated: 0 }, { ...current, updated: 0 })) return
    local.set(linkKey(profile, guid), { ...current, updated: Date.now() })
  }
  const updatePending = (guid: string, record: Pending) => local.set(pendingKey(guid), record)
  const owner = (task: Task) => holder(sessionOf(task, sessionField))
  const lastOwnerKey = (guid: string) => namespace + 'last-owner:' + guid
  type LastOwner = { id: string; field: string; version: string | null }
  const lastOwner = (guid: string) => local.get(lastOwnerKey(guid)) as LastOwner | undefined
  const observedPrefix = namespace + 'observed:'
  const signature = viewScope(context, account)
  const fresh = new Map<string, Task>()
  const dirty = new Set<string>()
  const openedAt = Date.now()
  const ownerKey = (guid: string) => namespace + 'verified-owner:' + guid
  type VerifiedOwner = { id: string | null; title?: string; version: number; field: string; at: number }
  const verifiedOwner = (guid: string) => {
    const proof = local.get(ownerKey(guid)) as VerifiedOwner | undefined
    return proof?.field === sessionField && proof.version === claimVersion(guid) ? proof : undefined
  }
  function noteOwner(task: Task, allowEmpty = false) {
    const guid = task.guid
    const id = owner(task)
    if (!task.fieldsReported || (!id && !(allowEmpty && isExplicitlyEmpty(task)))) return
    const record = local.get(linkKey(profile, guid)) as Link | undefined
    const feedback = claimFeedback(guid)
    if (!record && !feedback && !local.get(pendingKey(guid))) return
    const proof = verifiedOwner(guid)
    if (proof && proof.at > openedAt && !task.exact) return
    const prior = proof ? proof.id : feedback?.conversation ?? (record?.stage !== '已释放' ? record?.id : undefined)
    if (prior === id || (!id && prior === undefined)) return
    bumpClaim(guid)
    local.set(ownerKey(guid), { id, title: sessionOf(task, sessionField)?.split('｜')[0] ?? task.title, field: sessionField, version: claimVersion(guid), at: Date.now() })
  }
  const ancestry = new Map<string, Promise<Task>>()
  const titleNoticeKey = (id: string) => namespace + 'title-notice:' + id
  const retryKey = (id: string) => namespace + 'title-retry:' + id
  const manualKey = (id: string) => namespace + 'title-manual:' + id
  const manualStamp = (id: string, title: string) => fingerprint([signature, title, associationIds(id).sort()])
  // Retry diagnostics stay in the queue. Only a manual title conflict needs a task-row hint.
  const manualConflict = (id: string) => local.get(manualKey(id)) as { stamp: string; message: string } | undefined
  const manualBlocked = (id: string, title: string) => {
    const conflict = manualConflict(id)
    return !!conflict && conflict.stamp === manualStamp(id, title)
  }
  const titleHint = (id: string | null | undefined) => id && prefs.prefix === true ? manualConflict(id)?.message : undefined
  const titleNotice = (id: string) => local.get(titleNoticeKey(id)) as string | undefined
  const titleClaims = (id: string) => local.get(namespace + 'title-claims:' + id) as Record<string, number | null> | undefined
  const markTitle = (id: string) => {
    if (prefs.prefix === true && !titleNotice(id)) local.set(titleNoticeKey(id), '已发现任务关联或状态发生变化，等待后台更新会话名')
  }
  const fieldStamp = (task: Task) => {
    const field = attribute(task, sessionField)
    if (!task.fieldsReported || !field || sessionEvidence(task, sessionField) === undefined) return
    const id = owner(task)
    const changed = (previous: string) => {
      const claims = titleClaims(previous)
      // A successful sync already accounted for a task missing from this scope.
      if (!claims || Object.hasOwn(claims, task.guid)) markTitle(previous)
    }
    const cachedKey = namespace + 'title-task:' + task.guid
    const cached = local.get(cachedKey) as { task: Task } | undefined
    if (cached && (owner(cached.task) !== id || (task.completionKnown && cached.task.completedAt !== task.completedAt) || cached.task.title !== task.title)) {
      const previous = owner(cached.task)
      if (previous) changed(previous)
      local.delete(cachedKey)
    }
    const linked = local.get(linkKey(profile, task.guid)) as Link | undefined
    if (linked && linked.id !== id && linked.stage !== '已释放') changed(linked.id)
    if (id) {
      const claims = titleClaims(id)
      if (claims && (!Object.hasOwn(claims, task.guid) || (task.completionKnown && claims[task.guid] !== task.completedAt))) markTitle(id)
    }
    if (!id) return
    const last = lastOwner(task.guid)
    if (last?.field !== sessionField || last.id !== id || last.version !== task.version) {
      if (!last?.version || !task.version || last.field !== sessionField || BigInt(task.version) >= BigInt(last.version))
        local.set(lastOwnerKey(task.guid), { id, field: sessionField, version: task.version })
    }
    const key = observedPrefix + encodeURIComponent(id) + ':' + task.guid
    const previous = local.get(key) as { field?: string; afterRelease?: number } | undefined
    const afterRelease = linked?.stage === '已释放' ? linked.updated : undefined
    if (previous?.field !== sessionField || previous.afterRelease !== afterRelease)
      local.set(key, { id, field: sessionField, guid: task.guid, ...(afterRelease ? { afterRelease } : {}) })
  }
  const recall = (task: Task) => { dirty.add(task.guid); fresh.set(task.guid, task); fieldStamp(task); return task }
  const ancestor = (guid: string) => {
    const existing = ancestry.get(guid)
    if (existing) return existing
    const loaded = api.get(guid)
    ancestry.set(guid, loaded)
    return loaded
  }
  const directory = (at: Membership) => lists.find((list) => list.id === at.list)
  const position = (at: Membership): Membership => directory(at)?.groups.some((group) => group.id === at.group && group.default && !group.missing)
    ? { list: at.list, group: null } : at
  const positions = (task: Task) => task.where.map(position).sort(compare)
  const evidence = viewEvidence(context, account)
  const mapAt = (at: Membership) => {
    const where = position(at)
    const fallback = where.group === null ? directory(where)?.groups.find((group) => group.default && !group.missing && group.path !== undefined) : undefined
    return directoryFor(lists, fallback ? { ...where, group: fallback.id } : where)
  }
  const verifiedGroups = new Map<string, ReturnType<typeof api.groups>>()
  async function verifyDirectory(at: Membership) {
    const saved = mapAt(at)
    const list = directory(at)
    if (saved || !at.group || !list || list.hidden || list.missing) return saved
    let checked = verifiedGroups.get(at.list)
    if (!checked) {
      checked = api.groups(at.list)
      verifiedGroups.set(at.list, checked)
    }
    if (!(await checked).some(({ id }) => id === at.group)) return null
    return { path: list.path, ...(list.legacyFolder ? { legacyFolder: list.legacyFolder } : {}) }
  }
  const locations = (task: Task) => positions(task).filter((at) => {
    const list = directory(at)
    return list && !list.hidden && !list.missing
  })
  const whereHash = (where: Membership[]) => fingerprint([...where].sort(compare))
  const peopleHash = (task: Task) => fingerprint([task.parent, task.assignees])
  const snapshot = (task: Task) => fingerprint([positions(task), task.parent, task.assignees, task.completedAt, owner(task)])
  const sessionConsent = (field = sessionField) => `${namespace}session-consent:${field}`
  const numberConsent = `${namespace}number-consent`
  const countFields = async () => (await local.get(numberConsent) ?? {}) as Record<string, string>
  const usableSessionField = async (task: Task) => {
    if (!sessionField) fail('请先在设置中指定「Antumi 会话」文本字段')
    const field = attribute(task, sessionField)
    if (!field) {
      let failure: unknown
      for (const { list } of locations(task)) {
        try {
          if (await api.hasTextField(list, sessionField)) return
        } catch (error) {
          if (context.signal.aborted || error instanceof OperationGuardError) throw error
          retainLimit(null)(error)
          failure = error
        }
      }
      if (failure) throw failure
      fail('飞书没有向此任务提供可核实的「Antumi 会话」字段。请核对清单字段及任务权限')
    }
  }
  const assertAvailable = (task: Task, id?: string) => {
    const held = owner(task)
    if (held && held !== id) fail(`已被别的会话领取：${sessionOf(task, sessionField)}`)
    if (task.completedAt) fail('这条任务已经完成')
  }
  const get = async (guid: string) => {
    if ((await ignored())[guid]) fail('这条任务已忽略，请在「已忽略」里恢复')
    return recall(await api.get(guid))
  }
  const effective = async (task: Task, live = false, requireGroup = false): Promise<Membership[]> => {
    const visited = new Set([task.guid])
    while (!task.where.length && task.parent && !visited.has(task.parent)) {
      visited.add(task.parent)
      task = await (live ? api.get(task.parent) : ancestor(task.parent))
      const known = requireGroup ? locations(task).filter((at) => task.membershipsKnown && task.knownGroups.includes(at.list)) : locations(task)
      if (known.some((at) => mapAt(at)?.path || mapAt(at)?.legacyFolder)) return known
      // 有清单的上级若未映射，仍可向更高一级寻找工作目录。
      if (task.parent) {
        const next = task.parent
        task = { ...task, where: [], parent: next }
      }
    }
    return requireGroup ? locations(task).filter((at) => task.knownGroups.includes(at.list)) : locations(task)
  }
  async function workGuide(task: Task, chosen?: string) {
    const known = positions(task)
    const memberships = known.length ? known : await effective(task).catch(retainLimit([]))
    const present = new Set(memberships.map(({ list }) => list))
    const selected = chosen && present.has(chosen) ? chosen : present.size === 1 ? memberships[0]?.list : undefined
    const list = lists.find((item) => item.id === selected)
    return list?.guide ?? prefs.guide
  }

  async function family(task: Task) {
    if (task.children === 0) return { tasks: [] as Task[], complete: true, total: 0 }
    const rows = await api.children(task.guid)
    const related = rows.filter((row) => row.parent === task.guid)
    const total = Math.max(task.children ?? 0, rows.length)
    return { tasks: related, complete: related.length === total, total }
  }
  const base = (task: Task, location: Membership | null, hidden: boolean, record?: Link, retry?: Pending) => {
    const session = sessionOf(task, sessionField)
    const id = owner(task) ?? (!task.hasFields && record?.stage !== '已释放' ? record?.id : undefined)
    const stage: Row['stage'] = task.completedAt ? '已完成' : !id ? '待领取' :
      (record?.id === id && record.stage === '待验收') || (!record && session?.startsWith('[待验收] ')) ? '待验收' : '进行中'
    return {
      guid: task.guid, title: task.title, url: task.url, due: dueText(task.due, prefs.zone), completedAt: task.completedAt,
      version: task.version, where: positions(task), location, parent: task.parent, children: task.children, stage, verified: task.detail, groupKnown: task.groupKnown, ignored: hidden,
      claimVersion: claimVersion(task.guid), ...(task.fieldsReported && sessionField ? { claimOwner: owner(task), claimExact: task.exact } : {}),
      number: prefs.numbering === true && location ? taskNumber(task, directory(location)?.numberField ?? '') : null, pending: Boolean(retry), startRetry: false
    }
  }
  // These checks are scoped to a single read. A write never consumes display evidence.
  const summaryOwners = new Map<string, string>()
  const missingValue = (task: Task) => task.validFieldSource && !attribute(task, sessionField)
  const checkedOverlay = new WeakSet<Task>()
  const readable = new Map<string, boolean>()
  const unattached = new Set<string>()
  const fieldProblems = new Map<string, string>()
  const eligible = new WeakMap<Task, boolean>()
  const displayCandidate = (task: Task) => {
    if (!eligible.has(task)) eligible.set(task, canInferEmpty(task))
    return eligible.get(task) === true
  }
  async function checkDisplayFields(tasks: Task[], order: number, slice?: ReturnType<typeof listBatch>): Promise<Board['warning']> {
    const ids = new Set<string>()
    for (const task of tasks) {
      if (sessionField && (displayCandidate(task) || releaseCandidate(task))) for (const at of locations(task)) ids.add(at.list)
    }
    for (const list of ids) {
      if (readable.has(list)) continue
      try {
        readable.set(list, await api.hasTextField(list, sessionField, slice))
        if (slice?.paused) break
        if (readable.get(list)) evidence.noteField(list, order)
        else unattached.add(list)
      } catch (error) {
        if (context.signal.aborted || error instanceof OperationGuardError) throw error
        if (slice?.managed) checkSyncError(error)
        readable.set(list, false)
        fieldProblems.set(list, '无法读取清单字段，请检查飞书访问权限后重试。')
        if (isLimit(error) || error instanceof BudgetError)
          return { message: problemText(error), ...(isLimit(error) && error.retryAt ? { retryAt: error.retryAt } : {}) }
      }
    }
  }
  function priorSession(task: Task, record?: Link) {
    if (!missingValue(task)) return
    const proof = verifiedOwner(task.guid)
    return summaryOwners.get(task.guid) ?? (proof ? proof.id ?? undefined :
      record && record.stage !== '已释放' ? record.id : undefined)
  }
  const deniedDetails = new Set<string>()
  let previousRows: Map<string, Row> | undefined
  function previousStatus(task: Task) {
    if (!task.completionKnown || deniedDetails.has(task.guid) || unresolvedWrite(task.guid) ||
        local.get(pendingKey(task.guid)) || !locations(task).length ||
        (task.exact && (!task.validFieldSource || !!attribute(task, sessionField)))) return
    const old = (previousRows ??= previousStatuses(context, account)).get(task.guid)
    const list = old?.location?.list
    if (!old || (!old.verified && !old.statusDelayed) || old.ignored || old.pending || old.release ||
        old.claimVersion !== claimVersion(task.guid) || old.stage === '待核实' ||
        old.claimFeedback && old.claimFeedback.kind !== 'linked' ||
        old.parent !== task.parent || old.completedAt !== task.completedAt ||
        !list || !locations(task).some(at => at.list === list)) return
    return old
  }
  function displayStatus(task: Task, record?: Link, retain = true): {
    stage: Row['stage']; session: string | null; sessionKnown: boolean; prepareField?: boolean; statusDelayed?: boolean
  } {
    const raw = sessionEvidence(task, sessionField)
    const prior = raw === undefined ? priorSession(task, record) : undefined
    const unconfigured = !sessionField && task.completionKnown && !task.completedAt && noAssociationHistory(task)
    const candidate = raw === undefined && !prior && (unconfigured || displayCandidate(task))
    const sources = locations(task)
    const prepareField = candidate && (!sessionField || sources.length > 0 && sources.every(at => unattached.has(at.list)))
    const chooseList = candidate && !task.where.length && Boolean(task.parent)
    const inferred = candidate && (checkedOverlay.has(task) || sources.some(at => readable.get(at.list)))
    const session = raw === undefined ? prior ?? (inferred ? null : undefined) : raw
    if (retain && raw === undefined && !inferred && !prepareField && !chooseList && !releaseCandidate(task)) {
      // Keep only the previous business status and link. No write or claim
      // confirmation may use this row as evidence that the field is empty.
      const old = previousStatus(task)
      const chat = old?.conversation
      if (old && (!prior || holder(prior) === chat?.id) && !(old.stage === '待领取' && localReason(task.guid))) {
        return { stage: old.stage, session: chat ? chat.title + '｜' + chat.id : null,
          sessionKnown: false, statusDelayed: true as const }
      }
    }
    let stage: Row['stage']
    if (task.completedAt) stage = '已完成'
    else if (prepareField || chooseList) stage = '待领取'
    else if (!task.completionKnown || session === undefined) stage = '待核实'
    else if (!session) stage = '待领取'
    else if (record?.id === holder(session) ? record?.stage === '待验收' : session.startsWith('[待验收] ')) stage = '待验收'
    else stage = '进行中'
    return { ...(prepareField ? { prepareField } : {}), session: session ?? null, sessionKnown: session !== undefined && !prior, stage }
  }
  const row = async (task: Task, hidden: boolean, lookup?: Map<string, Row['conversation']>, strict = false,
    projection?: { observed: number; lists: Directory[]; parents?: Map<string, Task>; preview?: boolean; publishing?: boolean }): Promise<Row> => {
    if (!background && !projection?.preview) fieldStamp(task)
    const revision = claimRevision(task.guid)
    const olderRead = revision.at > openedAt
    if (!background && !olderRead && !projection?.preview) noteOwner(task, task.exact)
    const version = olderRead ? revision.version - 1 : claimVersion(task.guid)
    const [record, retry] = await Promise.all([link(task.guid), pending(task.guid)])
    const placement = projection ? visibleLocation(task, projection.lists, projection.parents) : undefined
    const preferred = placement ? placement.at : (await (strict ? effective(task) : effective(task).catch(retainLimit([]))))[0] ?? null
    const { session, sessionKnown, stage, prepareField, statusDelayed } = displayStatus(task, record, !projection?.publishing)
    const id = holder(session)
    let conversation: Row['conversation'] = null
    if (id && lookup) conversation = lookup.get(id) ?? { id, title: session?.split('｜')[0] ?? id, waiting: false, gone: !background }
    else if (id) {
      try {
        const { conversation: found } = await host.call('conversations.get', { id })
        conversation = { id, title: found.title, waiting: found.state === 'waiting', gone: false }
      } catch { conversation = { id, title: session?.split('｜')[0] ?? id, waiting: false, gone: true } }
    }
    const start = startRecord(task.guid)
    const startRetry = Boolean(start && start.id === id && start.state !== 'unknown')
    const feedback = !hidden && claimFeedback(task.guid)
    const changed = titleHint(id)
    const result = base(task, preferred, hidden, record, retry)
    const release = !olderRead && !hidden && task.where.some(at => readable.get(at.list)) ? releaseCandidate(task) : undefined
    const statusReason = release ? '任务已更新，未读到原会话。请在飞书确认关联是否已解除。' : stage === '待核实' && preferred ? fieldProblems.get(preferred.list) : undefined
    const ignoreOnly = stage === '待核实' && !retry && !id && !hidden && displayCandidate(task) &&
      locations(task).some(at => fieldProblems.has(at.list))
    return { ...result, stage, ...(statusDelayed ? { statusDelayed } : {}),
      ...(ignoreOnly ? { ignoreOnly } : {}), ...(release ? { release } : {}), ...(prepareField ? { prepareField } : {}), ...(statusReason ? { statusReason } : {}), verified: sessionKnown && task.completionKnown,
      claimOwner: sessionKnown ? id : undefined, claimExact: sessionKnown && task.exact,
      groupKnown: placement?.known ?? (preferred ? task.knownGroups.includes(preferred.list) || !task.where.length : task.groupKnown),
      ...(projection ? { observed: projection.observed } : {}),
      claimVersion: olderRead ? version : claimVersion(task.guid), pending: Boolean(retry) || startRetry, startRetry, conversation,
      ...(feedback ? { claimFeedback: feedback } : {}), ...(changed ? { titleNotice: changed } : {}) }
  }

  async function rowsFor(tasks: Task[], flags: Record<string, IgnoreEntry>, strict = false,
    projection?: { observed: number; lists: Directory[]; parents?: Map<string, Task>; preview?: boolean }): Promise<Row[]> {
    if (background) return limited(tasks, task => row(task, Boolean(flags[task.guid]), new Map(), strict, projection))
    const wanted = new Set<string>()
    for (const task of tasks) {
      const id = owner(task) ?? (missingValue(task) ? holder(priorSession(task, await link(task.guid)) ?? null) : null)
      if (id) wanted.add(id)
    }
    if (wanted.size <= 12) {
      const rows = new Map<string, Row['conversation']>()
      await limited([...wanted], async (id) => {
        try {
          const { conversation: found } = await host.call('conversations.get', { id })
          rows.set(id, { id, title: found.title, waiting: found.state === 'waiting', gone: false })
        } catch { /* 会话可能在另一台设备。 */ }
      })
      return limited(tasks, (task) => row(task, Boolean(flags[task.guid]), rows, strict, projection))
    }
    const rows = new Map<string, Row['conversation']>()
    try {
      for (const archived of [false, true]) {
        for await (const found of conversations(context, archived)) {
          if (wanted.has(found.id)) rows.set(found.id, { id: found.id, title: found.title, waiting: found.state === 'waiting', gone: false })
          if (rows.size === wanted.size) break
        }
        if (rows.size === wanted.size) break
      }
    } catch { /* 保留任务行与飞书记录的会话标题。 */ }
    return limited(tasks, (task) => row(task, Boolean(flags[task.guid]), rows, strict, projection))
  }

  const visibleMembership = (task: Task) => locations(task).length > 0 ? true : task.membershipsKnown ? false : undefined

  async function showAvailableChildren(tasks: Task[], flags: Record<string, IgnoreEntry>,
    inScope: (task: Task) => boolean | undefined = visibleMembership, slice?: ReturnType<typeof listBatch>) {
    const unique = new Map(tasks.map((task) => [task.guid, task]))
    const inherited = new Map<string, Task>()
    const visited = new Set<string>()
    let parents = tasks.filter((task) => flags[task.guid] && task.children !== 0)
    let incomplete = false
    let warning: Board['warning']
    let stopped = false
    function failed(error: unknown) {
      if (slice?.managed) checkSyncError(error)
      incomplete = true
      if (isLimit(error) || context.signal.aborted || error instanceof BudgetError) {
        stopped = true
        const retryAt = isLimit(error) ? error.retryAt : undefined
        warning = { message: problemText(error), ...(retryAt ? { retryAt } : {}) }
      }
    }
    const before = () => {
      if (deadlineOf(context) - Date.now() < 1700) throw new BudgetError(true)
      context.signal.throwIfAborted()
    }
    const sourceOf = (task: Task, parent?: Task) => task.where.length ? task : task.membershipsKnown ? parent : undefined
    const decision = (task: Task, parent?: Task) => {
      const source = sourceOf(task, parent)
      return source ? inScope(source) : task.membershipsKnown ? false : undefined
    }
    const omittedMembership = (a: Task, b: Task) => a.membershipsKnown && b.where.some(({ list }) =>
      !a.where.some((place) => place.list === list))
    const conflict = (a: Task, b: Task) => omittedMembership(a, b) || omittedMembership(b, a) ||
      a.parentKnown && b.parentKnown && a.parent !== b.parent ||
      a.where.some(({ list, group }) => a.knownGroups.includes(list) && b.knownGroups.includes(list) &&
        b.where.some((place) => place.list === list && place.group !== group))

    function combine(previous: Task, child: Task): Task {
      const membership = !previous.membershipsKnown && child.membershipsKnown ? child : previous
      const other = membership === child ? previous : child
      const extra = new Map(other.where.filter(({ list }) => other.knownGroups.includes(list)).map((at) => [at.list, at.group]))
      const places = membership.membershipsKnown ? membership.where : [
        ...membership.where, ...other.where.filter((at) => !membership.where.some(({ list }) => list === at.list))
      ]
      const where = places.map((at) => !membership.knownGroups.includes(at.list) && extra.has(at.list)
        ? { ...at, group: extra.get(at.list)! } : at)
      const knownGroups = where.map(({ list }) => list).filter((list) => membership.knownGroups.includes(list) || extra.has(list))
      return {
        ...child, ...previous, where, knownGroups, membershipsKnown: membership.membershipsKnown,
        groupKnown: where.length ? knownGroups.length === where.length : membership.membershipsKnown,
        ...(previous.parentKnown ? {} : { parent: child.parent, parentKnown: child.parentKnown }),
        ...((!previous.exact || !previous.completionKnown) && child.completionKnown ? { completedAt: child.completedAt, completionKnown: true } : {})
      }
    }

    async function verify(task: Task, parent?: Task, disputed = false) {
      if (!disputed && decision(task, parent) !== undefined) return task
      if (stopped) return
      try {
        before()
        const cached = slice?.sample(task)
        if (!cached && slice && !slice.reserve()) return
        const detail = cached ?? await api.get(task.guid)
        if (!cached) slice?.remember(detail)
        const verified = mergeDetail(task, detail)
        // Only the detail can settle a contradiction or confirm an empty membership.
        if ((!detail.membershipsKnown && !detail.where.length) || decision(verified, parent) === undefined) incomplete = true
        else return verified
      } catch (error) { failed(error) }
    }

    // A singly ignored child without its own list is absent from the list
    // endpoint. Keep its descendants discoverable under a visible ancestor.
    for (const [id, mark] of Object.entries(flags)) {
      if (stopped || unique.has(id) || !mark.parent || flags[mark.parent] || !visibleEntry(account, mark)) continue
      const source = unique.get(mark.parent)
      if (!source || !inScope(source)) continue
      try {
        before()
        const child = await ancestor(id)
        if (!child.membershipsKnown || child.parent !== source.guid || child.where.length || child.children === 0) continue
        unique.set(id, child)
        inherited.set(id, source)
        parents.push(child)
      } catch (error) { failed(error) }
    }

    while (parents.length && !stopped) {
      const branches = await limited(parents, async (parent) => {
        if (visited.has(parent.guid) || stopped) return []
        visited.add(parent.guid)
        const head = await verify(parent, inherited.get(parent.guid))
        if (!head || !decision(head, inherited.get(head.guid))) return []
        unique.set(head.guid, head)
        if (head.children === 0) return []
        const source = sourceOf(head, inherited.get(head.guid))!
        let confirmedSource: Promise<Task | undefined> | undefined
        const confirmInherited = () => confirmedSource ??= (async () => {
          if (source.groupKnown) return source
          const checked = await verify(source, undefined, true)
          if (!checked) return
          unique.set(checked.guid, checked)
          return inScope(checked) ? checked : undefined
        })()
        try {
          const children = await api.inventoryChildren(head.guid, before, slice)
          const distinct = new Map(children.map((task) => [task.guid, task]))
          if (!slice?.managed && head.children !== null && distinct.size < head.children) incomplete = true
          const confirmed = await limited([...distinct.values()], async (child) => {
            const previous = unique.get(child.guid)
            const disputed = previous ? conflict(previous, child) : false
            const task = previous ? combine(previous, child) : child
            const verified = await verify(task, source, disputed)
            if (!verified || !verified.completionKnown || verified.completedAt) {
              if (verified && !verified.completionKnown) incomplete = true
              unique.delete(child.guid)
              inherited.delete(child.guid)
              return null
            }
            if (verified.parent !== head.guid) {
              // Keep independently listed tasks in their confirmed location after a move.
              if (previous && inScope(verified)) unique.set(child.guid, verified)
              else unique.delete(child.guid)
              inherited.delete(child.guid)
              return null
            }
            const carried = !verified.where.length && verified.membershipsKnown ? await confirmInherited() : undefined
            if (!decision(verified, carried)) {
              unique.delete(child.guid)
              inherited.delete(child.guid)
              return null
            }
            unique.set(child.guid, verified)
            if (carried) inherited.set(child.guid, carried)
            else inherited.delete(child.guid)
            return flags[child.guid] && verified.children !== 0 && !visited.has(child.guid) ? verified : null
          })
          return confirmed.filter((task) => task !== null)
        } catch (error) { failed(error); return [] }
      })
      parents = branches.flat()
    }
    if (parents.length) incomplete = true
    return { tasks: [...unique.values()], inherited, incomplete, warning }
  }

  const recentCutoff = () => Date.now() - prefs.recent * 86_400_000
  const currentMode = (task: Task, mode: 'open' | 'done', cutoff: number) =>
    mode === 'done' ? (task.completedAt ?? 0) >= cutoff : !task.completedAt

  async function detail(guid: string): Promise<Row> {
    if ((await ignored())[guid]) fail('这条任务已忽略，请在「已忽略」里恢复')
    const observed = evidence.begin()
    const task = await api.get(guid)
    if (task.where.length && !locations(task).length) return fail('所属任务不可见')
    const listed = latestBoardRow(context, account, guid)
    if (listed && (listed.observed ?? 0) > observed) return listed
    evidence.remember(task, observed)
    const latest = evidence.get(guid)
    const selected = latest && latest.order > observed ? latest : { task, order: observed }
    const warning = await checkDisplayFields([selected.task], selected.order)
    if (warning) fail(warning.message)
    const result = await row(selected.task, false)
    return decorate({ ...result, observed: selected.order }, await ignored())
  }

  async function readThrough(rows: Row[], mode: 'open' | 'done' | 'ignored', catalog: Directory[], children = false, localOnly = false) {
    if (mode === 'ignored') return rows
    const cutoff = recentCutoff()
    const flags = await ignored()
    const recent = new Map<string, Row>()
    const edits = children ? changes(context, account) : {}
    for (const original of rows) {
      const change = edits[original.guid]
      const item = change && change.order > (original.observed ?? 0) ? change.row : original
      if (!item || children && item.parent !== original.parent) continue
      if (flags[item.guid]) continue
      const latest = evidence.get(item.guid)
      if (!latest || latest.order <= (item.observed ?? 0)) { recent.set(item.guid, item); continue }
      const task = latest.task
      if (children && task.parentKnown && task.parent !== item.parent) continue
      if (!children && item.where.length && task.membershipsKnown && !task.where.length && !task.parent) continue
      if ((children || currentMode(task, mode, cutoff)) && accessibleInView(task, catalog)) {
        if (missingValue(task) && locations(task).some(at => evidence.sawField(at.list, latest.order))) checkedOverlay.add(task)
        const result = await row(task, false, localOnly ? new Map() : undefined, false, { observed: latest.order, lists: catalog })
        if (localOnly && result.conversation) result.conversation.gone = false
        recent.set(item.guid, { ...result, ...(!task.membershipsKnown && !task.where.length ? {
          where: item.where, location: item.location, groupKnown: item.groupKnown
        } : {}) })
      }
    }
    return [...recent.values()].map(item => decorate(item, flags))
  }

  const sampleApplies = (task: Task, sample: NonNullable<ReturnType<typeof evidence.get>>, observed: number, reuseVersion: boolean) =>
    sample.order >= observed || reuseVersion && matchesDetailVersion(task, sample.task, sessionField)

  const safeSummary = (task: Task, observed: number, reuseVersion: boolean): Task => {
    const sample = evidence.get(task.guid)
    if (task.exact) return sample && sample.order > observed ? mergeDetail(task, sample.task) : task
    if (sample && sampleApplies(task, sample, observed, reuseVersion)) return mergeDetail(task, sample.task)
    const previous = sample?.task
    const priorOwner = previous && sessionEvidence(previous, sessionField)
    const given = sessionEvidence(task, sessionField)
    const localOwner = local.get(linkKey(profile, task.guid)) as Link | undefined
    const disputed = given !== undefined && (priorOwner !== undefined && priorOwner !== given ||
      given === null && localOwner && localOwner.stage !== '已释放')
    return disputed ? { ...task, fields: task.fields.filter((field) => field?.guid !== sessionField) } : task
  }

  async function enrich(tasks: Task[], observed: number, inspect: (task: Task) => boolean,
    { reuseVersion = true, batch, slice }: { reuseVersion?: boolean; slice?: ReturnType<typeof listBatch>; batch?: (tasks: Task[]) => Promise<void> } = {}) {
    for (const task of tasks) {
      const session = sessionOf(task, sessionField)
      if (session) {
        summaryOwners.set(task.guid, session)
        if (!background) fieldStamp(task)
      }
    }
    const resolved = new Map(tasks.map((task) => [task.guid, task]))
    const history = new Map(tasks.map((task) => [task.guid, evidence.get(task.guid)]))
    for (const id of slice?.denied ?? []) deniedDetails.add(id)
    const edited = slice?.managed ? changes(context, account) : {}
    const pending = tasks.filter((task) => {
      const sample = history.get(task.guid)
      if (slice?.managed) {
        const saved = slice.sample(task)
        const prior = !edited[task.guid] && slice.sample(task, true)
        const reusable = saved ?? (prior && matchesDetailVersion(task, prior, sessionField) ? prior : undefined)
        if (reusable) {
          if (!saved) slice.remember(reusable)
          resolved.set(task.guid, mergeDetail(task, reusable))
          return false
        }
        if (sample && sampleApplies(task, sample, observed, reuseVersion)) slice.remember(sample.task)
      }
      return !slice?.attempted.has(task.guid) && !(sample && sampleApplies(task, sample, observed, reuseVersion)) && inspect(task)
    }).sort((a, b) => (history.get(a.guid)?.order ?? 0) - (history.get(b.guid)?.order ?? 0))
    let warning: Board['warning']
    for (let start = 0; start < pending.length; start += 6) {
      if (!slice && deadlineOf(context) - Date.now() < 1700) {
        warning = { message: new BudgetError().message }
        break
      }
      const limit = await limited(pending.slice(start, start + 6), async (task) => {
        const latest = evidence.get(task.guid)
        if (latest && sampleApplies(task, latest, observed, reuseVersion)) return false
        try {
          if (slice && !slice.reserve()) return true
          const found = await api.get(task.guid)
          slice?.attempted.add(task.guid)
          if (slice?.managed) slice.remember(found)
          else evidence.remember(found, observed)
          resolved.set(task.guid, mergeDetail(task, found))
          return false
        } catch (error) {
          if (slice?.managed) checkSyncError(error)
          if (/\b(403|404)\b|forbidden|access.denied|permission.denied|无权限|权限不足|无权访问|任务不存在/i.test(String(error))) {
            deniedDetails.add(task.guid)
            slice?.denied.push(task.guid)
          }
          const stopped = isLimit(error) || context.signal.aborted || error instanceof BudgetError
          if (!stopped && slice) {
            slice.attempted.add(task.guid)
            if (slice.managed) slice.failed.push(task.guid)
          }
          if (stopped) warning = { message: problemText(error), ...(isLimit(error) && error.retryAt ? { retryAt: error.retryAt } : {}) }
          return stopped
        }
      })
      if (limit.some(Boolean)) break
      // Expose actions on the first usable rows, even while later batches are pending.
      if (slice) {
        warning = await checkDisplayFields(pending.slice(start, start + 6).map(t => resolved.get(t.guid)!), observed, slice)
        if (warning || slice.paused) break
      }
      await batch?.([...resolved.values()])
    }
    const items = [...resolved.values()].map((task) => safeSummary(task, observed, reuseVersion))
    if (!warning) warning = await checkDisplayFields(items, observed, slice)
    return { tasks: items, warning }
  }

  const hasConflict = (task: Task) => {
    const previous = evidence.get(task.guid)?.task
    const given = sessionEvidence(task, sessionField)
    const record = local.get(linkKey(profile, task.guid)) as Link | undefined
    return (previous && (sessionEvidence(previous, sessionField) !== given ||
      previous.completedAt !== task.completedAt || previous.parent !== task.parent ||
      previous.url !== task.url || !same(positions(previous), positions(task)))) ||
      (given === null && record && record.stage !== '已释放')
  }

  async function board(mode: 'open' | 'done' | 'ignored', publish: (board: Board) => Promise<void>, refresh: boolean, token?: string, managed?: ReturnType<typeof listBatch>) {
    const flags = await ignored()
    const visible = lists.filter((list) => !list.hidden && !list.missing)
    const cutoff = recentCutoff()
    const makeBoard = (rows: Row[], catalog = lists) => ({
      profile, lists: catalog, rows, recent: prefs.recent, zone: prefs.zone
    })
    if (mode === 'ignored') {
      const samples = ignoredSamples(context, account)
      const edits = changes(context, account)
      const rows = ignoredRows(account, flags).map(row => {
        const item = flags[row.guid]!
        const latest = samples.sample(row.guid)?.task
        if (!item.redacted && (edits[row.guid]?.order ?? 0) > samples.through && item.scope === signature) return row
        if (!item.redacted && latest?.titleKnown && locations(latest).length)
          return { ...row, title: latest.title, url: latest.url }
        if (!item.redacted && !item.where) return row
        return { ...row, title: '已忽略的任务（待核实）', url: null }
      })
      return { board: makeBoard(rows) }
    }

    const slice = managed ?? listBatch(context, account, mode, refresh, token, () => evidence.begin())
    const observed = slice.observed
    refresh = slice.refresh
    const ordered = (rows: Row[]) => rows.sort((a, b) => mode === 'done' ? (b.completedAt ?? 0) - (a.completedAt ?? 0) :
      (a.due ?? '9').localeCompare(b.due ?? '9') || a.title.localeCompare(b.title, 'zh-CN'))
    let members: Row[] = []
    const render = async (items: Task[], catalog = lists) => {
      const checked = items.map((task) => safeSummary(task, observed, !!managed || !refresh))
      const tasks = checked.filter((task) => currentMode(task, mode, cutoff) && !flags[task.guid] && accessibleInView(task, catalog))
      const byGuid = new Map(checked.map((task) => [task.guid, task]))
      const visibleIds = new Set(tasks.map(({ guid }) => guid))
      members = ordered(await rowsFor(tasks, flags, false, { observed, lists: catalog, parents: byGuid }))
      const top = mode === 'open' ? members.filter(task => !task.parent || !visibleIds.has(task.parent)) : members
      return makeBoard(top, catalog)
    }
    let lastProgress = 0
    let publishing = Promise.resolve()
    const report = (snapshot: () => Task[]) => {
      const now = Date.now()
      if (managed || now - lastProgress < 400) return publishing
      const tasks = snapshot()
      if (!tasks.length) return publishing
      lastProgress = now
      publishing = publishing.then(async () => publish(await render(tasks)))
      return publishing
    }
    const pause = async (items: Task[]) => ({
      board: { ...await render(items), partial: true as const, nextBatch: slice.checkpoint() }
    })
    const listed = await api.listTasks(visible.map(({ id }) => id), mode === 'done', token ? undefined : report, slice)
    if (slice.paused) {
      if (!background) for (const task of listed) if (owner(task)) fieldStamp(task)
      return pause(listed)
    }
    const inWindow = listed.filter((task) => !flags[task.guid] &&
      (currentMode(task, mode, cutoff) || mode === 'done' && !task.completionKnown))
    const resolved = await enrich(inWindow, observed, (task) => needsDetail(task, sessionField) || Boolean(hasConflict(task)), { reuseVersion: !!managed || !refresh, slice, batch: (tasks) => report(() => tasks) })
    if (slice.paused && !resolved.warning) return pause(resolved.tasks)
    // Group catalog work follows the first visible page and preserves user mappings.
    const catalog = resolved.warning ? { lists, problem: undefined, failed: new Set<string>() } : await readCatalog(context, account, api, resolved.tasks, refresh && !managed, slice)
    if (slice.paused && !resolved.warning && !catalog.problem) return pause(resolved.tasks)
    let tasks = resolved.tasks
    let partial = mode === 'done' && tasks.some((task) => !task.completionKnown)
    let warning = resolved.warning ?? (managed && !catalog.problem?.retryAt ? undefined : catalog.problem)
    const scopeFailure = (error: unknown) => {
      if (managed) checkSyncError(error)
      partial = true
      const retryAt = isLimit(error) ? error.retryAt : undefined
      if (!warning || retryAt) warning = { message: problemText(error), ...(retryAt ? { retryAt } : {}) }
    }
    if (mode === 'open') {
      const present = new Set(listed.map(({ guid }) => guid))
      const retries = [...new Set(['pending:', 'bind:', 'bind-write:', 'release:', 'move:'].flatMap(suffix =>
        local.keys(namespace + suffix).map(key => key.slice((namespace + suffix).length))))]
        .filter((guid) => !present.has(guid) && !flags[guid])
      const ignoredParents = listed.filter(({ guid }) => flags[guid])
      const promote = ignoredParents.some(task => task.children !== 0) || Object.entries(flags).some(([id, item]) =>
        item.parent && !flags[item.parent] && !present.has(id) && present.has(item.parent) && visibleEntry(account, item))
      if (resolved.warning) {
        partial = retries.length > 0 || promote
      } else {
        // Accumulate successful pending lookups even if a later lookup hits the shared cooldown.
        try {
          await limited(retries, async (guid) => {
            try {
              const cached = managed?.sample({ guid })
              if (managed && !cached && !slice.reserve()) return
              const task = cached ?? await api.get(guid)
              if (managed && !cached) slice.remember(task)
              if (!task.completionKnown || !task.membershipsKnown) partial = true
              if (!task.completedAt && (!managed || task.membershipsKnown && locations(task).length > 0)) tasks.push(task)
            } catch (error) {
              scopeFailure(error)
              retainLimit(null)(error)
            }
          })
        } catch (error) { scopeFailure(error) }
        if (promote) {
          if (warning?.retryAt || context.signal.aborted || deadlineOf(context) - Date.now() < 1700) partial = true
          else try {
            const promoted = await showAvailableChildren(tasks.concat(ignoredParents), flags, visibleMembership, slice)
            tasks = promoted.tasks
            partial ||= promoted.incomplete
            warning = promoted.warning ?? warning
          } catch (error) { scopeFailure(error) }
        }
      }
    }
    if (slice.paused && !warning) return pause(tasks)
    if (!managed) slice.finish()
    const board = await render(tasks, catalog.lists)
    if (managed) {
      const failed = new Set(managed.failed)
      for (const item of members) {
        if (item.location && catalog.failed.has(item.location.list)) {
          item.groupKnown = false
          item.statusReason = '分组未能核实，请检查清单权限。'
        }
        if (failed.has(item.guid) && !item.statusDelayed) {
          if (!item.conversation && !item.completedAt) item.stage = '待核实'
          item.verified = false
          item.statusReason = deniedDetails.has(item.guid) ? '无法访问任务详情，请检查任务是否仍可见。' : '暂时无法读取任务详情，请稍后重试。'
        }
      }
    }
    const families: Record<string, Family> = {}
    if (mode === 'open' && !warning) {
      const byGuid = new Map(tasks.map((task) => [task.guid, task]))
      const children = new Map<string, Task[]>()
      for (const task of tasks) if (task.parent) {
        if (!children.has(task.parent)) children.set(task.parent, [])
        children.get(task.parent)!.push(task)
      }
      for (const [parent, members] of children) {
        const head = byGuid.get(parent)
        if (!head || head.children !== members.length || members.some((task) => needsDetail(task, sessionField) || !task.parentKnown)) continue
        const visible = members.filter((task) => !flags[task.guid] && accessibleInView(task, catalog.lists))
        const rows = await rowsFor(visible, flags, false, { observed, lists: catalog.lists, parents: byGuid })
        families[parent] = { rows, complete: true, total: visible.length, done: visible.filter((task) => task.completedAt).length }
      }
    }
    if (warning) warning = { ...warning, message: listError(warning.message) }
    const samples = managed && Object.keys(flags).length ? {
      started: managed.started,
      tasks: Object.fromEntries(listed.filter(task => flags[task.guid] && currentMode(task, mode, cutoff))
        .map(task => [task.guid, displayEvidence(task, account)]))
    } : undefined
    return { ignored: samples, members, observed, board: { ...board, ...(warning ? { warning } : {}), ...(partial ? { partial: true } : {}),
      ...(mode === 'open' && !partial && !warning ? { familyRevision: observed } : {}) }, families }
  }

  async function childRows(guid: string, refresh = false): Promise<{ family: Family; observed: number }> {
    // The paginated child endpoint supplies the current membership even when older parent counts differ.
    const observed = evidence.begin()
    const [parent, flags] = await Promise.all([ancestor(guid), ignored()])
    if (!(await inboxPlaces(parent)).length) return fail('所属任务不可见')
    fieldStamp(parent)
    const listed = await api.inventoryChildren(guid, () => context.signal.throwIfAborted())
    const unique = [...new Map(listed.map((task) => [task.guid, task])).values()]
    const resolved = await enrich(unique.filter(task => !flags[task.guid] && accessibleInView(task, lists)), observed, (task) => needsDetail(task, sessionField) || Boolean(hasConflict(task)), { reuseVersion: !refresh })
    if (resolved.warning) fail(resolved.warning.message)
    const related = resolved.tasks.filter((task) => task.parent === guid && (task.membershipsKnown || locations(task).length))
    const current = new Map(resolved.tasks.map((task) => [task.guid, task]))
    const membership = unique.map((task) => current.get(task.guid) ?? task).filter((task) => task.parent === guid)
    const catalog = await readCatalog(context, account, api, related, false)
    const parents = new Map(related.map((task) => [task.guid, task]))
    parents.set(guid, parent)
    const rows = await rowsFor(related.filter((task) => accessibleInView(task, catalog.lists)), flags, false,
      { observed, lists: catalog.lists, parents })
    const visible = membership.filter((task) => !flags[task.guid] && accessibleInView(task, catalog.lists))
    return { observed, family: { rows, total: visible.length, done: visible.filter((task) => task.completedAt).length,
      complete: visible.every((task) => task.completionKnown && (task.membershipsKnown || locations(task).length > 0)) } }
  }

  const maskedParents = new WeakMap<Record<string, IgnoreEntry>, Set<string>>()
  function decorate(item: Row, flags: Record<string, IgnoreEntry>) {
    const parent = item.parent && flags[item.parent]
    // A raw count can include hidden or already ignored descendants.
    let parents = maskedParents.get(flags)
    if (!parents) {
      parents = new Set(Object.values(flags).flatMap(entry => entry.parent ? [entry.parent] : []))
      maskedParents.set(flags, parents)
    }
    const mask = lists.some(list => list.hidden || list.missing) || parents.has(item.guid)
    const root = parent && parent.root && flags[parent.root]
    const location = root && visibleEntry(account, root) && visiblePlaces(account, root.where ?? [])[0]
    const parentContext = parent && root && !root.redacted && root.scope === signature && location && parent.root && visibleEntry(account, parent) &&
      root.parent === null && root.undo === parent.undo
      ? { guid: parent.root, title: root.title, url: root.url, location } : undefined
    const { parentIgnored: _, parentContext: _prior, ...base } = item
    return { ...base, ...(parent && visibleEntry(account, parent) ? { parentIgnored: true } : {}),
      ...(parentContext ? { parentContext } : {}),
      ...(mask && item.children ? { children: null } : {}) }
  }

  type ReadLocation = { scope: string; at: number; places: Membership[] }
  const locationKey = namespace + 'inbox-location:'
  async function inboxPlaces(task: Task, live = false, preview = false) {
    const visited = new Set([task.guid])
    while (task.membershipsKnown && !task.where.length && task.parent && !visited.has(task.parent)) {
      const id = task.parent
      visited.add(id)
      const mark = (await ignored())[id]
      if (mark && !visibleEntry(account, mark)) return []
      // Do not look up an unknown ancestor across a restricted list boundary.
      const listed = latestBoardRow(context, account, id)
      const place = listed?.location && visiblePlaces(account, [listed.location])[0]
      if (!live && place) return [place]
      const proof = local.get(locationKey + id) as ReadLocation | undefined
      const known = proof?.scope === viewScope(context, account) && Date.now() - proof.at < 600_000
        ? visiblePlaces(account, proof.places) : []
      if (!live && known.length) return known
      if (preview) return visiblePlaces(account, mark?.where ?? [])
      if (lists.some(list => list.hidden || list.missing) && !mark?.where && !known.length &&
          !place && !evidence.get(id)?.task.where.some(at => locationsFor(at))) return []
      task = await (live ? api.get(id) : ancestor(id))
      if (live) fresh.set(id, task)
    }
    return task.membershipsKnown ? locations(task) : []
  }
  function locationsFor(at: Membership) {
    const list = directory(at)
    return list && !list.hidden && !list.missing
  }

  async function inboxTask(guid: string, includeIgnored: boolean, parent?: string | null) {
    const mark = (await ignored())[guid]
    if (Boolean(mark) !== includeIgnored || mark && !visibleEntry(account, mark)) return fail('待办范围已变化，请重新读取')
    const task = await ancestor(guid)
    const places = await inboxPlaces(task, false, true)
    if (!places.length || !includeIgnored && parent !== undefined && task.parentKnown && task.parent !== parent) return fail('所属任务不可见或已移动')
    return { task, places }
  }

  async function inboxDetail(guid: string, includeIgnored: boolean, parent?: string | null) {
    const signature = viewScope(context, account)
    const observed = evidence.begin()
    const { task, places } = await inboxTask(guid, includeIgnored, parent)
    // Only placement evidence can cross page calls. A child can inherit a
    // verified location without re-reading its parent or trusting page input.
    const at = Date.now()
    local.update(locationKey + guid, () => ({ scope: signature, at, places }),
      { prefix: locationKey, since: at - 600_000, limit: 128 })
    const flags = await ignored()
    const mark = flags[guid]
    if (mark) {
      const item = ignoredRows(account, flags).find(item => item.guid === guid)
      if (!item) return fail('所属任务不可见')
      return { row: { ...item, title: task.title, url: task.url, version: task.version }, description: task.description }
    }
    const warning = await checkDisplayFields([task], observed)
    if (warning) fail(warning.message)
    const item = await row(task, false, undefined, false, { observed, lists, preview: true })
    const current = decorate({ ...item, where: locations(task), location: item.location ?? places[0]! }, flags)
    const result = await viewFeedback(current)
    if (current.parent === null || latestBoardRow(context, account, guid)) {
      saveRows(context, account, signature, { [guid]: { order: observed, row: result } })
    }
    return { row: result, description: task.description }
  }

  async function previewFamily(family: Family) {
    const flags = await ignored()
    const visible = family.rows.filter(item => !flags[item.guid] && (!item.where.length || visiblePlaces(account, item.where).length))
    const rows = await Promise.all(visible.map(item =>
      viewFeedback(decorate({ ...item, where: visiblePlaces(account, item.where) }, flags))))
    return { ...family, rows, total: rows.length, done: rows.filter(item => item.completedAt).length }
  }

  async function inboxComments(guid: string, includeIgnored: boolean, parent?: string | null) {
    await inboxTask(guid, includeIgnored, parent)
    const comments = await api.comments(guid, () => context.signal.throwIfAborted())
    return comments.flatMap(comment => typeof comment.content === 'string' ? [normalizeDescription(comment.content)] : [])
  }

  const summaries: Record<string, string> = {}
  async function inboxFamily(guid: string) {
    const observed = evidence.begin()
    const { task: parent } = await inboxTask(guid, false)
    const flags = await ignored()
    const listed = await api.inventoryChildren(guid, () => context.signal.throwIfAborted())
    const unique = new Map(listed.map(task => [task.guid, task]))
    const items: Task[] = []
    let complete = true
    for (const summary of unique.values()) {
      if (flags[summary.guid] || summary.guid === guid) continue
      const task = safeSummary(summary, observed, true)
      if (!task.membershipsKnown || !task.titleKnown) { complete = false; continue }
      if (!accessibleInView(task, lists) || task.parent !== guid) continue
      if (summary.descriptionKnown && summary.description) summaries[task.guid] = summary.description
      items.push(task)
      complete &&= task.completionKnown
    }
    const rows = await rowsFor(items, flags, false, { observed, lists, preview: true, parents: new Map([[guid, parent]]) })
    return { observed, family: { rows: rows.map((item, index) => decorate({ ...item, where: locations(items[index]!) }, flags)),
      total: rows.length, done: rows.filter(item => item.completedAt).length, complete } }
  }

  function localReason(guid: string) {
    const feedback = claimFeedback(guid)
    if (local.get(pendingKey(guid)) || bindingIntent(guid) || local.get(bindKey(guid)) || local.get(namespace + 'move:' + guid) ||
        feedback?.kind === 'unknown' || feedback?.kind === 'conflict') return '领取待核实'
    const record = local.get(linkKey(profile, guid)) as Link | undefined
    if (record && record.stage !== '已释放') return record.stage
    if (verifiedOwner(guid)?.id || feedback?.conversation) return '已关联'
    return ''
  }

  async function ignore(guid: string, token?: string, expected?: { parent?: string | null; version?: string | null }) {
    return ignoreTree(context, account, api, guid, {
      async commit(flags, tasks) {
        for (const task of tasks) {
          fresh.set(task.guid, task)
          dirty.add(task.guid)
        }
        await publishChanges([], false, { flags, check: async () => { await checkCurrent() } })
        const order = changes(context, account)[guid]?.order
        if (order) evidence.remember(tasks[0]!, order)
      },
      check: checkCurrent, places: task => inboxPlaces(task, true), claim: claimVersion, localReason,
      protectedBy(task) {
        if (owner(task)) return sessionOf(task, sessionField)?.startsWith('[待验收] ') ? '待验收' : '进行中'
        if (!task.completionKnown || !task.titleKnown || task.exact && !task.validFieldSource ||
            sessionField && task.fields.filter(field => field?.guid === sessionField).length > 1 ||
            !sessionField && task.fields.some(f => typeof f?.text_value === 'string' && f.text_value.includes('｜')) ||
            sessionField && (missingValue(task) ? !completeOmission(task) : sessionEvidence(task, sessionField) !== null))
          return '待核实'
        return localReason(task.guid) || (!noAssociationHistory(task) ? '已关联' : '')
      }
    }, token, expected)
  }
  async function restore(guids: string[], undo?: string) {
    await checkCurrent()
    const flags = await ignored()
    const targets = [...new Set(guids)].filter(guid => flags[guid] && visibleEntry(account, flags[guid]!) && (undo === undefined || flags[guid]!.undo === undo))
    if (!targets.length) return { restored: [], skipped: guids.length }
    const samples = ignoredSamples(context, account)
    const edits = changes(context, account)
    const sync = local.get(namespace + 'sync') as { scope: string; run?: unknown } | undefined
    const inProgress = sync?.scope === signature && !!sync.run
    const tasks = new Map<string, Task>()
    const parents = new Map<string, Task>()
    const scopeCurrent = async () => {
      await checkCurrent()
      if (signature !== viewScope(context, account) || local.get(namespace + 'sync-paused'))
        fail('待办范围已变化，请重新读取')
    }
    await scopeCurrent()
    const restoreTask = async (guid: string) => {
      const detail = evidence.get(guid)
      const sample = detail && detail.order > samples.through ? detail : samples.sample(guid)
      // An immediate undo may reuse the exact ignore check. A newer complete
      // pass supersedes it even when that pass no longer contains the task.
      if (!inProgress && !flags[guid]?.redacted && sample && sample.order >= (edits[guid]?.order ?? 0) &&
          Date.now() >= sample.at && Date.now() - sample.at < 2500 && sample.task.membershipsKnown && sample.task.parentKnown &&
          sample.task.where.length && !needsDetail(sample.task, sessionField)) return sample.task
      return api.get(guid)
    }
    // Stage the entire selection first. Unknown membership or a denied read
    // leaves the flags intact, so retry never requires a list refresh.
    await limited(targets, async guid => {
      try {
        const task = await restoreTask(guid)
        if (!task.completionKnown || !task.titleKnown || !task.membershipsKnown ||
            task.exact && !task.validFieldSource) fail('任务状态或归属不明，请稍后重试')
        const visited = new Set([guid])
        let source = task
        while (!source.where.length && source.parent) {
          if (visited.has(source.parent)) fail('任务层级待核实，请稍后重试')
          visited.add(source.parent)
          source = await ancestor(source.parent)
          if (!source.membershipsKnown) fail('上级任务归属不明，请稍后重试')
          parents.set(source.guid, source)
        }
        if (locations(source).length) tasks.set(guid, task)
        else flags[guid]!.redacted = true
      } catch (error) {
        flags[guid]!.redacted = true
        throw error
      }
    }).catch(async (error: unknown) => {
      await scopeCurrent()
      local.set(ignoreKey, flags)
      throw error
    })
    await scopeCurrent()
    for (const [id, task] of parents) fresh.set(id, task)
    for (const [id, task] of tasks) {
      fresh.set(id, task)
      dirty.add(id)
      delete flags[id]
    }
    await publishChanges([], false, { flags, check: scopeCurrent })
    const affected = [...new Set([...tasks.values()].flatMap(task => task.parent ? [task.parent] : []))]
    return { restored: [...tasks.keys()], skipped: guids.length - tasks.size, ...(affected.length ? { affected } : {}) }
  }

  async function candidates(projects: string[] | null) {
    const visible = lists.filter((list) => !list.hidden && !list.missing)
    const selected = visible.filter((list) => projects === null || prefs.extra.includes(list.id) ||
      [null, ...list.groups.filter((group) => !group.missing).map((group) => group.id)]
        .some((group) => projects.some((project) => inProject(project, mapAt({ list: list.id, group })))))
    const flags = await ignored()
    const matching = (at: Membership) => selected.some((list) => list.id === at.list) &&
      (projects === null || prefs.extra.includes(at.list) || projects.some((project) => inProject(project, mapAt(at))))
    const observed = evidence.begin()
    const raw = await api.listTasks(selected.map((list) => list.id), false)
    const unknownGroup = (task: Task, list: string) => projects !== null && !task.knownGroups.includes(list) &&
      !prefs.extra.includes(list) && selected.find(({ id }) => id === list)?.groups.some((group) => group.path !== undefined)
    const needsScope = (task: Task) => task.where.some(({ list }) => unknownGroup(task, list))
    const projectScope = (task: Task) => {
      if (locations(task).some((at) => !unknownGroup(task, at.list) && matching(at))) return true
      return task.membershipsKnown && !needsScope(task) ? false : undefined
    }
    const resolved = await enrich(raw.filter(({ guid }) => !flags[guid]), observed, (task) =>
      needsDetail(task, sessionField) || needsScope(task) || Boolean(hasConflict(task)))
    for (const task of resolved.tasks) fieldStamp(task)
    const roots = raw.filter(({ guid }) => flags[guid])
    const promoted = resolved.warning?.retryAt && roots.some((task) => task.children !== 0)
      ? { tasks: resolved.tasks.concat(roots), inherited: new Map<string, Task>(), incomplete: true, warning: undefined }
      : await showAvailableChildren(resolved.tasks.concat(roots), flags, projectScope)
    const unresolved = promoted.tasks.filter((task) => !flags[task.guid] && needsScope(task) && projectScope(task) === undefined).map(({ guid }) => guid)
    const sourceOf = (task: Task) => promoted.inherited.get(task.guid) ?? task
    const found = promoted.tasks.filter((task) => !task.completedAt && projectScope(sourceOf(task)))
    const tasks = await limited(found.filter((task) => !flags[task.guid]), async (task) => ({
      ...briefly(task), where: locations(sourceOf(task)), groupKnown: sourceOf(task).groupKnown, parent: task.parent,
      children: lists.some(list => list.hidden || list.missing) && task.children ? null : task.children,
      due: dueText(task.due, prefs.zone), ...displayStatus(task, await link(task.guid))
    }))
    const uncertain = tasks.some(({ stage, groupKnown, sessionKnown, url }) => stage === '待核实' || !sessionKnown || !groupKnown || !url)
    const warning = promoted.warning ?? resolved.warning
    return { tasks, ignored: found.length - tasks.length, ...(unresolved.length ? { unresolved } : {}),
      ...(promoted.incomplete ? { partial: true } : {}), ...(warning ? { warning } : {}),
      ...(unresolved.length || uncertain ? { next: '按 GUID 使用 read_todo 核实任务状态、会话或分组' } : {}),
      ...(projects !== null && selected.length === 0 ? { note: '这个项目没有对应的清单。可在设置中绑定项目目录' } : {}) }
  }

  async function read(guid: string) {
    if ((await ignored())[guid]) fail('这条任务已忽略，请在「已忽略」里恢复')
    let observed = evidence.begin()
    let task = await api.get(guid)
    const superseded = () => Math.max(latestBoardRow(context, account, guid)?.observed ?? 0, evidence.get(guid)?.order ?? 0) > observed
    if (superseded()) {
      observed = evidence.begin()
      task = await api.get(guid)
    }
    if (!superseded()) {
      evidence.remember(task, observed)
      fieldStamp(task)
    }
    const warning = await checkDisplayFields([task], observed)
    if (warning) fail(warning.message)
    const [comments, flags, record, mapped] = await Promise.all([
      api.comments(guid).catch(retainLimit(null)), ignored(), link(guid), effective(task).catch(retainLimit([]))
    ])
    const guide = await workGuide(task, record?.list)
    const found = await family(task).catch((error: unknown) => {
      if (context.signal.aborted || error instanceof OperationGuardError) throw error
      return { tasks: [] as Task[], complete: false, total: task.children ?? 0 }
    })
    const scoped = found.tasks.filter(item => accessibleInView(item, lists) && (!flags[item.guid] || visibleEntry(account, flags[item.guid]!)))
    const available = scoped.filter(item => !flags[item.guid])
    const children = await enrich(available, observed, item => needsDetail(item, sessionField) || Boolean(hasConflict(item)))
    const related = children.tasks.filter(item => item.parent === guid && accessibleInView(item, lists))
    const review = record && record.id === owner(task) ? reviewSummary(task, record) : undefined
    const incomplete = !found.complete || related.length !== available.length || Boolean(children.warning)
    context.signal.throwIfAborted()
    return {
      ...briefly(task), where: positions(task), groupKnown: task.groupKnown, parent: task.parent && !flags[task.parent] ? task.parent : null,
      assignees: task.assignees, description: task.description, completedAt: task.completedAt,
      due: dueText(task.due, prefs.zone), ...displayStatus(task, record),
      ...(review ? { review } : {}),
      guide,
      numbers: prefs.numbering === true ? positions(task).flatMap((at) => {
        const list = directory(at)
        const number = list ? taskNumber(task, list.numberField) : null
        return list && number ? [{ list: list.id, name: list.name, number }] : []
      }) : [], comments: comments?.map(({ content }) => content) ?? [], commentsComplete: comments !== null, project: mapped.map((at) => ({ ...at, path: mapAt(at)?.path ?? null })),
      family: { ...(incomplete ? { warning: children.warning?.message ?? '子任务未全部读取，请按需刷新。' } : {}),
        tasks: await limited(related, async (item) => {
          const status = displayStatus(item, await link(item.guid))
          return { ...briefly(item), stage: status.stage, conversation: holder(status.session), ...(status.statusDelayed ? { statusDelayed: true } : {}) }
        }), ignored: scoped.length - available.length, complete: !incomplete,
        total: lists.some(list => list.hidden || list.missing) ? related.length + scoped.length - available.length : found.total }
    }
  }

  async function writeComment(guid: string, text: string) {
    const key = `${namespace}comment:${guid}:${fingerprint(text)}`
    const known = local.get(key)
    await checkCurrent()
    if (known === 'sent') return
    if (known === 'pending' || known === 'rejected') {
      if ((await api.comments(guid)).some(({ content }) => content === text)) {
        local.set(key, 'sent')
        return
      }
      if (known === 'pending') fail('上次评论结果仍待核实。请在飞书确认，插件未再次发送')
    }
    local.set(key, 'pending')
    try { await api.comment(guid, text) } catch (error) {
      if (rejectedWrite(error)) local.set(key, 'rejected')
      throw error
    }
    local.set(key, 'sent')
  }

  async function numbered(task: Task, list: Directory, maxKnown?: number, move?: string) {
    if (prefs.numbering !== true || !list.numberField || (await countFields())[list.id] !== list.numberField) return false
    if (task.completedAt || (await ignored())[task.guid] || task.where.length !== 1 || task.where[0]?.list !== list.id || !mapAt(task.where[0])?.path) return false
    const before = taskNumber(task, list.numberField)
    if (before && !move) return false
    const field = list.numberField
    const counter = `${namespace}number:${encodeURIComponent(list.id)}:${encodeURIComponent(field)}`
    const reservation = `${counter}:${task.guid}${move ? `:${move}` : ''}`
    let number = Number(await local.get(reservation)) || 0
    if (!number) {
      const maximum = maxKnown ?? await scanMaximum(list)
      number = Math.max(maximum, Number(await local.get(counter)) || 0) + 1
      if (!Number.isSafeInteger(number)) fail('编号超过安全范围')
      await checkCurrent()
      local.setMany([[counter, number], [reservation, number]])
    }
    const now = await get(task.guid)
    if (snapshot(now) !== snapshot(task)) fail('任务归属、负责人或领取情况已变化，未编号')
    const current = taskNumber(now, field)
    if (current === number) return false
    if (current && !move) return false
    if (current !== before) fail('编号已由其他操作更新，请核对后重试')
    await api.patch(task.guid, { custom_fields: [{ guid: field, number_value: String(number) }] })
    if (taskNumber(recall(await verifyWrite(() => api.get(task.guid))), field) !== number) fail('未能核实飞书编号')
    return true
  }

  async function scanMaximum(list: Directory) {
    const [open, done] = await Promise.all([api.tasks([list.id], false), api.tasks([list.id], true)])
    const details = await limited([...open, ...done], (task) => task.hasFields ? Promise.resolve(task) : api.get(task.guid))
    return details.reduce((max, item) => Math.max(max, taskNumber(item, list.numberField) ?? 0), 0)
  }

  async function authorizeNumbers() {
    const bindings = await countFields()
    for (const list of lists) {
      if (!list.numberField || list.hidden || list.missing) continue
      if (!(await api.listFields(list.id)).some(({ guid, type }) => guid === list.numberField && type === 'number'))
        fail(`「${list.name}」未找到指定的数字字段`)
      if (lists.some((other) => other.id !== list.id && other.numberField === list.numberField)) fail('不同清单需配置独立的数字字段')
      bindings[list.id] = list.numberField
    }
    if (!Object.keys(bindings).length) fail('请先为清单设置数字字段 GUID')
    await checkCurrent()
    local.set(numberConsent, bindings)
  }

  async function backfill() {
    const bindings = await countFields()
    const selected = lists.filter((list) => list.numberField && !list.hidden && !list.missing && bindings[list.id] === list.numberField)
    if (prefs.numbering !== true || !selected.length) return { written: 0, errors: [], authorized: false }
    const [tasks, completed, flags] = await Promise.all([api.tasks(selected.map(({ id }) => id), false), api.tasks(selected.map(({ id }) => id), true), ignored()])
    const full = await limited(tasks.concat(completed), (task) => task.hasFields && task.membershipsKnown ? Promise.resolve(task) : api.get(task.guid))
    const maximums = new Map(selected.map((list) => [list.id, full.filter((task) => task.where.some((at) => at.list === list.id))
      .reduce((max, task) => Math.max(max, taskNumber(task, list.numberField) ?? 0), 0)]))
    let written = 0
    const errors: { task: string; reason: string }[] = []
    for (const task of full) {
      if (task.completedAt || flags[task.guid] || await pending(task.guid) || unresolvedWrite(task.guid)) continue
      const list = selected.find(({ id }) => task.where[0]?.list === id)
      if (!list) continue
      try { if (await numbered(task, list, maximums.get(list.id))) written++ } catch (error) {
        errors.push({ task: task.guid, reason: problem(error) })
        if (isLimit(error) || error instanceof OperationGuardError || context.signal.aborted) break
      }
    }
    return { written, errors, authorized: true }
  }

  function moving(task: Task, source: Membership | null, target: Membership): Move {
    const before = positions(task)
    if (source && !before.some((at) => same(at, source))) fail('所选原清单已变化，请刷新后重试')
    if (!source && before.length) fail('请明确选择要移动的原清单')
    if (target.list !== source?.list && before.some((at) => at.list === target.list && !same(at, target)))
      fail('任务已在目标清单的另一个分组，请先确认该清单的分组调整')
    const during = [...before.filter((at) => at.list !== target.list), target]
    const after = during.filter((at) => !source || source.list === target.list || source.list !== at.list)
    const original = source ? directory(source) : undefined
    const old = original && taskNumber(task, original.numberField)
    return { id: randomUUID(), source, target, before: whereHash(before), during: whereHash(during), after: whereHash(after), people: peopleHash(task),
      ...(prefs.numbering === true && prefs.oldNumberComment === true && old && original?.id !== target.list ? { oldComment: `原编号：${original?.name} #${old}` } : {}) }
  }
  async function applyMove(task: Task, move: Move, id?: string) {
    assertAvailable(task, id)
    const assertPosition = (at: Task) => {
      assertAvailable(at, id)
      const where = whereHash(positions(at))
      if (peopleHash(at) !== move.people || ![move.before, move.during, move.after].includes(where)) fail('任务的负责人、父项或清单已变化，请重新核对')
      return where
    }
    const step = async (part: string, write: () => Promise<unknown>) => {
      const key = namespace + 'move-step:' + move.id + ':' + part
      if (local.get(key) === 'unknown') fail('上次移动结果待核实，请在飞书核对当前归属')
      await checkCurrent()
      local.set(key, 'unknown')
      try { await write() } catch (error) {
        if (rejectedWrite(error)) local.delete(key)
        throw error
      }
      const verified = recall(await verifyWrite(() => api.get(task.guid)))
      local.delete(key)
      return verified
    }
    let where = assertPosition(task)
    if (where === move.after) return task
    if (where !== move.during) {
      task = await step('add', () => api.add(task.guid, move.target))
      where = assertPosition(task)
      if (where !== move.during && where !== move.after) fail('还未核实目标清单和分组，原清单已保留')
    }
    const source = move.source
    if (where !== move.after && source && source.list !== move.target.list) {
      task = await step('remove', () => api.remove(task.guid, source.list))
      where = assertPosition(task)
    }
    if (where !== move.after) fail('飞书归属尚待核实，可重新读取并重试')
    return task
  }

  async function finishMove(task: Task, move: Move, number: boolean, note: boolean) {
    if (move.source?.list === move.target.list) return
    const target = directory(move.target)
    if (number === true && prefs.numbering === true && target) await numbered(task, target, undefined, move.id)
    if (note === true && prefs.numbering === true && prefs.oldNumberComment === true && typeof move.oldComment === 'string' && move.oldComment)
      await writeComment(task.guid, move.oldComment)
  }

  // An omitted value is usable only with a separate check of this list's field.
  // Never infer an empty field from a summary, a malformed response or an uncertain write.
  function completeOmission(task: Task) {
    if (!missingValue(task) || !task.version || !task.assigneesKnown ||
        !task.membershipsKnown || !task.groupKnown || !task.completionKnown || task.completedAt ||
        (task.where.length ? !locations(task).length : !task.parent)) return false
    return true
  }

  function canInferEmpty(task: Task, ownBinding?: string) {
    return completeOmission(task) && noAssociationHistory(task, ownBinding)
  }

  // A newer revision can prompt a user check, never an automatic release.
  function releaseCandidate(task: Task) {
    if (!sessionField || !completeOmission(task) || !task.where.length) return
    const guid = task.guid
    const last = lastOwner(guid)
    const record = local.get(linkKey(profile, guid)) as Link | undefined
    const proof = verifiedOwner(guid)
    if (!last?.version || last.field !== sessionField || BigInt(task.version!) <= BigInt(last.version) ||
        (record && (record.id !== last.id || record.stage === '已释放')) || (proof && proof.id !== last.id) ||
        summaryOwners.has(guid) || bindingIntent(guid) || local.get(bindKey(guid)) || local.get(pendingKey(guid)) ||
        local.get(namespace + 'move:' + guid) || startRecord(guid)) return
    return { holder: last.id, version: task.version! }
  }

  async function confirmReleased(guid: string, holder: string, version: string) {
    const readEmpty = async () => {
      const task = await get(guid)
      const candidate = releaseCandidate(task)
      if (!candidate || candidate.holder !== holder || candidate.version !== version)
        fail('任务或会话关联已变化，请刷新后再操作')
      await usableSessionField(task)
      return task
    }
    const first = await readEmpty()
    const second = await readEmpty()
    if (snapshot(first) !== snapshot(second)) fail('任务归属已变化，请重新核对')
    await checkCurrent()
    if (releaseCandidate(second)?.holder !== holder) fail('会话状态已经变化，请刷新后再操作')
    setLink(guid, holder, '已释放')
    bumpClaim(guid)
    local.delete(feedbackKey(guid))
    local.delete(ownerKey(guid))
    local.delete(lastOwnerKey(guid))
    markTitle(holder)
  }

  function noAssociationHistory(task: Task, ownBinding?: string) {
    if (!sessionField && task.fields.some(f => typeof f.text_value === 'string' && f.text_value.includes('｜'))) return false
    const intent = bindingIntent(task.guid)
    if (intent && (!ownBinding || typeof intent === 'string' || intent.blocked || intent.id !== ownBinding ||
        intent.field !== sessionField || intent.snapshot !== snapshot(task) || intent.version !== task.version)) return false
    const guid = task.guid
    const record = local.get(linkKey(profile, guid)) as Link | undefined
    const binding = local.get(bindKey(guid)) as { id?: string } | undefined
    if (record && record.stage !== '已释放' || verifiedOwner(guid)?.id ||
        (binding && (!ownBinding || binding.id !== ownBinding)) || local.get(namespace + 'move:' + guid) ||
        (claimFeedback(guid)?.conversation && claimFeedback(guid)?.conversation !== ownBinding) || summaryOwners.has(guid)) return false
    const previous = evidence.get(guid)?.task
    if (previous && owner(previous)) return false
    return !local.keys(observedPrefix).some(key => {
      if (!key.endsWith(':' + guid)) return false
      const seen = local.get(key) as { field?: string; afterRelease?: number } | undefined
      return seen?.field === sessionField && (record?.stage !== '已释放' || seen.afterRelease === record.updated)
    })
  }

  const isExplicitlyEmpty = (task: Task) => {
    const field = attribute(task, sessionField)
    return task.exact && task.fieldsReported && field !== undefined && (field.text_value === '' || field.text_value === null) &&
      task.membershipsKnown && task.assigneesKnown && task.completionKnown && !task.completedAt
  }
  async function verifiedEmpty(task: Task, version?: string, id?: string) {
    if (isExplicitlyEmpty(task)) return true
    if (!version || version !== task.version || !canInferEmpty(task, id) || !task.where.length) return false
    await usableSessionField(task)
    return true
  }
  // Only a fresh, explicit verification may restart an uncertain write after an edit.
  // The signature covers all memberships (including hidden ones), parent, people and owner.
  async function restartVerification(task: Task, id: string, attempt?: string) {
    const prior = bindingIntent(task.guid)
    if (!prior || typeof prior === 'string' || prior.blocked || prior.attempt !== attempt ||
        prior.id !== id || prior.field !== sessionField || !prior.version || !task.version ||
        BigInt(task.version) <= BigInt(prior.version) || prior.snapshot !== snapshot(task) ||
        !task.where.length || !completeOmission(task) || coolingOff(context, profile)) return
    await usableSessionField(task)
    await checkCurrent()
    local.set(bindingWriteKey(task.guid), { ...prior, version: task.version, empty: [] })
  }

  async function checkOriginal(guid: string, task: Task, retry: Pending, twoReads = true) {
    const binding = bindingIntent(guid)
    if (!retry.id || !retry.attempt || retry.field !== sessionField || !binding || intended(binding) !== retry.id ||
      (typeof binding !== 'string' && (binding.blocked || binding.field !== sessionField || binding.attempt !== retry.attempt || binding.snapshot !== snapshot(task))) ||
      peopleHash(task) !== retry.people || whereHash(positions(task)) !== (retry.move?.after ?? retry.expected) ||
      !(await verifiedEmpty(task, typeof binding === 'string' ? undefined : binding.version, retry.id)))
      return undefined
    if (coolingOff(context, profile)) return undefined
    const pinned = local.get(conversationKey(retry.id)) as ConversationState | undefined
    if (pinned?.profile !== profile) return undefined
    const { conversation } = await host.call('conversations.get', { id: retry.id })
    if (conversation.archived || conversation.agent !== (retry.selectedAgent?.kind ?? retry.agent) || !conversation.projects.includes(retry.path)) return undefined
    if (!task.where.length && task.parent) {
      const inherited = await effective(task, true)
      if (inherited.length !== 1 || (await verifyDirectory(inherited[0]!))?.path !== retry.path) return undefined
    }
    const now = Date.now()
    const record: BindingIntent = typeof binding === 'string'
      ? { id: retry.id, at: now, field: sessionField, attempt: retry.attempt, snapshot: snapshot(task) } : binding
    if (twoReads) {
      await checkCurrent()
      const empty = (record.empty ?? []).filter((at) => now - at < 300_000)
      if (!empty.length || now > empty.at(-1)!) empty.push(now)
      local.set(bindingWriteKey(guid), { ...record, empty: empty.slice(-2) })
      return empty.length >= 2 ? { ...record, empty: empty.slice(-2) } : undefined
    }
    return (record.empty?.length ?? 0) >= 2 && now - record.empty!.at(-1)! < 300_000 ? record : undefined
  }

  const candidate = (chat: { title: string; agent: string; archived: boolean; projects: string[]; plugin?: string; createdAt: number; profileName: string | null }, retry: Pending) =>
    !chat.archived && chat.title === retry.title && chat.agent === (retry.selectedAgent?.kind ?? retry.agent) && chat.projects.includes(retry.path) &&
    (!chat.plugin || chat.plugin === manifest.id) && chat.createdAt >= (retry.attemptedAt ?? Number.MAX_SAFE_INTEGER)

  async function recoveryAgentMatches(retry: Pending) {
    const selection = retry.selectedAgent
    if (!selection?.profileId) return true
    const catalog = await agentCatalog(context)
    const matching = catalog.choices.filter(({ profileName, kind }) => profileName === selection.profileName && kind === selection.kind)
    return !catalog.error && matching.length === 1 && matching[0]?.profileId === selection.profileId
  }

  async function previewAt(task: Task, retry?: Pending, requested?: { source: Membership | null; target: Membership | null }, includeRecovery = true): Promise<ClaimPreview & { selectedAgent: AgentChoice | null }> {
    const held = owner(task)
    const conflict = retry && held && held !== retry.id ? `已被别的会话领取：${sessionOf(task, sessionField)}` : null
    if (!conflict) assertAvailable(task, retry?.id)
    const known = await effective(task, false, true)
    if (!task.membershipsKnown || !task.groupKnown) fail('任务的清单或分组待核实，请刷新后重新预览')
    const original = locations(task)
    if (task.where.length && !original.length) fail('任务不在可见清单内，请检查清单设置')
    const source = retry?.move ? retry.move.source : requested ? requested.source : original.length === 1 ? original[0]! : null
    const target = retry?.move?.target ?? (requested ? requested.target : source)
    const inferred = !held && !isExplicitlyEmpty(task)
    const needsList = inferred && !original.length
    if (inferred) {
      if (!sessionField || !canInferEmpty(task, retry?.id))
        fail('请在设置 → 连接中检查会话字段，并核对任务归属、负责人和完成状态')
      if (original.length) await usableSessionField(task)
      if (retry?.id && bindingIntent(task.guid) && !(await checkOriginal(task.guid, task, retry, false)))
        fail('请先核实原领取结果，避免重复写入')
    }
    if (!retry && source && !original.some(at => same(at, source))) fail('原清单已变化，请重新选择')
    const destination = target ?? (!needsList && !original.length && known.length === 1 ? known[0] : undefined)
    const mapped = destination ? await verifyDirectory(destination) : null
    const path = retry?.path ?? (original.length && !source ? null : mapped?.path ?? null)
    const prior = retry ? retry.note === true && prefs.numbering === true && prefs.oldNumberComment === true && typeof retry.move?.oldComment === 'string' ? retry.move.oldComment : undefined
      : requested?.target && !same(source, target) && target && path ? moving(task, source, target).oldComment : undefined
    const firstWrite = await local.get(sessionConsent()) !== true
    const targetList = target ? directory(target) : null
    const ambiguous = Boolean(target && positions(task).some((at) => at.list !== target.list && at.list !== source?.list))
    const numberWrite = Boolean(!ambiguous && prefs.numbering === true && (!retry || retry.number === true) &&
      targetList?.numberField && (await countFields())[targetList.id] === targetList.numberField && source?.list !== target?.list)
    const recovery = retry?.creating && !retry.id ? [] as NonNullable<ClaimPreview['recovery']> : null
    let recoveryBlocked = false
    if (recovery && includeRecovery && !conflict && retry) {
      const distinguishable = await recoveryAgentMatches(retry)
      for await (const chat of conversations(context, false, true)) if (candidate(chat, retry)) {
        if (!distinguishable || chat.profileName !== (retry.selectedAgent?.profileName ?? null)) recoveryBlocked = true
        else recovery.push({ id: chat.id, title: chat.title, createdAt: chat.createdAt })
      }
    }
    const retryBinding = Boolean(retry && !held && bindingIntent(task.guid) && (!includeRecovery || (await checkOriginal(task.guid, task, retry, false))))
    const originalAgent = Boolean(retry?.id || retry?.creating)
    const selected = originalAgent ? { choice: retry?.selectedAgent, error: '' } : chooseAgent(await agentCatalog(context), prefs.agent)
    const agent = originalAgent ? retry!.agent : selected.choice?.key ?? prefs.agent
    return { ...(inferred ? { inferredVersion: task.version!, needsList } : {}), token: fingerprint([profile, task.guid, inferred ? task.version : null, retry?.attempt ?? null, account.revision, sessionField, snapshot(task), source, target, path, agent, selected.choice ?? null, firstWrite, numberWrite, prior]),
      path, agent, agentLabel: selected.choice?.label ?? agent, agentError: selected.error, selectedAgent: selected.choice ?? null, recoveryBlocked,
      start: prefs.start === true && (!retry || retry.start === true), original, source, target, pending: Boolean(retry), firstWrite, sessionReady: Boolean(sessionField),
      numberWrite, oldNumberComment: prior ?? null, recovery, conflict, retryBinding, ...(retry?.attempt ? { attempt: retry.attempt } : {}), ...(conflict && held ? { holder: held } : {}) }
  }

  const preview = async (guid: string, requested?: { source: Membership | null; target: Membership | null }) =>
    previewAt(await get(guid), await pending(guid), requested)

  async function bind(task: Task, id: string, title: string, requireConsent: boolean, prechecked = false, verifyScope?: (current: Task) => Promise<void>, attempt?: Pending, authorizeRetry = false, confirmedVersion?: string) {
    assertAvailable(task, id)
    if (owner(task) === id) { if (local.get(bindingWriteKey(task.guid))) local.delete(bindingWriteKey(task.guid)); return task }
    if (!prechecked) await usableSessionField(task)
    if (requireConsent && await local.get(sessionConsent()) !== true) fail('请先确认向飞书写入「Antumi 会话」字段')
    const now = await get(task.guid)
    assertAvailable(now, id)
    if (snapshot(task) !== snapshot(now)) fail('任务刚刚发生变化，请重新读取后重试')
    if (verifyScope) await verifyScope(now)
    if (confirmedVersion && (now.version !== confirmedVersion || !canInferEmpty(now, id))) fail('任务或关联状态已变化，请重新核对后领取')
    if (!confirmedVersion && !isExplicitlyEmpty(now)) fail('飞书没有向此任务提供可核实的「Antumi 会话」字段或完成状态')
    const write = bindingWriteKey(task.guid)
    if (owner(now) === id) { if (local.get(write)) local.delete(write); return now }
    if (local.get(write) && (!authorizeRetry || (attempt && !(await checkOriginal(task.guid, now, attempt, false)))))
      fail('上次会话关联结果待核实，请核对飞书，避免重复写入')
    if (authorizeRetry) {
      const latest = await get(task.guid)
      if (owner(latest) === id) { local.delete(write); return latest }
      assertAvailable(latest, id)
      if (snapshot(latest) !== snapshot(now) || !(await verifiedEmpty(latest, confirmedVersion, id))) fail('任务刚刚发生变化，请核实后再继续')
    }
    await checkCurrent()
    const value = `${title}｜${id}`
    const intent: BindingIntent = { id, version: now.version ?? undefined, field: sessionField, at: Date.now(), snapshot: snapshot(now),
      ...(attempt?.attempt ? { attempt: attempt.attempt } : {}) }
    local.set(write, intent)
    try { await api.patch(task.guid, { custom_fields: [{ guid: sessionField, text_value: value }] }) } catch (error) {
      if (rejectedWrite(error)) local.delete(write)
      throw error
    }
    const verified = recall(await verifyWrite(() => api.get(task.guid)))
    if (owner(verified) !== id) fail('飞书没有确认会话关联')
    local.delete(write)
    return verified
  }

  function pin(id: string, managed: boolean) {
    const key = conversationKey(id)
    const current = local.get(key) as ConversationState | undefined
    if (current && current.profile !== profile) fail('此会话关联了另一个飞书账号')
    if (!current) local.set(key, { profile, managed, ...(managed ? { origin: 'page' } : {}) })
  }

  function themeFor(id: string, theme: string) {
    const key = conversationKey(id)
    const state = local.get(key) as ConversationState | undefined
    if (state && state.theme === undefined) local.set(key, { ...state, theme: stripPrefix(theme) })
  }

  async function executeClaimPage(guid: string, input: { token: string; source: Membership | null; target: Membership | null; confirm: boolean; existing?: string; skipComment?: boolean; retryBinding?: boolean }) {
    if (claimFeedback(guid)?.kind !== 'linked') progress(guid, '核对任务')
    let task = await get(guid)
    let retry = await pending(guid)
    const before = claimFeedback(guid)
    await checkCurrent()
    if (!retry && before?.kind === 'linked' && owner(task) === before.conversation)
      return { conversation: before.conversation!, title: before.title ?? task.title, problem: null, feedback: before }
    if (local.get(namespace + 'move:' + guid)) fail('此任务有未完成的工具归属变更，请在原会话核对并完成移动')
    if (local.get(bindKey(guid))) fail('此任务有未核实的会话领取，请回到原会话重试')
    const plan = await previewAt(task, retry, input, false)
    if (plan.conflict) fail(plan.conflict)
    if (plan.agentError) fail(plan.agentError + '。请到「设置 → 连接 → 新会话使用」核对')
    if (plan.token !== input.token) fail('任务或设置已变化，请重新预览领取范围')
    if (!plan.path) return fail('请先选择已映射项目目录的清单和分组')
    let confirmedVersion = plan.inferredVersion
    if (plan.firstWrite && !input.confirm) fail('请确认将「Antumi 会话」写入飞书')
    if (!sessionField) fail('请先在设置中指定「Antumi 会话」文本字段')
    if (!retry) {
      const move = plan.target && !same(plan.source, plan.target) ? moving(task, plan.source, plan.target) : undefined
      if (!move && !confirmedVersion) await usableSessionField(task)
      if (move && !(await api.listFields(move.target.list)).some(({ guid, type }) => guid === sessionField && type === 'text'))
        fail('目标清单尚未提供「Antumi 会话」文本字段')
      const list = plan.target?.list ?? (!task.where.length ? (await effective(task))[0]?.list : undefined)
      const title = fitTitle(prefs.prefix === true ? stageTitle(task, '进行中', list) : task.title, 100)
      await checkCurrent()
      bumpClaim(guid)
      retry = { attempt: randomUUID(), path: plan.path, title, agent: plan.agent, ...(list ? { list } : {}),
        expected: whereHash(positions(task)), people: peopleHash(task), field: sessionField,
        ...(move ? { move } : {}), start: prefs.start, notify: prefs.notify, number: plan.numberWrite, note: Boolean(plan.oldNumberComment) }
      await updatePending(guid, retry)
    }
    const stored = retry
    if (stored.field !== sessionField) fail('会话字段设置已变化，请恢复原字段后重试')
    const current = await get(guid)
    if (snapshot(current) !== snapshot(task)) fail('任务刚刚发生变化，请重新预览后重试')
    if (confirmedVersion && (current.version !== confirmedVersion || !canInferEmpty(current, stored.id)))
      fail('任务或关联状态已变化，请重新核对后领取')
    task = current
    assertAvailable(task, stored.id)
    if (plan.firstWrite) await local.set(sessionConsent(), true)
    if (stored.move) {
      if (plan.pending && !(await api.hasTextField(stored.move.target.list, sessionField)))
        fail('目标清单尚未提供「Antumi 会话」文本字段，请先在设置 → 连接中准备')
      progress(guid, '核对并移动清单归属')
      task = await applyMove(task, stored.move, stored.id)
      progress(guid, '同步编号与旧号评论')
      await finishMove(task, stored.move, stored.number === true, stored.note === true && !input.skipComment)
      if (confirmedVersion) {
        task = await get(guid)
        if (whereHash(positions(task)) !== stored.move.after || peopleHash(task) !== stored.people ||
            !(await verifiedEmpty(task, task.version ?? undefined, stored.id))) fail('移动后任务或关联状态已变化，请重新核对')
        confirmedVersion = isExplicitlyEmpty(task) ? undefined : task.version!
      }
    } else if (whereHash(positions(task)) !== stored.expected || peopleHash(task) !== stored.people) fail('任务归属或负责人已经变化，请核对后处理')
    if (!stored.creating && !stored.id) stored.creationVersion = task.version ?? undefined
    if (stored.creating && !stored.id) {
      if (!input.existing) return fail('上次创建会话的结果待核实。请选择核对过的已有会话，避免重复创建')
      const { conversation } = await host.call('conversations.get', { id: input.existing })
      if (!candidate(conversation, stored) || conversation.profileName !== (stored.selectedAgent?.profileName ?? null) || !(await recoveryAgentMatches(stored)))
        fail('所选会话与待核实的领取记录不符，或无法区分原智能体配置')
      await checkCurrent()
      stored.id = conversation.id
      stored.createdHere = conversation.plugin === manifest.id
      stored.creating = false
      await updatePending(guid, stored)
    }
    if (!stored.id) {
      progress(guid, '创建会话')
      const selection = plan.selectedAgent ?? fail('请先选择可用的新会话智能体')
      stored.agent = selection.key
      stored.selectedAgent = selection
      stored.title = fitTitle(prefs.prefix === true ? stageTitle(task, '进行中', stored.list) : task.title, 100)
      await checkCurrent()
      updatePending(guid, { ...stored, creating: true, attemptedAt: Date.now() })
      const rejectCreation = (details: string): never => {
        updatePending(guid, { ...stored, creating: false })
        const message = `没能新建会话（${selection.label}）：${details}。可在「设置 → 连接 → 新会话使用」切换，保存后重新确认。`
        saveFeedback(guid, { kind: 'failed', stage: '创建会话', message, resume: true, chooseAgent: true })
        return fail(message)
      }
      const made = await host.call('conversations.create', { projects: [stored.path], ...createTarget(selection), title: stored.title }).catch((error: unknown) => {
        if (error instanceof PluginHostError && ['access-denied', 'invalid-params', 'agent-unsupported'].includes(error.code) ||
          (error as { notDispatched?: boolean } | null)?.notDispatched === true ||
          error instanceof Error && /^title: Too big:/.test(error.message)) return rejectCreation(problem(error))
        throw error
      })
      if (!made.ok) return rejectCreation(made.message)
      await verifyWrite(checkCurrent)
      stored.id = made.conversation.id
      saveTitleHistory(stored.id, { observed: stored.title, prefix: titlePrefix(stored.title) })
      stored.createdHere = true
      updatePending(guid, { ...stored, creating: false })
    }
    const id = stored.id!
    const authorizeRetry = owner(task) !== id && Boolean(bindingIntent(guid)) && input.retryBinding === true
    if (authorizeRetry && !(await checkOriginal(guid, task, stored, false))) fail('原会话或任务归属已变化，请重新核实领取')
    await checkCurrent()
    progress(guid, '写入会话关联')
    pin(id, stored.createdHere === true)
    await bind(task, id, stored.title, false, false, task.parent && !task.where.length ? async (current) => {
      const live = await effective(current, true)
      if (live.length !== 1 || (await verifyDirectory(live[0]!))?.path !== stored.path) fail('父任务的工作目录已经变化，请核对原领取记录')
    } : undefined, stored, authorizeRetry, confirmedVersion)
    themeFor(id, task.title)
    setLink(guid, id, '进行中', undefined, stored.list)
    bumpClaim(guid)
    saveFeedback(guid, { kind: 'linked', stage: '已关联', conversation: id, title: stored.title, message: '已关联原会话' })
    const autoStart = stored.start === true && prefs.start === true
    if (autoStart && !local.get(startKey(guid))) {
      const guide = await workGuide(task, stored.list)
      await checkCurrent()
      const subject = (task.url ?? guid).slice(0, 1000)
      const text = '本会话已领取飞书待办 ' + subject + '（' + guid + '）。' + (guide ? '\n\n工作指引\n' + guide : '')
      local.set(startKey(guid), { id, text, state: 'ready' })
    }
    local.delete(pendingKey(guid))
    const errors: string[] = []
    await syncTitle(id)
    if (autoStart) {
      const startup = await sendStart(guid, id)
      if (startup) errors.push(startup)
    }
    if (stored.notify === true && prefs.notify === true) {
      try {
        await checkCurrent()
        await notifyClaim(context, id, stored.title)
      } catch (error) { errors.push(`发送领取通知失败：${problem(error)}`) }
    }
    const start = startRecord(guid)
    const feedback: ClaimFeedback = { kind: 'linked', stage: start ? '开工消息' : '已关联', conversation: id, title: stored.title,
      message: errors.length ? errors.join('。') : '已关联原会话', ...(start && start.state !== 'unknown' ? { startRetry: true } : {}) }
    return { conversation: id, title: stored.title, problem: errors.join('。') || null, feedback: saveFeedback(guid, feedback) }
  }

  async function claimPage(guid: string, input: Parameters<typeof executeClaimPage>[1]) {
    try { return await executeClaimPage(guid, input) } catch (error) {
      const previous = claimFeedback(guid)
      if (previous?.kind !== 'linked' && !previous?.chooseAgent) {
        const record = await pending(guid)
        const message = problem(error)
        const conflict = message.includes('已被别的会话领取')
        const stage = previous?.stage ?? '领取'
        const uncertain = record?.creating || (stage === '写入会话关联' && (Boolean(bindingIntent(guid)) || !rejectedWrite(error))) ||
          (stage === '核对并移动清单归属' && !rejectedWrite(error)) || /超时|丢失|待核实|abort/i.test(message)
        const holder = conflict && fresh.get(guid) ? owner(fresh.get(guid)!) : undefined
        const feedback: ClaimFeedback = { ...(record?.id && uncertain ? { conversation: record.id, title: record.title } : {}), ...(holder ? { conversation: holder, ...(record?.attempt ? { cleanup: true, attempt: record.attempt } : {}) } : {}), kind: conflict ? 'conflict' : uncertain ? 'unknown' : 'failed', stage, message,
          ...(isLimit(error) && error.retryAt ? { retryAt: error.retryAt } : {}) }
        saveFeedback(guid, feedback)
      }
      throw error
    }
  }

  async function claimStatus(guid: string, verify: boolean, expected?: { version?: number; attempt?: string }): Promise<ClaimFeedback | null> {
    const previous = claimFeedback(guid)
    if (!verify || expected?.version !== undefined && expected.version !== claimVersion(guid) ||
        expected?.attempt !== undefined && expected.attempt !== (await pending(guid))?.attempt) return previous ?? null
    let binding = bindingIntent(guid)
    const resetObservations = () => {
      if (binding && typeof binding !== 'string' && binding.empty?.length) local.set(bindingWriteKey(guid), { ...binding, empty: [] })
    }
    try {
      const task = await get(guid)
      const pendingClaim = await pending(guid)
      const id = owner(task)
      noteOwner(task, !pendingClaim)
      if (id && binding && typeof binding !== 'string' && binding.id !== id)
        local.set(bindingWriteKey(guid), { ...binding, blocked: true, empty: [] })
      if (task.completedAt) return saveFeedback(guid, { kind: 'conflict', stage: '核对任务', message: '任务已完成', terminal: true,
        ...(id ? { conversation: id, title: sessionOf(task, sessionField)?.split('｜')[0] || task.title,
          ...(pendingClaim?.attempt && pendingClaim.id !== id ? { cleanup: true, attempt: pendingClaim.attempt } : {}) } : {})
      })
      if (id) {
        const record = await link(guid)
        const known = pendingClaim ? pendingClaim.id : record?.stage !== '已释放' ? record?.id : undefined
        const title = sessionOf(task, sessionField)?.split('｜')[0] || task.title
        const start = startRecord(guid)
        const feedback: ClaimFeedback = {
          kind: known === id ? 'linked' : 'conflict', stage: known === id ? '已关联' : '归属冲突',
          message: known === id ? previous?.kind === 'linked' ? previous.message : '已核实飞书中的会话关联' : '已被别的会话领取：' + title,
          conversation: id, title, ...(known === id && pendingClaim ? { resume: true } : {}),
          ...(pendingClaim?.attempt && known !== id ? { cleanup: true, attempt: pendingClaim.attempt } : {}),
          ...(known === id && start && start.state !== 'unknown' ? { startRetry: true } : {})
        }
        return saveFeedback(guid, feedback)
      }
      if (pendingClaim?.creating && !pendingClaim.id) return saveFeedback(guid, { kind: 'unknown', stage: '创建会话', message: '创建结果待核实，请继续原领取并核对已有会话', resume: true, attempt: pendingClaim.attempt })
      if (binding) {
        const response = { kind: 'unknown' as const, stage: '写入会话关联', conversation: intended(binding), attempt: pendingClaim?.attempt }
        const cooldown = coolingOff(context, profile)
        if (cooldown) return saveFeedback(guid, { ...response, message: cooldown.message, retryAt: cooldown.retryAt })
        if (pendingClaim?.id) {
          await restartVerification(task, pendingClaim.id, pendingClaim.attempt)
          binding = bindingIntent(guid) ?? binding
        }
        if (!isExplicitlyEmpty(task) && !canInferEmpty(task, intended(binding))) {
          resetObservations()
          return saveFeedback(guid, { ...response, message: '任务详情未报告可核实的空会话字段。请在飞书检查此任务的「Antumi 会话」字段、清单挂载及访问权限。修正后再核实；原会话仍保留。' })
        }
        const ready = pendingClaim && await checkOriginal(guid, task, pendingClaim)
        return saveFeedback(guid, { ...response, resume: Boolean(ready),
          message: ready ? '两次核实均未发现关联。可确认后继续原领取，并复用原会话'
            : '尚未确认原会话及任务状态可复用。请再次核实；若仍无法继续，请检查原会话、任务归属和负责人。'
        })
      }
      return saveFeedback(guid, { kind: 'failed', stage: '核对任务', message: pendingClaim ? '尚未关联会话，可继续原领取' : '飞书尚未关联此任务，可重新预览领取', resume: Boolean(pendingClaim), attempt: pendingClaim?.attempt })
    } catch (error) {
      resetObservations()
      saveFeedback(guid, { kind: previous?.kind === 'linked' ? 'linked' : 'unknown', stage: '核实领取',
        message: problem(error), attempt: (await pending(guid))?.attempt,
        ...(previous?.kind === 'linked' ? { conversation: previous.conversation, title: previous.title } : {}),
        ...(isLimit(error) ? { retryAt: error.retryAt } : {}) })
      throw error
    }
  }

  async function viewFeedback(row: Row, stale = false): Promise<Row> {
    if (row.ignored) return row
    const guid = row.guid
    const current = claimVersion(guid)
    const record = await link(guid)
    const retry = await pending(guid)
    let feedback = claimFeedback(guid)
    const proof = verifiedOwner(guid)
    const visibleOwner = !stale && row.claimVersion === current ? row.claimOwner : undefined
    const freshOwner = visibleOwner !== undefined ? visibleOwner : proof?.id
    const oldRow = (row.claimVersion ?? 0) < current
    const released = freshOwner === null && proof?.id === null || record?.stage === '已释放' && (freshOwner === null || freshOwner === undefined &&
      (oldRow || !row.conversation || row.conversation.id === record.id))
    let conversation = released ? null : row.conversation
    if (freshOwner && conversation?.id !== freshOwner)
      conversation = { id: freshOwner, title: proof?.title ?? freshOwner, waiting: false, gone: false }
    if (freshOwner === null && row.claimExact && !retry && feedback?.kind === 'linked') feedback = undefined
    if (released && !retry && (feedback?.version !== current || feedback?.conversation)) feedback = undefined
    else if (freshOwner) {
      if (retry?.attempt && freshOwner !== retry.id && !(feedback?.terminal && feedback.conversation === freshOwner)) {
        feedback = { kind: 'conflict', stage: '归属冲突', message: '已被别的会话领取', conversation: freshOwner,
          title: conversation?.title, cleanup: true, attempt: retry.attempt, version: current, sequence: feedback?.sequence }
      } else if (feedback && (feedback.conversation !== freshOwner || !['linked', 'conflict'].includes(feedback.kind))) {
        feedback = retry?.id === freshOwner ? { kind: 'linked', stage: '已关联', message: '已核实原会话，可继续原领取',
          conversation: freshOwner, title: conversation?.title, resume: true, version: current } : undefined
      }
    }
    if (oldRow && !released && !freshOwner && record && record.stage !== '已释放' && (!conversation || conversation.id !== record.id))
      conversation = { id: record.id, title: feedback?.title ?? record.id, waiting: false, gone: false }
    const uncertain = !row.ignored && !row.completedAt && !conversation && (retry || unresolvedWrite(guid))
    const { claimFeedback: _, titleNotice: _notice, ...base } = row
    const notice = titleHint(freshOwner ?? conversation?.id)
    return { ...base, number: prefs.numbering === true ? row.number : null, claimVersion: current, claimOwner: freshOwner, claimExact: proof?.id === null || row.claimExact, conversation,
      ...(!row.completedAt && (released && row.stage !== '待核实' || freshOwner && row.stage === '待领取') ? { stage: released ? '待领取' : '进行中' } : {}), pending: Boolean(retry || feedback?.startRetry || uncertain),
      ...(uncertain ? { stage: '待核实', verified: false, claimOwner: undefined, claimExact: false,
        statusReason: '上次操作结果待核实，请先核对原操作。' } : {}),
      ...(feedback ? { claimFeedback: feedback } : {}), ...(notice ? { titleNotice: notice } : {}) }
  }

  async function syncTaskTitle(guid: string, id: string) {
    if (prefs.prefix !== true) fail('会话进度前缀已关闭')
    if (owner(await get(guid)) !== id) fail('任务归属已变，请刷新后重试')
    await checkCurrent()
    const state = local.get(conversationKey(id)) as ConversationState | undefined
    if (!state) {
      pin(id, false)
    }
    return { problem: await syncTitle(id, false, 'page') ?? null }
  }

  async function sendStart(guid: string, id: string): Promise<string | undefined> {
    const key = startKey(guid)
    const record = startRecord(guid)
    if (!record || record.id !== id) return
    if (record.state === 'unknown') return '开工结果待核实，请打开原会话查看'
    try { await checkCurrent() } catch (error) { return problem(error) }
    local.set(key, { ...record, state: 'unknown' })
    try {
      const result = await host.call('conversations.send', { id, text: record.text })
      if (result.ok) {
        await verifyWrite(checkCurrent)
        local.delete(key)
        return
      }
      local.set(key, { ...record, state: 'rejected' })
      return '智能体没能开工：' + result.message + '。可在原任务补发开工消息'
    } catch (error) {
      if (rejectedWrite(error)) local.set(key, { ...record, state: 'rejected' })
      return '开工结果待核实：' + problem(error) + '。请打开原会话查看'
    }
  }

  async function retryStart(guid: string) {
    const record = startRecord(guid)
    if (!record || record.state === 'unknown') fail('没有可补发的开工消息，请打开原会话核对')
    const task = await get(guid)
    if (task.completedAt || owner(task) !== record!.id) fail('任务归属或状态已变化，请打开会话核对')
    const problem = await sendStart(guid, record!.id)
    const after = startRecord(guid)
    const feedback: ClaimFeedback = { kind: 'linked', stage: '开工消息', conversation: record!.id, title: task.title,
      message: problem ?? '已发送开工消息', ...(after && after.state !== 'unknown' ? { startRetry: true } : {}) }
    return { problem: problem ?? null, feedback: saveFeedback(guid, feedback) }
  }

  async function clearPageConflict(guid: string, attempt: string, holder: string) {
    const retry = await pending(guid)
    if (!retry || retry.attempt !== attempt || retry.field !== sessionField) return fail('领取记录已变，请重新核实')
    const task = await get(guid)
    const held = owner(task)
    if (!task.fieldsReported || held !== holder || held === retry.id) fail('当前持有会话已变，请重新核实')
    const intent = bindingIntent(guid)
    if (intent && (intended(intent) !== retry.id || typeof intent !== 'string' && intent.attempt !== attempt))
      fail('本机关联尝试已变，请重新核实')
    await checkCurrent()
    if (intent) local.delete(bindingWriteKey(guid))
    const start = local.get(startKey(guid)) as StartRecord | undefined
    if (start && start.id === retry.id) local.delete(startKey(guid))
    local.delete(pendingKey(guid))
    local.delete(feedbackKey(guid))
    bumpClaim(guid)
    local.set(ownerKey(guid), { id: held, title: sessionOf(task, sessionField)?.split('｜')[0] ?? task.title, field: sessionField, version: claimVersion(guid), at: Date.now() })
    return { cleared: true }
  }

  async function abandonCreation(guid: string, attempt: string) {
    const retry = await pending(guid)
    if (!retry || retry.attempt !== attempt || retry.field !== sessionField || !retry.creating || retry.id)
      return fail('领取记录已变，请重新核实')
    const task = await get(guid)
    const version = retry.creationVersion && task.version && BigInt(task.version) > BigInt(retry.creationVersion)
      ? task.version : retry.creationVersion
    if (!(await verifiedEmpty(task, version)) || peopleHash(task) !== retry.people ||
      whereHash(positions(task)) !== (retry.move?.after ?? retry.expected)) fail('任务状态或归属已变，请重新核实')
    for (const archived of [false, true]) for await (const chat of conversations(context, archived, true)) {
      if (candidate({ ...chat, archived: false }, retry))
        fail(archived ? '已发现匹配的归档会话。请先在 Antumi 恢复该会话，再继续原领取' : '已发现匹配会话，请重新打开领取窗口核对')
    }
    const latest = await get(guid)
    if (task.version !== latest.version || !(await verifiedEmpty(latest, version)) || snapshot(latest) !== snapshot(task)) fail('任务刚刚发生变化，请重新核实')
    await checkCurrent()
    const { creating: _, attemptedAt: _old, ...remaining } = retry
    updatePending(guid, { ...remaining, attempt: randomUUID(), creating: false })
    bumpClaim(guid)
    return saveFeedback(guid, { kind: 'failed', stage: '可继续领取', message: '已放弃未确认的创建记录。已完成的移动、编号及评论仍保留', resume: true })
  }

  async function claim(guid: string, id: string, confirmField: boolean, retryBinding = false) {
    const task = await get(guid)
    assertAvailable(task, id)
    if (await pending(guid) || await local.get(`${namespace}move:${guid}`)) fail('此任务有未完成的领取或归属变更，请先处理')
    const { conversation } = await host.call('conversations.get', { id })
    if (conversation.archived) fail('请先恢复此会话')
    const binding = local.get(bindKey(guid)) as { id: string; list: string; snapshot: string; title: string } | undefined
    if (binding && binding.id !== id) fail('另一会话正在核实领取结果，请先完成当前领取')
    if (owner(task) === id) {
      await checkCurrent()
      if (binding) {
        if (local.get(bindingWriteKey(guid))) local.delete(bindingWriteKey(guid))
        themeFor(id, binding.title)
        setLink(guid, id, '进行中', undefined, binding.list)
        local.delete(bindKey(guid))
      }
      const previous = await recoverLink(task, id)
      return { ...briefly(task), conversation: id, stage: base(task, null, false, previous).stage, guide: await workGuide(task, previous?.list) }
    }
    if (!task.membershipsKnown || !task.groupKnown) fail('任务的清单或分组待核实，请重新读取后重试')
    if (binding) await restartVerification(task, id)
    const originalWrite = bindingIntent(guid)
    if (originalWrite && (!binding || typeof originalWrite === 'string' || originalWrite.blocked ||
        originalWrite.attempt || originalWrite.id !== id || originalWrite.field !== sessionField ||
        originalWrite.snapshot !== snapshot(task))) fail('原领取记录不匹配，请核对原会话与任务归属')
    if (!task.where.length && !isExplicitlyEmpty(task)) fail('请先在待办页为子任务选择已准备会话字段的清单')
    const confirmedVersion = !isExplicitlyEmpty(task) && canInferEmpty(task, binding?.id) ? task.version! : undefined
    if (!confirmedVersion && !isExplicitlyEmpty(task)) fail('飞书没有向此任务提供可核实的「Antumi 会话」字段或完成状态')
    const known = await effective(task, false, true)
    const mapped = await limited(known, async (at) => ({ at, directory: await verifyDirectory(at) }))
    const eligible = mapped.filter(({ directory }) => conversation.projects.some((project) => inProject(project, directory))).map(({ at }) => at)
    if (eligible.length !== 1) fail('无法确定与当前会话一致的工作目录。请核对任务归属或从待办页选择目录')
    await usableSessionField(task)
    await checkCurrent()
    if (confirmField) local.set(sessionConsent(), true)
    if (local.get(sessionConsent()) !== true) fail('请先确认向飞书写入「Antumi 会话」字段')
    const list = eligible[0]!.list
    if (binding && binding.snapshot !== snapshot(task)) fail('待核实的领取归属或负责人已变化，请在原会话核对')
    if (binding && originalWrite && typeof originalWrite !== 'string') {
      if (binding.list !== list || coolingOff(context, profile) ||
          !(await verifiedEmpty(task, originalWrite.version, id))) fail('原领取仍待核实，请检查任务与原会话')
      const previous = originalWrite.empty?.at(-1)
      const now = Date.now()
      if (!previous || now <= previous || now - previous >= 300_000 || !retryBinding) {
        local.set(bindingWriteKey(guid), { ...originalWrite, empty: [now] })
        fail('未发现关联。请确认是否复用本会话重试原领取，用户同意后以 retry_binding=true 再次调用')
      }
    }
    local.set(bindKey(guid), binding ?? { id, list, snapshot: snapshot(task), title: task.title })
    await bind(task, id, conversation.title, false, true, task.parent && !task.where.length ? async (current) => {
      const live = await effective(current, true)
      if (!same(known, live)) fail('父任务的工作目录已经变化，请重新读取后重试')
    } : undefined, undefined, Boolean(originalWrite && retryBinding), confirmedVersion).catch((error: unknown) => {
      // Keep uncertain attempts routed to this account so a retry can only verify the original write.
      if (local.get(bindingWriteKey(guid)) || (!confirmedVersion && !(error instanceof OperationGuardError))) pin(id, false)
      else if (!binding) local.delete(bindKey(guid))
      throw error
    })
    pin(id, false)
    themeFor(id, binding?.title ?? task.title)
    setLink(guid, id, '进行中', undefined, list)
    local.delete(bindKey(guid))
    bumpClaim(guid)
    local.delete(feedbackKey(guid))
    return { ...briefly(task), conversation: id, stage: '进行中', guide: await workGuide(task, list) }
  }

  // The calling conversation is always the destination. A copied title is never
  // proof of ownership. Only an archived, locally recorded owner can be replaced.
  async function resume(guid: string, id: string, token?: string) {
    const key = resumeKey(guid)
    let plan = local.get(key) as ResumePlan | undefined
    const record = await link(guid)
    if (plan && record && plan.from !== record.id) {
      await checkCurrent()
      local.delete(key)
      plan = undefined
    }
    if (!record || record.stage === '已释放' || record.id === id ||
        (local.get(conversationKey(record.id)) as ConversationState | undefined)?.profile !== profile)
      return fail('没有可接续的原会话关联，请核对任务和档案')
    const from = record.id
    if (token && (token !== plan?.token || plan.from !== from || plan.to !== id || plan.field !== sessionField))
      return fail('续接预览已变化，请重新核对')
    if (!sessionField || local.get(sessionConsent()) !== true) return fail('请先确认向飞书写入「Antumi 会话」字段')
    const start = startRecord(guid)
    if (await pending(guid) || unresolvedWrite(guid) || (start && start.id !== from)) return fail('请先核实原任务未完成的操作')
    const chats = async () => {
      const { conversation: source } = await host.call('conversations.get', { id: from })
      const { conversation: target } = await host.call('conversations.get', { id })
      if (!source.archived || target.archived) return fail('只允许从已归档的原会话接续到当前未归档会话')
      return { source, target }
    }
    const { source, target } = await chats()
    const task = await get(guid)
    const verify = async (task: Task, expected: string) => {
      if (owner(task) !== expected || !task.assigneesKnown || !task.version || !task.completionKnown ||
          !task.membershipsKnown || !task.groupKnown)
        fail('关联、版本或项目归属无法核实，请重新核对')
      const places = task.where.length ? locations(task) : await effective(task, true, true)
      if (!places.some(at => target.projects.some(project => inProject(project, mapAt(at)))))
        fail('关联、版本或项目归属无法核实，请重新核对')
      return whereHash(places)
    }
    const stamp = (task: Task, oldTitle: string, newTitle: string, placement: string) => fingerprint([
      placement,
      signature, account.revision, guid, snapshot(task), task.version, task.title, sessionOf(task, sessionField),
      oldTitle, newTitle, target.projects, record.updated
    ])
    if (plan?.sent && plan.field === sessionField && plan.to !== id && owner(task) === plan.to)
      return fail('飞书已关联上次续接的目标会话。请在该会话核对续接结果，已归档时先恢复。若会话已删除，请在飞书核对关联，插件不会自动换绑。')
    const recovering = plan?.sent && plan.to === id && plan.from === from && plan.field === sessionField && owner(task) === id
    const placement = await verify(task, recovering ? id : from)
    if (plan?.sent && !recovering) {
      // Never replay an uncertain write on the old confirmation. Recheck the
      // unchanged original owner twice, then require a fresh preview and consent.
      if (token || plan.from !== from || plan.field !== sessionField)
        return fail('上次续接结果待核实，未重复写入。请核对原关联并重新预览')
      const currentStamp = stamp(task, source.title, target.title, placement)
      if (plan.observedFor !== id || plan.stamp !== currentStamp || !plan.observed || Date.now() - plan.observed > 300_000) {
        await checkCurrent()
        local.set(key, { ...plan, stamp: currentStamp, observedFor: id, observed: Date.now() })
        return fail('上次续接结果不明，仍显示原会话。请至少 5 秒后重新预览核对')
      }
      if (Date.now() - plan.observed < 5000) return fail('请稍后再次核对原会话，未重复写入')
    }
    if (!token) {
      const preview: ResumePlan = { token: randomUUID(), at: Date.now(), from, to: id, field: sessionField,
        stamp: stamp(task, source.title, target.title, placement), sent: recovering }
      await checkCurrent()
      local.set(key, preview)
      return { task: guid, title: task.title, profile, from: { id: from, title: source.title }, to: { id, title: target.title },
        token: preview.token, effect: recovering ? '只核对已写入的关联，补齐本机记录' : '将此任务的飞书会话字段改为当前会话，保留任务状态。请向用户展示双方标题与 ID 并取得确认' }
    }
    if (!plan) return fail('请先预览续接')
    let verified = task
    if (!recovering) {
      const latest = await chats()
      const now = await get(guid)
      const livePlacement = await verify(now, from)
      if (Date.now() - plan.at > 300_000 || stamp(now, latest.source.title, latest.target.title, livePlacement) !== plan.stamp ||
          !same(target.projects, latest.target.projects)) return fail('续接预览已变化或过期，请重新核对')
      await checkCurrent()
      local.set(key, { ...plan, sent: true })
      try {
        await api.patch(guid, { custom_fields: [{ guid: sessionField, text_value: target.title + '｜' + id }] })
      } catch (error) {
        if (rejectedWrite(error)) local.delete(key)
        throw error
      }
      verified = await verifyWrite(() => get(guid))
      await verify(verified, id)
    }
    await checkCurrent()
    pin(id, false)
    themeFor(id, target.title)
    inheritPrefix(from, id, source.title, target.title)
    return { task: guid, conversation: id, stage: adoptLink(verified, id, record) }
  }

  function inheritPrefix(from: string, id: string, sourceTitle: string, targetTitle: string) {
    const history = local.get(historyKey(from)) as TitleHistory | undefined
    if (!local.get(historyKey(id)) && history?.prefix && history.observed === targetTitle && sourceTitle === targetTitle)
      saveTitleHistory(id, { observed: targetTitle, prefix: history.prefix, manual: targetTitle.slice(history.prefix.length) })
  }

  // Both resume_todo and a later owner-verified operation can observe a successful transfer.
  function adoptLink(task: Task, id: string, record: Link) {
    const guid = task.guid
    const stage = task.completedAt ? '已完成' : record.stage === '待验收' ? '待验收' : '进行中'
    setLink(guid, id, stage, reviewSummary(task, record), record.list)
    bumpClaim(guid)
    local.delete(feedbackKey(guid))
    if (startRecord(guid)?.id === record.id) local.delete(startKey(guid))
    local.delete(resumeKey(guid))
    // A readback may already have marked the previous owner. Keep a reminder
    // for other linked tasks, but do not queue an empty archived conversation.
    if (!associationIds(record.id).some(other => other !== guid)) {
      local.delete(titleNoticeKey(record.id))
      local.delete(manualKey(record.id))
      local.delete(retryKey(record.id))
    }
    markTitle(id)
    return stage
  }

  async function transition(guid: string, id: string, to: Link['stage'], input: { summary?: string; confirmOpenChildren?: boolean }) {
    const task = await get(guid)
    const held = owner(task)
    let record = await link(guid)
    if (held && held !== id) fail(`已被别的会话领取：${sessionOf(task, sessionField)}`)
    if (!held && to === '已释放' && (local.get(releaseKey(guid)) === id || (record?.id === id && record.stage === '已释放'))) {
      await checkCurrent()
      setLink(guid, id, to)
      if (local.get(releaseKey(guid)) === id) local.delete(releaseKey(guid))
      local.delete(feedbackKey(guid))
      local.delete(startKey(guid))
      bumpClaim(guid)
      return { task: guid, stage: '已释放' }
    }
    if (held !== id) fail('这个会话还没有领取这条任务，先领取')
    record = await recoverLink(task, id)
    if (await pending(guid) || local.get(bindKey(guid)) || local.get(`${namespace}move:${guid}`)) fail('请先确认或重试未完成的领取或归属变更')
    if (to === '已完成' && task.completedAt) {
      await checkCurrent()
      setLink(guid, id, to, record?.summary)
      return { task: guid, stage: to }
    }
    if (to !== '已释放') assertAvailable(task, id)
    const current = base(task, null, false, record).stage
    if (to === '已完成') {
      if (current !== '待验收') fail('请先提交这条任务验收')
      const children = await family(task)
      if (!children.complete) fail('子任务进度待核实，未写入完成状态')
      const open = children.tasks.filter((child) => !child.completedAt)
      if (open.length && !input.confirmOpenChildren) fail(`还有 ${open.length} 条未完成的子任务。请先确认仅完成主任务`)
      const now = await get(guid)
      if (snapshot(now) !== snapshot(task)) fail('任务已变化，请重新确认')
      if (open.length) {
        // 当前 CLI 的静态接口没有关闭子项联动的选项。
        fail('当前飞书接口无法核实完成主任务会保留未完子项，请在飞书检查后操作')
      }
      const parent = task.parent ? await api.get(task.parent) : null
      await api.complete(guid)
      if (!recall(await verifyWrite(() => api.get(guid))).completedAt) fail('未能核实飞书任务已完成')
      if (parent && Boolean(parent.completedAt) !== Boolean(recall(await verifyWrite(() => api.get(parent.guid))).completedAt)) {
        fail('子任务已完成，但飞书上的主任务状态也发生了变化，请在飞书核实')
      }
    }
    if (to === '已释放') {
      const now = await get(guid)
      if (snapshot(now) !== snapshot(task)) fail('任务已变化，请重新确认')
      // 先保留恢复所需状态。若写入响应丢失，重读字段即可区分已释放和待重试。
      await checkCurrent()
      local.set(releaseKey(guid), id)
      await api.patch(guid, { custom_fields: [{ guid: sessionField, text_value: '' }] })
      if (owner(recall(await verifyWrite(() => api.get(guid))))) fail('未能核实飞书已解除会话关联')
      setLink(guid, id, to)
      local.delete(releaseKey(guid))
      local.delete(feedbackKey(guid))
      local.delete(startKey(guid))
      bumpClaim(guid)
    } else {
      if (to === '待验收' && !input.summary) fail('缺少 summary')
      await checkCurrent()
      setLink(guid, id, to, to === '已完成' ? record?.summary : input.summary)
    }
    return { task: guid, stage: to, ...(input.summary ? { summary: input.summary } : {}) }
  }

  async function edit(guid: string, id: string, changes: { summary?: string; description?: string; comment?: string }) {
    const task = await get(guid)
    assertAvailable(task, id)
    if (owner(task) !== id) fail('这个会话还没有领取这条任务，先领取')
    const { comment, summary, description } = changes
    const patch = {
      ...(summary !== undefined && (!task.titleKnown || summary !== task.title) ? { summary } : {}),
      ...(description !== undefined && (!task.descriptionKnown || normalizeDescription(description) !== task.description) ? { description } : {})
    }
    if (Object.keys(patch).length) {
      await api.patch(guid, patch)
      const now = recall(await verifyWrite(() => api.get(guid)))
      if ((patch.summary !== undefined && (!now.titleKnown || patch.summary !== now.title)) ||
          (patch.description !== undefined && (!now.descriptionKnown || normalizeDescription(patch.description) !== now.description))) fail('飞书未确认全部更新')
    }
    if (comment) await writeComment(guid, comment)
    return { task: guid, updated: Object.keys(patch), comment: Boolean(comment) }
  }

  async function moveTool(guid: string, id: string, source: Membership | null, target: Membership, confirmNote: boolean) {
    const key = `${namespace}move:${guid}`
    const receiptKey = `${namespace}moved:${guid}`
    let task = await get(guid)
    assertAvailable(task, id)
    if (await pending(guid)) fail('此任务有未完成的页面领取，请从待办页处理')
    if (!mapAt(target)) fail('目标清单或分组不可用，请先刷新清单')
    const previous = local.get(key) as Move | undefined
    const receipt = local.get(receiptKey) as Move | undefined
    if (!previous && receipt && same(receipt.source, source) && same(receipt.target, target) &&
      whereHash(positions(task)) === receipt.after && peopleHash(task) === receipt.people) return { ...briefly(task), where: positions(task), guide: await workGuide(task, target.list) }
    if (previous && (!same(previous.source, source) || !same(previous.target, target))) fail('此任务有未完成的归属变更，请用原参数重试')
    if (!previous && ((source && same(source, target)) || (!source && positions(task).some((at) => same(at, target))))) return briefly(task)
    const plan = previous ?? moving(task, source, target)
    await checkCurrent()
    if (!previous) local.set(key, plan)
    task = await applyMove(task, plan, id)
    await finishMove(task, plan, true, confirmNote)
    await checkCurrent()
    local.set(receiptKey, plan)
    local.delete(key)
    const record = await link(guid)
    if (record?.id === id) setLink(guid, id, record.stage, record.summary, target.list)
    return { ...briefly(task), where: positions(task), guide: await workGuide(task, target.list) }
  }

  const stripPrefix = (title: string) => title.replace(/^(?:\[(?:进行中|待验收|已完成|待同步)(?: \d+\/\d+)?\]\s*)+/, '')
  const titlePrefix = (title: string) => title.match(/^\[(?:进行中|待验收|已完成|待同步)(?: \d+\/\d+)?\] /)?.[0] ?? ''
  const historyKey = (id: string) => namespace + 'title-history:' + id
  const saveTitleHistory = (id: string, history: TitleHistory) => local.set(historyKey(id), history)
  function titleBody(task: Task, listId?: string) {
    if (!task.where.some((at) => at.list === listId)) listId = task.where.length === 1 ? task.where[0]?.list : undefined
    const list = lists.find(({ id }) => id === listId)
    const number = prefs.numbering === true && list ? taskNumber(task, list.numberField) : null
    const summary = stripPrefix(task.title)
    return `${number && !summary.startsWith(`#${number} `) ? `#${number} ` : ''}${summary}`
  }
  const stageTitle = (task: Task, phase: string, listId?: string) => fitTitle(`[${phase}] ${titleBody(task, listId)}`, 200)
  function observeTitle(id: string, title: string, known: string[]): TitleHistory {
    const previous = local.get(historyKey(id)) as TitleHistory | undefined
    if (previous) {
      const { pending, ...observed } = previous
      if (pending?.title === title) return { ...observed, observed: title, prefix: pending.prefix }
      if (observed.observed === title) return observed
      const prefix = title.startsWith(observed.prefix) ? observed.prefix : ''
      return { observed: title, prefix, manual: title.slice(prefix.length) }
    }
    const automatic = stripPrefix(title) === title && known.some((item) => fitTitle(item, 100) === title || fitTitle(item, 200) === title)
    return automatic ? { observed: title, prefix: '' } : { observed: title, prefix: '', manual: title }
  }
  // A list row can request a check but never authorizes a rename.
  function observeProgress(rows: Row[]) {
    if (prefs.prefix !== true) return
    const recorded = new Set(local.keys(namespace + 'link:'))
    for (const row of rows) {
      // Newly observed links from a completed background page are lookup hints only.
      // A later title pass reads each task by ID before changing a conversation.
      const id = row.claimOwner
      if (id && !row.ignored && !row.statusDelayed && sessionField) {
        const chat = local.get(conversationKey(id)) as ConversationState | undefined
        if (chat?.profile === profile) {
          const key = observedPrefix + encodeURIComponent(id) + ':' + row.guid
          if (!local.get(key)) local.set(key, { id, field: sessionField, guid: row.guid })
          const claims = titleClaims(id)
          const history = local.get(historyKey(id)) as TitleHistory | undefined
          // Previously a successful check could leave suspension text in a completed name.
          const stacked = row.completedAt && history && /^\[(?:待同步|已完成)(?: \d+\/\d+)?\]\s*\[挂起\]/u.test(history.observed)
          if (stacked || claims && claims[row.guid] !== row.completedAt) markTitle(id)
        }
      }
      if (!recorded.has(linkKey(profile, row.guid))) continue
      const linked = local.get(linkKey(profile, row.guid)) as Link | undefined
      if (!linked || linked.stage === '已释放' || row.ignored) continue
      const claims = titleClaims(linked.id)
      if (claims && Object.hasOwn(claims, row.guid)) {
        if (claims[row.guid] !== row.completedAt || row.claimOwner !== undefined && row.claimOwner !== linked.id) markTitle(linked.id)
      } else if (row.completedAt && linked.stage !== '已完成' && row.claimOwner === linked.id) markTitle(linked.id)
    }
  }
  function associationIds(id?: string): string[] {
    const linkPrefix = namespace + 'link:'
    const linked = local.keys(linkPrefix).filter((key) => {
      const record = local.get(key) as Link
      return !id || record.id === id && record.stage !== '已释放'
    }).map((key) => key.slice(linkPrefix.length))
    const seen = local.keys(observedPrefix).filter((key) => {
      const record = local.get(key) as { id: string; field: string }
      return (!id || record.id === id) && record.field === sessionField
    }).map((key) => key.slice(key.lastIndexOf(':') + 1))
    return [...new Set([...linked, ...seen])]
  }
  function titleIds(id: string) {
    const flags = (local.get(ignoreKey) ?? {}) as Record<string, IgnoreEntry>
    return associationIds(id).filter(guid => !flags[guid] && (local.get(linkKey(profile, guid)) as Link | undefined)?.stage !== '已释放')
  }
  async function recoverLink(task: Task, id: string) {
    await checkCurrent()
    pin(id, false)
    themeFor(id, task.title)
    const record = await link(task.guid)
    const plan = local.get(resumeKey(task.guid)) as ResumePlan | undefined
    if (plan?.sent && plan.to === id && plan.field === sessionField && record?.id === plan.from &&
        record.stage !== '已释放' && owner(task) === id) {
      // The field confirms the transfer. Copy only a prefix we actually wrote,
      // and only while both conversations still have the same title.
      if (!local.get(historyKey(id)) && local.get(historyKey(record.id))) {
        const chats = await Promise.all([record.id, id].map(async key =>
          (await host.call('conversations.get', { id: key })).conversation)).catch(() => undefined)
        await checkCurrent()
        const [source, target] = chats ?? []
        if (source?.archived && target && !target.archived && sessionOf(task, sessionField) === target.title + '｜' + id)
          inheritPrefix(record.id, id, source.title, target.title)
      }
      adoptLink(task, id, record)
      return link(task.guid)
    }
    if (plan && plan.from !== record?.id) local.delete(resumeKey(task.guid))
    if (record?.id === id) return record
    const stage = task.completedAt ? '已完成' : base(task, null, false).stage as '待验收' | '进行中'
    setLink(task.guid, id, stage)
    return link(task.guid)
  }
  const snapshotKey = (guid: string) => namespace + 'title-task:' + guid
  function rememberTitle(task: Task) {
    if (prefs.prefix === true) {
      const fields = new Set([sessionField, ...lists.map((list) => list.numberField)])
      const titleTask = { ...task, description: '', assignees: [], fields: task.fields.filter(({ guid }) => fields.has(guid)) }
      local.set(snapshotKey(task.guid), { at: Date.now(), field: sessionField, task: JSON.parse(JSON.stringify(titleTask)) })
    }
  }
  async function syncTitle(id: string, appending = false, mode: 'foreground' | 'page' | 'tool' = 'foreground',
    verified?: Map<string, Task[]>): Promise<string | undefined> {
    if (prefs.prefix !== true) return
    const explicit = mode !== 'foreground'
    try {
      const state = local.get(conversationKey(id)) as ConversationState | undefined
      if (!state || state.profile !== profile) return '请先核实会话关联的账号'
      const flags = await ignored()
      const recordFor = async (task: Task) => {
        const linkRecord = await link(task.guid)
        const record = linkRecord?.id === id ? linkRecord : undefined
        return { task, record, stage: base(task, null, false, record).stage }
      }
      const early = titleIds(id)
      const rotation = namespace + 'title-check-offset:' + id
      const toVerify = early.filter((guid) => !fresh.has(guid))
      const offset = Number(local.get(rotation) ?? 0) % Math.max(1, toVerify.length)
      const small = early.length <= 6 && deadlineOf(context) - Date.now() >= 3000 + toVerify.length * 700
      const check = small ? toVerify.length : 2
      const verify = new Set(appending ? toVerify.slice(offset).concat(toVerify.slice(0, offset)).slice(0, check) : [])
      let unverified = false
      if (appending && toVerify.length) local.set(rotation, (offset + verify.size) % toVerify.length)
      let actual = explicit ? [] : (await limited(early, async (guid) => {
        const live = fresh.get(guid)
        if (appending && !verify.has(guid) && !live) {
          unverified = true
          return null
        }
        const task = live ?? recall(await api.get(guid))
        if (!task.completionKnown || sessionEvidence(task, sessionField) === undefined) {
          unverified = true
          return null
        }
        rememberTitle(task)
        return owner(task) === id ? recordFor(task) : null
      })).filter((item) => item !== null)
      let uncertainty = unverified ? '部分关联待同步，未更新精确计数。后台会自动重试。' : undefined
      if (uncertainty) local.set(titleNoticeKey(id), uncertainty)
      if (explicit) {
        try {
          const inventory = verified ?? await associationInventory(context, account, api, early)
          actual = await Promise.all((inventory.get(id) ?? []).filter((task) => !flags[task.guid]).map((task) => {
            recall(task); rememberTitle(task)
            return recordFor(task)
          }))
        } catch (error) {
          const reason = problem(error)
          uncertainty = /Failed to list tasklist/i.test(reason)
            ? '暂时无法读取飞书清单，会话名稍后更新，后台会自动重试。'
            : reason + ' 任务操作结果已保留。'
          local.set(titleNoticeKey(id), uncertainty)
        }
      }
      const { conversation } = await host.call('conversations.get', { id })
      if (conversation.archived) return '原会话已归档。可恢复原会话，或在续接会话中用 resume_todo 预览并确认接手。'
      await checkCurrent()
      // A read failure is not a business transition. Preserve the last trustworthy name.
      if (uncertainty) return uncertainty
      const possibleBodies = actual.map(({ task, record }) => titleBody(task, record?.list))
      if (state.theme && actual.length !== 1) possibleBodies.push(state.theme)
      const history = observeTitle(id, conversation.title, possibleBodies)
      let phase = ''
      let body = conversation.title.slice(history.prefix.length)
      if (actual.length === 1) {
        const { task, stage, record } = actual[0]!
        phase = `[${stage}] `
        body = titleBody(task, record?.list)
      } else if (actual.length > 1) {
        const done = actual.filter(({ stage }) => stage === '已完成').length
        const stage = actual.some(({ stage }) => stage === '待验收') ? '待验收' : done === actual.length ? '已完成' : '进行中'
        phase = `[${stage} ${done}/${actual.length}] `
        body = state.theme ?? body
      }
      saveTitleHistory(id, history)
      let manual = history.manual
      if (manual !== undefined && phase.startsWith('[已完成')) {
        // Older versions saved a leading suspension marker as part of the edited body.
        const cleaned = manual.replace(/^(?:\[(?:挂起|待同步)\]\s*)+/u, '')
        if (cleaned !== manual) manual = cleaned.trim() ? cleaned : undefined
      }
      const proposed = phase + (manual ?? body)
      if (manual !== undefined && (proposed.length > 200 || (phase && titlePrefix(manual)) || proposed.trim() !== proposed)) {
        const message = proposed.length > 200 ? '已保留手动会话名。请缩短名称，含进度标记最多 200 字符。'
          : '已保留手动会话名。请去掉开头的进度标记或首尾空格，后台会自动更新。'
        local.setMany([[titleNoticeKey(id), message], [manualKey(id), { stamp: manualStamp(id, conversation.title), message }]])
        local.delete(retryKey(id))
        return message
      }
      local.delete(manualKey(id))
      const title = manual === undefined ? fitTitle(proposed, 200) : proposed
      if (conversation.title !== title) {
        saveTitleHistory(id, { ...history, pending: { title, prefix: phase } })
        const renamed = await host.call('conversations.rename', { id, title })
        if (!renamed.ok) {
          saveTitleHistory(id, history)
          const message = `任务状态已更新，会话改名失败：${renamed.message}。后台会自动重试。`
          local.set(titleNoticeKey(id), message)
          return message
        }
        await verifyWrite(checkCurrent)
        saveTitleHistory(id, { observed: title, prefix: phase, ...(manual === undefined ? {} : { manual }) })
      }
      local.set(namespace + 'title-claims:' + id, Object.fromEntries(actual.map(({ task }) => [task.guid, task.completedAt])))
      local.delete(titleNoticeKey(id))
      local.delete(retryKey(id))
    } catch (error) {
      const message = error instanceof PluginHostError
        ? '任务操作结果已保留。' + problem(error) + '。后台会自动核对会话名。'
        : '已保留任务操作结果。暂时无法更新会话名，后台会自动重试。'
      local.set(titleNoticeKey(id), message)
      return message
    }
  }

  async function discoverSession() {
    if (sessionField) return sessionField
    const attached = await limited(lists.filter((list) => !list.hidden && !list.missing), (list) => api.listFields(list.id))
    const matches = attached.flat().filter(({ name }) => name === 'Antumi 会话')
    const ids = [...new Set(matches.map(({ guid }) => String(guid ?? '')))]
    if (ids.length > 1 || matches.some(({ type, guid }) => type !== 'text' || !guid))
      fail('找到多个同名字段或同名字段类型不符。请在飞书核对后重试')
    return ids[0] ?? ''
  }

  async function fieldSetup(list: Directory, kind: 'session' | 'number') {
    const type = kind === 'session' ? 'text' : 'number'
    const name = kind === 'session' ? 'Antumi 会话' : 'Antumi 编号'
    const configured = kind === 'session' ? await discoverSession() : list.numberField
    const existing = await api.listFields(list.id)
    if (configured) {
      if (existing.some(({ guid, type: actual }) => guid === configured && actual === type)) return configured
      if (kind === 'number') fail('此清单已配置其他数字字段，请核对设置')
      if (existing.some(({ name: found }) => found === name)) fail('目标清单已有其他同名字段，请在飞书核对后重试')
      const field = await api.field(configured)
      if (field.type !== type) fail('所选字段类型不匹配')
      const attach = namespace + 'field-attach:' + list.id + ':' + configured
      if (local.get(attach)) fail('上次关联字段的结果待核实，请在飞书核对后重试')
      await checkCurrent()
      local.set(attach, true)
      try { await api.addField(configured, list.id) } catch (error) {
        if (rejectedWrite(error)) local.delete(attach)
        throw error
      }
      if (!(await verifyWrite(() => api.listFields(list.id))).some(({ guid, type: actual }) => guid === configured && actual === type)) fail('未能核实字段加入目标清单')
      local.delete(attach)
      return configured
    }
    const matches = existing.filter((field) => field.name === name)
    if (matches.length > 1 || (matches[0] && matches[0].type !== type)) fail('已有同名字段或字段类型不符，请在飞书核对后重试')
    if (matches[0]?.guid) return String(matches[0].guid)
    const key = `${namespace}field:${kind}:${list.id}`
    if (await local.get(key)) fail('上次字段创建结果待核实，请在飞书核对后重新查找字段')
    await checkCurrent()
    local.set(key, true)
    const { custom_field } = await api.createField(list.id, name, type).catch((error: unknown) => {
      if (rejectedWrite(error)) local.delete(key)
      throw error
    })
    if (!custom_field?.guid || custom_field.type !== type) fail('飞书未确认字段已创建')
    return String(custom_field.guid)
  }

  // Use only evidence obtained by this operation. Never issue an extra list or
  // detail request in a write finalizer, including after an ambiguous write.
  async function publishChanges(ids: string[] = [], failed = false,
    restore?: { flags: Record<string, IgnoreEntry>; check: () => Promise<void> }) {
    const prior = changes(context, account)
    const order = restore ? 0 : evidence.begin()
    const rows: Record<string, { order: number; row: Row | null }> = {}
    const targets = new Set([...ids, ...dirty])
    dirty.clear()
    for (const guid of targets) {
      const task = fresh.get(guid)
      const previous = prior[guid]?.row ?? (!task?.where.length ? latestBoardRow(context, account, guid) : undefined)
      const ambiguous = Boolean(unresolvedWrite(guid) || await pending(guid) || claimFeedback(guid)?.kind === 'unknown')
      // A local flag change is not a new observation of the underlying task.
      if (!task && !ambiguous && !failed) continue
      let item = previous
      if (task && task.membershipsKnown) {
        if (!visibleLocation(task, lists, fresh).at && (task.where.length || !task.parent || !previous?.location)) {
          rows[guid] = { order, row: null }
          continue
        }
        const next = await row(task, false, new Map(), false, { observed: order, lists, parents: fresh, publishing: true })
        item = { ...next, location: next.location ?? previous?.location ?? null,
          conversation: next.conversation && { ...next.conversation, gone: false } }
        if (!restore && !failed && !ambiguous) evidence.remember(task, order)
      }
      if (!item) continue
      if (ambiguous || failed && ids.includes(guid) && !item.conversation && !item.completedAt) {
        item = { ...item, stage: '待核实', verified: false, claimOwner: undefined, claimExact: false,
          pending: ambiguous, statusReason: '操作结果待核实，请先确认当前任务状态。' }
      }
      rows[guid] = { order, row: { ...item, observed: order } }
    }
    if (restore) await restore.check()
    saveRows(context, account, signature, rows, restore)
  }

  return { api, publishChanges, checkCurrent, owner, link, board, detail, inboxDetail, inboxComments, inboxFamily, previewFamily, summaries, readThrough, childRows, candidates, read, ignore, restore, preview, claimPage, claimStatus, claimFeedback, viewFeedback, syncTaskTitle, retryStart, clearPageConflict, confirmReleased, abandonCreation, claim, resume, transition, edit, moveTool,
    backfill, authorizeNumbers, associationIds, titleIds, observeProgress, fieldSetup, discoverSession, syncTitle, titleNotice, manualBlocked, writeComment, get, async confirmSession() {
      if (!sessionField) fail('请先指定「Antumi 会话」字段')
      await checkCurrent()
      local.set(sessionConsent(), true)
    } }
}

function notifyClaim(context: Context, id: string, title: string) {
  return context.host.call('notify', { title: '点这里打开会话', body: title.slice(0, 300), open: { kind: 'conversation', id } })
}

export const taskIds = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.map((id) => {
  if (typeof id !== 'string') return fail('任务必须使用链接或 GUID')
  return guidOf(id)
}))] : []
