import { createHash, randomUUID } from 'node:crypto'
import { agentCatalog, chooseAgent } from './agents.js'
import { PluginError, type PluginCallFields } from '@antumi/plugin-sdk'
import path from 'node:path'
import { readLegacy, validLegacy, type Legacy, type Lark } from './lark.js'
import { advance, discoveryKey, discoveryPrefix, failDiscovery, pendingDiscovery, resultKey, type Discovery, type Receipt } from './discovery.js'
import { serial, storage } from './storage.js'
import { coolingOff, type Transport } from './rate.js'
import { MAX_GUIDE } from './guides.js'
import { defaults, readPreferences } from './preferences.js'
import { accessMessage, LEGACY_SOURCE_CHANGED, WRITE_ACCESS, type WriteAccess } from './access.js'
import type { Account, Directory, Group, Membership, Settings } from './row.js'

export type Context = PluginCallFields
export type LegacyReader = () => Promise<Legacy | null>
export const DAY = 86_400_000
const ACTIVE = 'v4:active'
const ACCOUNT = 'v4:account:'
const LEGACY_IMPORTED = 'v4:migration:todo-flow-imported'
const configKey = (profile: string) => ACCOUNT + encodeURIComponent(profile)
const catalogKey = (profile: string) => `v4:catalog:${encodeURIComponent(profile)}`
export const scope = (profile: string) => `v4:profile:${encodeURIComponent(profile)}:`
export const visibleIds = (account: Account) => JSON.stringify(account.lists.filter(l => !l.hidden && !l.missing).map(l => l.id).sort())
const changedRange = (account: Account) => [
  [scope(account.profile) + 'access-epoch', randomUUID()],
  [scope(account.profile) + 'sync-request', true]
] as const
export const blank = (profile: string): Account => ({ profile, sessionField: '', prefs: defaults(), lists: [], revision: 0 })

export function migrate(legacy: Legacy): Account {
  return {
    ...blank(legacy.profile), legacy: true, onboarded: true, sessionField: legacy.session_field,
    prefs: { ...defaults(), start: true, prefix: true, notify: true, archive: 7,
      extra: Object.entries(legacy.lists).filter(([name, list]) => name === legacy.crossProjectList || list.guid === legacy.crossProjectList).map(([, list]) => list.guid) },
    lists: Object.entries(legacy.lists).map(([name, list]) => ({
      id: list.guid, name, path: list.path ?? null, ...(list.folder ? { legacyFolder: list.folder } : {}),
      hidden: false, missing: false, numberField: '',
      groups: Object.entries(list.sections).map(([name, id]) => ({ id, name, missing: false }))
    }))
  }
}

export function profileName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().startsWith('-') || /[\u0000-\u001f\u007f]/.test(value) || value.length > 128) {
    throw new PluginError('请输入有效的飞书 CLI profile 名称')
  }
  return value.trim()
}

const storedAccount = (local: ReturnType<typeof storage>, profile: string) => local.get(configKey(profile)) as Account | undefined
export const savedAccount = async (context: Context, profile: string): Promise<Account | undefined> => {
  const raw = storedAccount(storage(context), profile)
  const revoked = storage(context).get(scope(profile) + 'revoked') as string[] | undefined
  return raw && { ...raw, prefs: readPreferences(raw.prefs).prefs,
    lists: revoked?.length ? raw.lists.map(list => revoked.includes(list.id) ? { ...list, missing: true } : list) : raw.lists }
}

export function writeAccess(context: Context, account: Account): WriteAccess | undefined {
  const local = storage(context)
  const saved = storedAccount(local, account.profile)
  const revoked = local.get(scope(account.profile) + 'revoked') as string[] | undefined
  if (revoked?.some(id => account.lists.some(list => list.id === id && !list.missing))) return WRITE_ACCESS.settings_changed
  if (!saved && !account.revision) return account.legacySource ? WRITE_ACCESS.legacy_import_required : WRITE_ACCESS.account_not_saved
  if (!saved || saved.revision !== account.revision || saved.profileIdentity !== account.profileIdentity || account.legacySource) return WRITE_ACCESS.settings_changed
}

export function checkSaved(context: Context, account: Account) {
  const access = writeAccess(context, account)
  if (access) throw new PluginError(accessMessage(access))
}

async function legacyPreview(local: ReturnType<typeof storage>, reader: LegacyReader) {
  // Previously saved candidate accounts also record legacy provenance.
  const imported = () => Boolean(local.get(LEGACY_IMPORTED)) ||
    local.keys(ACCOUNT).some((key) => (local.get(key) as Account | undefined)?.legacy === true)
  if (imported()) return { account: null, problem: '' }
  try {
    const old = await reader()
    if (!old || imported()) return { account: null, problem: '' }
    if (!validLegacy(old)) throw new PluginError('0.3 配置格式不对，需要有效的清单、分组和 ID')
    const account = migrate({ ...old, profile: profileName(old.profile) })
    const legacySource = createHash('sha256').update(JSON.stringify([old, account])).digest('hex')
    return { account: { ...account, legacySource }, problem: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { account: null, problem: `${message}。可在「连接」刷新档案选项或选择已有档案，也可修复旧文件后重新打开设置。` }
  }
}

export async function activeAccount(context: Context, legacyReader: LegacyReader = readLegacy, explicit?: string): Promise<Account> {
  const local = storage(context)
  const active = () => local.get(ACTIVE)
  const fromSaved = async (selected: string) => {
    if (explicit !== undefined && explicit !== selected) throw new PluginError('飞书账号已切换，请刷新后重试')
    return (await savedAccount(context, selected)) ?? blank(selected)
  }
  const selected = active()
  if (typeof selected === 'string') return fromSaved(selected)
  const { account, problem } = await legacyPreview(local, legacyReader)
  const latest = active()
  if (typeof latest === 'string') return fromSaved(latest)
  if (account && (explicit === undefined || explicit === account.profile)) {
    // 迁移预览期间仍可只读浏览 0.3 的任务。
    return account
  }
  throw new PluginError(problem || '请先在设置 → 连接选择飞书账号')
}

export async function* conversations({ host, signal }: Context, archived: boolean, strict = false) {
  const seen = new Set<string>()
  let total: number | undefined
  for (let offset = 0; ; ) {
    signal.throwIfAborted()
    const page = await host.call('conversations.list', { limit: 100, offset, archived })
    if (strict) {
      total ??= page.total
      if (total !== page.total || offset + page.conversations.length > total || !page.conversations.length && offset < total)
        throw new PluginError('Antumi 会话分页未完成，请重新核对')
      for (const { id } of page.conversations) {
        if (seen.has(id)) throw new PluginError('Antumi 会话分页有重复，请重新核对')
        seen.add(id)
      }
    }
    yield* page.conversations
    offset += page.conversations.length
    if (!page.conversations.length || offset >= page.total) break
  }
}

export async function projects(context: Context): Promise<string[]> {
  const found = new Set<string>()
  for (const archived of [false, true]) for await (const chat of conversations(context, archived)) {
    for (const project of chat.projects) if (path.isAbsolute(project)) found.add(path.normalize(project))
  }
  return [...found].sort((a, b) => a.localeCompare(b))
}

export function storeAccount(context: Context, current: Account, changes: Pick<Account, 'sessionField'>): Account {
  const updated = { ...current, ...changes, revision: current.revision + 1 }
  const local = storage(context)
  const raw = storedAccount(local, updated.profile)
  local.set(configKey(updated.profile), raw ? { ...raw, ...changes, revision: updated.revision } : updated)
  return updated
}

function withPreviewCatalog(local: ReturnType<typeof storage>, base: Account, identity?: string): Account {
  const catalog = local.get(catalogKey(base.profile)) as { source?: string; identity?: string; lists: Directory[] } | Directory[] | undefined
  const cached = Array.isArray(catalog)
    ? (identity === undefined && !base.legacySource ? catalog : undefined)
    : catalog?.source === base.legacySource && catalog?.identity === identity ? catalog?.lists : undefined
  return { ...base, ...(identity ? { profileIdentity: identity } : {}), ...(cached ? { lists: cached } : {}) }
}

export async function settingsView(context: Context, legacyReader: LegacyReader, profile?: string, includeProjects = true,
    preview?: false | ((base: Account) => Promise<string | undefined>)): Promise<Settings> {
  const local = storage(context)
  const [active, keys, knownProjects] = await Promise.all([
    local.get(ACTIVE), local.keys(ACCOUNT), includeProjects ? projects(context) : Promise.resolve([])
  ])
  const { account: legacy, problem: legacyProblem } = await legacyPreview(local, legacyReader)
  const current = typeof active === 'string' ? active : legacy?.profile ?? ''
  const selected = profile ?? current
  const raw = selected ? storedAccount(local, selected) : undefined
  const parsed = raw && readPreferences(raw.prefs)
  const saved = raw && parsed ? { ...raw, prefs: parsed.prefs } : undefined
  const profiles = [...new Set([...keys.map((key) => decodeURIComponent(key.slice(ACCOUNT.length))), ...(legacy ? [legacy.profile] : [])])]
  const base = saved ?? (legacy?.profile === selected ? legacy : blank(selected))
  const account = selected && !saved && preview !== false
    ? withPreviewCatalog(local, base, await preview?.(base)) : base
  const discoveries = selected ? local.keys(discoveryPrefix(selected)).flatMap(key => {
    const job = local.get(key) as Discovery | undefined
    return job && job.source === account.legacySource && job.identity === account.profileIdentity
      ? [{ id: job.id, groupOf: job.groupOf }] : []
  }) : []
  return { active: current, profiles, account, projects: knownProjects, ...(discoveries.length ? { discoveries } : {}),
    legacy: legacy && !storedAccount(local, legacy.profile) ? legacy : null, legacyProblem,
    preferencesProblem: parsed?.invalid.length ? '部分偏好无效，受影响的自动操作已关闭。请核对「工作方式」后保存此档案设置。' : '',
    archiveProblem: String(local.get(scope(selected) + 'archive-progress') ?? ''),
    numberingProblems: (local.get(`${scope(selected)}numbering-problems`) ?? []) as Settings['numberingProblems'] }
}

export function assertLegacySource(expected: unknown, current: Account | undefined) {
  if (expected !== current?.legacySource) throw new PluginError(LEGACY_SOURCE_CHANGED)
}

// Only catalog commits between these revisions are safe to merge by stable ID.
// An explicit save or field change always breaks the chain.
const spanKey = (profile: string) => scope(profile) + 'directory-span'
function catalogFloor(context: Context, account: Account) {
  const span = storage(context).get(spanKey(account.profile)) as { from: number; revision: number } | undefined
  return span?.revision === account.revision ? span.from : account.revision
}
export function checkDraftRevision(context: Context, account: Account, revision: unknown) {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) ||
      revision > account.revision || revision < catalogFloor(context, account))
    throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
}

export async function saveSettings(context: Context, original: Account, draft: Account, knownProjects: string[], legacyReader: LegacyReader, confirmLegacyImport: boolean,
    validate: { profile?: (account: Account) => Promise<string | undefined>; numberField?: (account: Account, list: string, id: string) => Promise<void> } = {}): Promise<Account> {
  const profile = profileName(draft.profile)
  return serial(context, scope(profile), async () => {
    const local = storage(context)
    const stored = await savedAccount(context, profile)
    const base = stored ?? original
    checkDraftRevision(context, base, draft.revision)
    if ((stored && draft.legacySource) || (!stored && draft.revision > 0))
      throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
    if (confirmLegacyImport === true && !draft.legacySource) throw new PluginError(LEGACY_SOURCE_CHANGED)
    assertLegacySource(draft.legacySource, base)
    if (base.legacySource && confirmLegacyImport !== true) throw new PluginError(accessMessage(WRITE_ACCESS.legacy_import_required))
    const identity = validate.profile ? await validate.profile(base) : base.profileIdentity
    if (base.profileIdentity && identity !== base.profileIdentity) throw new PluginError('此档案的身份与已保存档案不一致，请在「连接」重新核对。')
    if (!stored && draft.profileIdentity !== identity && (draft.profileIdentity || (identity && draft.lists.length)))
      throw new PluginError('档案身份与当前清单草稿不一致，请在「连接」重新选择并刷新清单。')
    const current = stored ?? withPreviewCatalog(local, base, identity)
    const recheckIdentity = async () => {
      if (identity && validate.profile && await validate.profile(base) !== identity)
        throw new PluginError('飞书档案身份或目录已变化。请在「连接」刷新后重新选择。')
    }
    const directory = (value: string | null | undefined, previous: string | null | undefined) => {
      if (value == null || value === previous || knownProjects.includes(value)) return value
      throw new PluginError('工作目录必须来自 Antumi 已使用的项目')
    }
    const lists = current.lists.map((list) => {
      const edit = draft.lists.find((item) => item.id === list.id)
      if (!edit) return list
      const { legacyFolder, guide: _, ...metadata } = list
      return { ...metadata, ...(legacyFolder && edit.legacyFolder === legacyFolder ? { legacyFolder } : {}),
        path: directory(edit.path, list.path) ?? null, hidden: edit.hidden === true,
        ...(typeof edit.guide === 'string' ? { guide: edit.guide.slice(0, MAX_GUIDE) } : {}),
        numberField: typeof edit.numberField === 'string' ? edit.numberField.trim() : list.numberField,
        groups: list.groups.map((group) => {
          const match = edit.groups.find((item) => item.id === group.id)
          if (!match) return group
          const { path: _, ...rest } = group
          const value = directory(match.path, group.path)
          return value === undefined ? rest : { ...rest, path: value }
        }) }
    })
    const { prefs, invalid } = readPreferences(draft.prefs)
    if (invalid.includes('zone')) throw new PluginError('请输入有效的 IANA 时区或留空跟随系统')
    if (invalid.length) throw new PluginError('设置包含无效的偏好值，请重新打开设置，核对后保存')
    const agent = prefs.agent.trim().slice(0, 208)
    if (agent && agent !== current.prefs.agent) {
      const { error } = chooseAgent(await agentCatalog(context), agent)
      if (error) throw new PluginError(error + '。请刷新智能体并重新选择')
    }
    if (validate.numberField) for (const list of lists) {
      if (list.numberField && list.numberField !== current.lists.find(({ id }) => id === list.id)?.numberField) {
        await recheckIdentity()
        await validate.numberField(current, list.id, list.numberField)
      }
    }
    const account: Account = { profile, ...(identity ? { profileIdentity: identity } : {}), ...(current.legacy ? { legacy: true } : {}),
      ...(current.onboarded || (draft.onboarded && current.sessionField) ? { onboarded: true } : {}),
      revision: current.revision + 1, lists, sessionField: current.sessionField,
      prefs: {
        ...prefs, agent, extra: lists.filter((list) => prefs.extra.includes(list.id)).map((list) => list.id), guide: prefs.guide.slice(0, MAX_GUIDE)
      }
    }
    if (draft.legacySource) {
      const latest = await legacyPreview(local, legacyReader)
      assertLegacySource(draft.legacySource, latest.account?.profile === profile ? latest.account : undefined)
    }
    await recheckIdentity()
    local.setMany([[configKey(profile), account], [ACTIVE, profile],
      ...(!stored || local.get(ACTIVE) !== profile || identity !== stored.profileIdentity || visibleIds(stored) !== visibleIds(account)
        ? changedRange(account) : []), ...(!stored && current.legacy ? [[LEGACY_IMPORTED, profile] as const] : [])])
    for (const key of local.keys(discoveryPrefix(profile))) {
      const job = local.get(key) as Discovery | undefined
      if (!job || job.source !== current.legacySource || job.identity !== identity) continue
      delete job.source
      job.revision = account.revision
      local.set(key, job)
    }
    return account
  })
}

export function mergeCatalog<T extends { id: string; missing: boolean }, U extends { id: string }>(previous: T[], live: U[], update: (item: U, old?: T) => T): T[] {
  const incoming = new Map(live.map((item) => [item.id, item]))
  const merged = previous.map((old) => {
    const item = incoming.get(old.id)
    incoming.delete(old.id)
    return item ? update(item, old) : { ...old, missing: true }
  })
  return merged.concat([...incoming.values()].map((item) => update(item)))
}

type LiveList = { id: string; name: string; groups: Omit<Group, 'path' | 'missing'>[] }
export function mergeLists(previous: Directory[], live: LiveList[]): Directory[] {
  return mergeCatalog(previous, live, (item, old) => ({
    path: null, hidden: false, numberField: '', ...old, id: item.id, name: item.name, missing: false,
    groups: mergeCatalog(old?.groups ?? [], item.groups, (group, oldGroup) => ({ ...oldGroup, ...group, missing: false }))
  }))
}

const refreshing = new Map<string, Promise<Account>>()
export function refreshLists(context: Context, account: Account, lark: Lark, transport: Transport, expectedRevision: number,
    verify: (current: Account) => Promise<string | undefined>, selectedIdentity?: unknown, groupOf?: string, backgroundId?: string): Promise<Account & { discovering?: boolean; discoveryId?: string }> {
  const key = JSON.stringify([context.dataDir, account.profile, account.legacySource, expectedRevision, selectedIdentity, groupOf, backgroundId])
  const existing = refreshing.get(key)
  if (existing) return existing
  const pending = serial(context, `${scope(account.profile)}catalog`, async () => {
    const cache = storage(context)
    const saved = await savedAccount(context, account.profile)
    const current = saved ?? account
    checkDraftRevision(context, current, expectedRevision)
    const revision = current.revision
    assertLegacySource(account.legacySource, current)
    const prefix = scope(account.profile)
    const pendingKey = discoveryKey(account.profile, groupOf)
    const pending = pendingDiscovery(context, account.profile, groupOf)
    if (backgroundId && pending?.id !== backgroundId) return current
    const epoch = cache.get(prefix + 'access-epoch') as string | undefined
    let runningId = backgroundId
    try {
      const identity = await verify(current)
      const preview = saved ?? withPreviewCatalog(cache, current, identity)
      const matching = pending && pending.identity === identity && pending.source === current.legacySource
      if (backgroundId && !matching) throw new PluginError('飞书档案身份或目录已变化。')
      if (groupOf && !preview.lists.some(list => list.id === groupOf && !list.missing))
        throw new PluginError('该清单不在当前目录')
      const checkedKey = resultKey(account.profile, groupOf)
      const previous = cache.get(checkedKey) as Receipt | undefined
      if (!pending && !backgroundId && previous?.revision === revision && !previous.error &&
          previous.source === current.legacySource && previous.identity === identity && Date.now() - previous.at < 2500)
        return preview
      const job: Discovery = matching && pending.epoch === epoch ? { ...pending, revision }
        : { id: matching ? pending.id : randomUUID(), profile: current.profile, identity, revision,
            source: current.legacySource, epoch, groupOf, items: [], cursors: [], failures: 0, at: Date.now() }
      const waiting = { ...preview, discovering: true, discoveryId: job.id }
      runningId = job.id
      cache.set(pendingKey, job)
      if ((matching && !backgroundId) || (job.retryAt ?? 0) > Date.now() || coolingOff(context, current.profile))
        return waiting
      const live = await advance(context, job, lark, transport, !!backgroundId, async () => {
        if (epoch !== cache.get(prefix + 'access-epoch') ||
            storedAccount(cache, account.profile)?.revision !== saved?.revision)
          throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
        if (identity && await verify(current) !== identity)
          throw new PluginError('飞书档案身份或目录已变化。请在「连接」刷新后重新选择。')
      })
      return await serial(context, scope(account.profile), async () => {
        const local = storage(context)
        const saved = storedAccount(local, account.profile)
        const current = saved ? { ...saved, prefs: readPreferences(saved.prefs).prefs } : account
        if (current.revision !== revision) throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
        assertLegacySource(account.legacySource, current)
        if (await verify(current) !== identity) throw new PluginError('飞书档案身份或目录已变化。请在「连接」刷新后重新选择。')
        const preview = saved ? current : withPreviewCatalog(local, current, identity)
        if (epoch !== local.get(prefix + 'access-epoch')) throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
        if (!live) return waiting
        const lists = groupOf ? preview.lists.map(list => list.id !== groupOf ? list : {
          ...list, groups: mergeCatalog(list.groups, live, (group, old) => ({ ...old, ...group, missing: false }))
        }) : mergeCatalog(preview.lists, live, (item, old) => ({
          path: null, hidden: preview.lists.length > 0, numberField: '', groups: [], ...old, id: item.id, name: item.name, missing: false
        }))
        const changed = !groupOf || JSON.stringify(lists) !== JSON.stringify(preview.lists)
        const next = { ...preview, lists, revision: current.revision + (saved && changed ? 1 : 0) }
        const provenance = { ...(current.legacySource ? { source: current.legacySource } : {}), ...(identity ? { identity } : {}) }
        const changes: Parameters<typeof local.setMany>[0] = saved && changed ? [
          [configKey(account.profile), { ...saved, lists: next.lists, revision: next.revision }],
          [spanKey(account.profile), { from: catalogFloor(context, current), revision: next.revision }],
          ...(!groupOf ? [[prefix + 'revoked', [] as string[]] as const] : []),
          ...(!groupOf && (visibleIds(saved) !== visibleIds(next) || (local.get(prefix + 'revoked') as string[] | undefined)?.length) ? changedRange(next) : [])
        ] : !saved ? [[catalogKey(account.profile), { ...provenance, lists: next.lists }]] : []
        local.setMany([...changes, [checkedKey, { ...provenance, id: job.id, at: Date.now(), revision: next.revision }]], [pendingKey])
        return next
      })
    } catch (error) {
      const job = pendingDiscovery(context, account.profile, groupOf)
      if (job && job.id === runningId && epoch === cache.get(prefix + 'access-epoch') &&
          storedAccount(cache, account.profile)?.revision === saved?.revision)
        failDiscovery(context, job, /403|权限/.test(String(error)) ? '没有读取权限，请检查清单权限。' : '后台读取未完成，已保留原清单。')
      throw error
    }
  })
  refreshing.set(key, pending)
  void pending.finally(() => { if (refreshing.get(key) === pending) refreshing.delete(key) }).catch(() => undefined)
  return pending
}

export function directoryFor(lists: Directory[], at: Membership): { path: string | null; legacyFolder?: string } | null {
  const list = lists.find(({ id }) => id === at.list)
  if (!list || list.hidden || list.missing) return null
  const group = at.group ? list.groups.find(({ id, missing }) => id === at.group && !missing) : undefined
  if (at.group && !group) return null
  if (group?.path !== undefined) return { path: group.path }
  return list.path ? { path: list.path } : list
}

export const inProject = (project: string, mapped: { path: string | null; legacyFolder?: string } | null): boolean => {
  if (!mapped) return false
  if (!mapped.path) return Boolean(mapped.legacyFolder && project.split(path.sep).includes(mapped.legacyFolder))
  const relative = path.relative(mapped.path, project)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}
