import { mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach } from 'vitest'
import { regulatedLark, type Transport } from './rate.js'
import { storage } from './storage.js'
import { PluginHostError, type PluginHostResult } from '@antumi/plugin-sdk'
import { testPlugin } from '@antumi/plugin-sdk/testing'
import manifest from '../manifest.json' with { type: 'json' }
import { createSchedules } from './archive.js'
import { blank, type LegacyReader } from './config.js'
import type { Json, Lark, Legacy } from './lark.js'
import { createPages } from './pages.js'
import type { ProfileReader } from './profiles.js'
import type { Account, Claimed, ClaimPreview, Membership } from './row.js'
import { createTools } from './tools.js'

export const T = '11111111-2222-4333-8444-555555555555'
export const CHILD = '11111111-2222-4333-8444-555555555556'
export const OTHER = '11111111-2222-4333-8444-555555555557'
export const THIRD = '11111111-2222-4333-8444-555555555558'
export const FIELD = 'field-session'
export const NUMBER = 'field-number'
export const MOVED_NUMBER = 'field-number-two'
export const home: Membership = { list: 'L1', group: 'G1' }
export const second: Membership = { list: 'L2', group: 'G2' }
export const third: Membership = { list: 'L3', group: null }
export const legacy: Legacy = { profile: 'fixture', session_field: FIELD, lists: {
  '清单一': { guid: 'L1', folder: 'a', path: '/work/a', sections: { 分组一: 'G1' } },
  '清单二': { guid: 'L2', folder: null, sections: { 分组二: 'G2' } }
} }

export function account(profile = 'fixture'): Account {
  const settings = blank(profile)
  settings.sessionField = FIELD
  settings.prefs.agent = 'codex'
  settings.lists = [
    { id: 'L1', name: '清单一', groups: [{ id: 'G1', name: '分组一', missing: false }], path: '/work/a', missing: false, hidden: false, numberField: NUMBER },
    { id: 'L2', name: '清单二', groups: [{ id: 'G2', name: '分组二', missing: false }], path: '/work/b', missing: false, hidden: false, numberField: MOVED_NUMBER },
    { id: 'L3', name: '清单三', groups: [], path: null, missing: false, hidden: false, numberField: '' }
  ]
  return settings
}

type TestTask = {
  title: string; description: string; session: string; parent: string | null; where: Membership[]; assignees: string[]
  completedAt: number | null; version?: string; custom: Record<string, string>; comments: string[]; field: boolean
}
export function makeTask(values: Partial<TestTask> = {}): TestTask {
  return { title: '测试任务', description: '第一行\\n第二行', session: '', parent: null, where: [home], assignees: ['test-assignee'],
    completedAt: null, custom: {}, comments: [], field: true, ...values }
}

const dirs = new Set<string>()
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.clear()
})

export function setup(options: { profileReader?: ProfileReader; pageSize?: number; wall?: boolean; first?: Account | null; legacy?: Legacy; legacyReader?: LegacyReader; task?: Partial<TestTask>; chats?: string[]; projects?: string[]; agentList?: PluginHostResult<'agents.list'>; listing?: 'partial' | 'section' | 'complete' | 'empty-fields' | 'null-fields' | 'no-children' } = {}) {
  const dataDir = mkdtempSync(fileURLToPath(new URL('../node_modules/.todo-test-', import.meta.url)))
  dirs.add(dataDir)
  const local = storage({ dataDir })
  let time = Date.now()
  const clock = { now: () => time, pause: async (ms: number, signal: AbortSignal) => { signal.throwIfAborted(); time += ms }, jitter: () => 0, spacing: 320, duration: 50_000 }
  const reply = {
    after: async (_args: string[], _result: Json): Promise<void> => {},
    afterCreate: () => {}
  }
  const transport: Transport = (context, profile, run, optionsForTransport) => {
    const limited = regulatedLark(context, profile, run, { ...optionsForTransport, clock: options.wall ? undefined : clock })
    return async (args, signal) => {
      const result = await limited(args, signal)
      await reply.after(args, result)
      return result
    }
  }
  const original = options.first === undefined ? account() : options.first
  const agentList = options.agentList ?? { agents: [{ kind: 'codex', label: 'Codex', ready: true, disabled: false }, { kind: 'claude', label: 'Claude Code', ready: true, disabled: false }], saved: [], teams: [] }
  const chats = new Map((options.chats ?? ['c1', 'c2']).map((id) => [id, { id, title: `会话 ${id}`, archived: false, agent: 'codex', profileName: null as string | null, projects: options.projects ?? ['/work/a'],
    taskId: null, routineId: null, state: 'idle' as 'idle' | 'running' | 'starting' | 'waiting' | 'stopped', lastTurn: null, pinned: false, source: null, createdAt: 1, updatedAt: 1 }]))
  const datasets = new Map([['fixture', new Map([[T, makeTask(options.task)]])]])
  const fixture = (profile = 'fixture') => {
    if (!datasets.has(profile)) datasets.set(profile, new Map([[T, makeTask()]]))
    return datasets.get(profile)!
  }
  const calls: { cmd: string; params: Json; data: Json; profile: string; args: string[] }[] = []
  const catalog = new Map<string, { guid: string; name: string; groups: { guid: string; name: string; is_default?: boolean }[] }[]>([['fixture', [
    { guid: 'L1', name: '清单一', groups: [{ guid: 'G1', name: '分组一' }] }, { guid: 'L2', name: '清单二', groups: [{ guid: 'G2', name: '分组二' }] },
    { guid: 'L3', name: '清单三', groups: [] }
  ]]])
  const fields = new Map<string, { guid: string; name: string; type: string }[]>([['L1', [
    { guid: FIELD, name: 'Antumi 会话', type: 'text' }, { guid: NUMBER, name: '编号', type: 'number' }
  ]], ['L2', [{ guid: FIELD, name: 'Antumi 会话', type: 'text' }, { guid: MOVED_NUMBER, name: '编号', type: 'number' }]]])
  const reject = { sections: '', create: false, createError: '', titleAfterCreate: '', agents: false, renameUncertain: false, createUncertain: false, createNotSent: false, patch: false, commentUncertain: false, otherClaim: false, badPagination: false, remove: false, rename: false, send: false, sendUncertain: false, activityDuringRead: '' }
  const limits: { cmd: string; profile?: string; remaining: number; error: unknown; afterWrite?: boolean }[] = []
  const detailFieldsOmitted = new Set<string>()
  const inspect = { beforeGet: (_guid: string) => {}, detail: (row: Json) => row, summary: (row: Json, _list: string) => row, childSummary: (row: Json) => row }
  const timeline: { cmd: string; profile: string; at: number }[] = []
  const lark: Lark = async (args) => {
    const flag = (key: string) => args.includes(key) ? args[args.indexOf(key) + 1] ?? '' : ''
    const params = JSON.parse(flag('--params') || '{}') as Json
    const data = JSON.parse(flag('--data') || '{}') as Json
    const profile = flag('--profile')
    if (!profile || args.slice(-4).join(' ') !== `--profile ${profile} --as user`) throw new Error('缺少显式账号')
    const cmd = args.slice(0, args[0] === 'api' || !args[1]?.startsWith('+') ? 3 : 2).join(' ')
    const list = catalog.get(profile) ?? []
    const tasks = fixture(profile)
    const guid = params.task_guid || params.resource_id || flag('--task-id') || args[2]?.split('/').at(-2) || ''
    calls.push({ cmd, params, data, profile, args })
    timeline.push({ cmd, profile, at: options.wall ? Date.now() : time })
    const limit = limits.find((entry) => entry.cmd === cmd && (!entry.profile || entry.profile === profile) && entry.remaining > 0)
    if (limit) { limit.remaining--; if (!limit.afterWrite) throw limit.error }
    const task = tasks.get(guid)
    const page = <T>(items: T[], map?: (entry: T) => unknown) => {
      const offset = Number(params.page_token ?? 0)
      const size = options.pageSize ?? 1
      // Keep the original two-page test fixture when a page size was not specified.
      const end = options.pageSize || !offset ? offset + size : items.length
      const more = reject.badPagination || end < items.length
      return { items: map ? items.slice(offset, end).map(map) : items.slice(offset, end), has_more: more, ...(more ? { page_token: String(reject.badPagination ? 1 : end) } : {}) }
    }
    const response = (guid: string, task: TestTask) => ({
      guid, summary: task.title, description: task.description, url: `https://example.test/task?guid=${guid}`,
      completed_at: String(task.completedAt ?? 0), ...(task.version ? { updated_at: task.version } : {}), due: { timestamp: '1798416000000', is_all_day: true }, parent_task_guid: task.parent,
      subtask_count: [...tasks.values()].filter(({ parent }) => parent === guid).length,
      members: task.assignees.map((id) => ({ role: 'assignee', id })), tasklists: task.where.map(({ list, group }) => ({ tasklist_guid: list, section_guid: group })),
      custom_fields: [...(task.field ? [{ guid: FIELD, text_value: task.session }] : []), ...Object.entries(task.custom).map(([guid, number_value]) => ({ guid, number_value }))]
    })
    const listRow = (guid: string, task: TestTask) => {
      if (!options.listing) return { guid, completed_at: task.completedAt ?? 0 }
      const { custom_fields: _, tasklists: _where, ...partial } = response(guid, task)
      if (options.listing === 'null-fields' && !task.completedAt) return { ...response(guid, task), custom_fields: [{ guid: FIELD, text_value: null }] }
      if (options.listing === 'no-children') {
        const { subtask_count: _, ...raw } = response(guid, task)
        return raw
      }
      if (options.listing === 'empty-fields') return { ...response(guid, task), custom_fields: [] }
      return options.listing === 'complete' ? response(guid, task) : options.listing === 'section' ? { ...partial, section_guid: task.where[0]?.group } : partial
    }
    switch (cmd) {
      case 'task tasklists list': return page(list.map(({ guid, name }) => ({ guid, name })))
      case 'task sections list': {
        if (reject.sections === params.resource_id) throw new Error('分组权限不足')
        return page(list.find((list) => list.guid === params.resource_id)?.groups ?? [])
      }
      case 'task tasklists tasks': return page([...tasks].filter(([, value]) => value.where.some((at) => at.list === params.tasklist_guid) &&
        Boolean(value.completedAt) === params.completed), ([guid, task]) => inspect.summary(listRow(guid, task), params.tasklist_guid))
      case 'task subtasks list': return page([...tasks].filter(([, value]) => value.parent === guid), ([guid, value]) => inspect.childSummary(listRow(guid, value)))
      case 'task custom_fields list': return page(fields.get(params.resource_id) ?? [])
      case 'task custom_fields get': return { custom_field: [...fields.values()].flat().find((field) => field.guid === params.custom_field_guid) }
      case 'task custom_fields create': {
        const custom_field = { guid: 'created-field', type: data.type, name: data.name }
        fields.set(data.resource_id, [...fields.get(data.resource_id) ?? [], custom_field])
        return { custom_field }
      }
      case 'task custom_fields add': {
        const field = [...fields.values()].flat().find(({ guid }) => guid === params.custom_field_guid)
        if (field) fields.set(data.resource_id, [...fields.get(data.resource_id) ?? [], field])
        return {}
      }
    }
    if (!task) throw new Error(`任务不可读 ${guid}`)
    if (cmd === 'task tasks get') {
      inspect.beforeGet(guid)
      const busy = chats.get(reject.activityDuringRead)
      if (busy) { busy.state = 'waiting'; busy.updatedAt = Date.now() }
      const detail = response(guid, task)
      if (detailFieldsOmitted.has(guid)) {
        const { custom_fields: _, ...partial } = detail
        return { task: partial }
      }
      return { task: inspect.detail(detail) }
    }
    if (cmd === 'task tasks patch') {
      if (reject.patch) throw new Error('无写入权限')
      if (data.task.summary !== undefined) task.title = data.task.summary
      if (data.task.description !== undefined) task.description = data.task.description
      for (const item of data.task.custom_fields ?? []) {
        if (item.guid === FIELD) task.session = item.text_value
        else task.custom[item.guid] = item.number_value
      }
    } else if (cmd === 'task +complete') task.completedAt = Date.now()
    else if (cmd === 'task +comment') {
      task.comments.push(flag('--content'))
      if (reject.commentUncertain) throw new Error('评论响应超时')
    } else if (cmd === 'task +tasklist-task-add') {
      const list = flag('--tasklist-id')
      task.where = [...task.where.filter((at) => at.list !== list), { list, group: flag('--section-guid') || null }]
    } else if (cmd.endsWith('/remove_tasklist')) {
      if (reject.remove) throw new Error('403 permission denied：原清单移除失败')
      task.where = task.where.filter((at) => at.list !== data.tasklist_guid)
    } else if (cmd.endsWith('/comments')) return page(task.comments.map((content) => ({ content })))
    else throw new Error(`未模拟的调用 ${cmd}`)
    if (limit?.afterWrite) throw limit.error
    return {}
  }
  let created = 0
  const archived: string[] = []
  const legacyReader = options.legacyReader ?? (async () => options.legacy ?? null)
  const plugin = testPlugin({ manifest, dataDir, tools: createTools(lark, legacyReader, transport, options.profileReader),
    pages: createPages(lark, legacyReader, transport, options.profileReader), schedules: createSchedules(lark, transport, options.profileReader), answers: {
      'agents.list': () => {
        if (reject.agents) throw new PluginHostError('access-denied', 'agents:read 不可用')
        return agentList
      },
      'conversations.list': ({ limit = 100, offset = 0, archived = false }) => {
        const found = [...chats.values()].filter((chat) => chat.archived === archived)
        return { conversations: found.slice(offset, offset + limit), total: found.length }
      },
      'conversations.get': ({ id }) => {
        const conversation = chats.get(id)
        if (!conversation) throw new PluginHostError('not-found', '没有该会话')
        return { conversation }
      },
      'conversations.create': ({ title, projects, agent, profileId }) => {
        if (reject.createNotSent) throw new PluginHostError('failed', '创建响应超时')
        if (reject.create || reject.createError) return { ok: false as const, reason: 'busy', message: reject.createError || '该项目不可用' }
        if (reject.otherClaim) fixture().get(T)!.session = '其他会话｜c2'
        const id = `new-${++created}`
        const saved = agentList.saved.find(({ id }) => id === profileId)
        chats.set(id, { id, title: reject.titleAfterCreate || title || '', projects, agent: saved?.agent ?? agent ?? 'codex', profileName: saved?.name ?? null, taskId: null, routineId: null,
          state: 'idle', createdAt: Date.now(), updatedAt: 1, pinned: false, archived: false, source: null, lastTurn: null })
        reply.afterCreate()
        if (reject.createUncertain) throw new Error('未收到创建响应')
        return { ok: true as const, conversation: chats.get(id)! }
      },
      'conversations.send': () => {
        if (reject.sendUncertain) throw new PluginHostError('failed', '发送响应丢失')
        return reject.send ? { ok: false as const, reason: 'busy', message: '稍后重试' } : { ok: true as const, ref: 'synthetic' }
      },
      'conversations.rename': ({ id, title }) => {
        if (reject.rename) return { ok: false as const, reason: 'busy', message: '会话正忙' }
        const chat = chats.get(id)!
        chat.title = title
        if (reject.renameUncertain) throw new PluginHostError('failed', '改名回执丢失')
        return { ok: true as const }
      },
      'conversations.archive': ({ id }) => { chats.get(id)!.archived = true; archived.push(id); return { ok: true as const } },
      notify: () => ({ shown: 1 })
    } })
  if (original) {
    local.set('v4:active', original.profile)
    local.set(`v4:account:${original.profile}`, original)
  }
  const page = async <R = unknown>(name: string, args: Json = {}) => await plugin.page('todos', name, args) as R
  const call = async (name: string, args: Json = {}, conversation = 'c1') => {
    const result = await plugin.tool(name, args, conversation)
    return typeof result === 'string' ? JSON.parse(result) : 'text' in result ? JSON.parse(result.text) : result
  }
  const preview = (args: Json = {}) => page<ClaimPreview>('preview', { task: T, ...args })
  const claim = (plan: ClaimPreview, args: Json = {}) => page<Claimed>('claim', { task: T, token: plan.token, source: plan.source, target: plan.target, confirm: true, ...args })
  return { fixture, catalog, local, dataDir, chats, lark, transport, calls, limits, agentList, timeline, detailFieldsOmitted, inspect, reply, advance: (ms: number) => { time += ms }, plugin, reject, page, call, preview, claim, fields, archived }
}
