import { PluginError, type PluginPages, type PluginPageContext } from '@antumi/plugin-sdk'
import { agentCatalog } from './agents.js'
import { BudgetError, withBudget } from './budget.js'
import { boardRead, familyRead, invalidateViews } from './reads.js'
import { coolingOff, regulatedLark, type Transport } from './rate.js'
import { serial, storage } from './storage.js'
import { activeAccount, assertLegacySource, profileName, refreshLists, savedAccount, saveSettings, scope, settingsView, storeAccount } from './config.js'
import type { LegacyReader } from './config.js'
import { readLegacy, runLark, type Lark } from './lark.js'
import type { Account, Membership, Mode } from './row.js'
import { guidOf } from './todos.js'
import { checkSaved, point, taskIds, work } from './work.js'

type Params = Record<string, unknown>
const values = (params: unknown): Params => (typeof params === 'object' && params !== null ? params : {}) as Params
export const field = (params: Params, key: string): string => {
  const value = params[key]
  if (typeof value !== 'string' || !value.trim()) throw new PluginError(`缺少 ${key}`)
  return value.trim()
}
export function membership(value: unknown): Membership | null {
  if (value == null) return null
  const params = values(value)
  return { list: field(params, 'list'), group: typeof params.group === 'string' && params.group ? params.group : null }
}

export function createPages(lark: Lark = runLark, legacy: LegacyReader = readLegacy, transport: Transport = regulatedLark): PluginPages {
  const open = async (params: Params, context: PluginPageContext) => {
    const account = await activeAccount(context, legacy, typeof params.profile === 'string' ? params.profile : undefined)
    return { account, task: () => guidOf(field(params, 'task')), service: work(context, account, lark, transport) }
  }
  const locked = async <T>(params: Params, context: PluginPageContext, action: (opened: Awaited<ReturnType<typeof open>>) => Promise<T>) => {
    const profile = (await open(params, context)).account.profile
    return serial(context, scope(profile), async () => {
      const current = await open({ ...params, profile }, context)
      await checkSaved(context, current.account)
      try { return await action(current) } finally { invalidateViews(context, profile) }
    })
  }
  const edit = async (params: Params, context: PluginPageContext, loadProjects = false) => {
    const selected = profileName(params.profile)
    return (await settingsView(context, legacy, selected, loadProjects)).account
  }

  const handlers: PluginPages['todos'] = {
    async list(params, context) {
      const args = values(params)
      const mode: Mode = args.mode === 'ignored' ? 'ignored' : args.mode === 'done' || args.done === true ? 'done' : 'open'
      const { account, service } = await open(args, context)
      const board = await boardRead(context, account, mode, () => service.board(mode), args.refresh === true)
      return { ...board, rows: await Promise.all(board.rows.map((row) => service.viewFeedback(row, Boolean(board.stale)))) }
    },
    async detail(params, context) {
      const { service, task } = await open(values(params), context)
      return service.viewFeedback(await service.detail(task()))
    },
    async family(params, context) {
      const { account, service, task } = await open(values(params), context)
      const guid = task()
      const family = await familyRead(context, account.profile, guid, account.revision, () => service.childRows(guid), values(params).refresh === true)
      return { ...family, rows: await Promise.all(family.rows.map((row) => service.viewFeedback(row))) }
    },
    async settings(params, context) {
      const { profile, projects } = values(params)
      return settingsView(context, legacy, profile ? profileName(profile) : undefined, projects !== false)
    },
    async list_agents(_params, context) {
      return agentCatalog(context)
    },
    async refresh_lists(params, context) {
      const args = values(params)
      const account = await edit(args, context)
      if (Object.hasOwn(args, 'legacySource')) assertLegacySource(args.legacySource ?? undefined, account)
      return refreshLists(context, account, lark, transport)
    },
    async save_settings(params, context) {
      const draft = values(params).draft as Account | undefined
      if (!draft || !Array.isArray(draft.lists) || !draft.prefs || !Array.isArray(draft.prefs.extra)) throw new PluginError('缺少设置草稿')
      const view = await settingsView(context, legacy, profileName(draft.profile))
      return saveSettings(context, view.account, draft, view.projects, legacy)
    },
    async preview(params, context) {
      const args = values(params)
      const { service, task } = await open(args, context)
      return service.preview(task(), args.source !== undefined || args.target !== undefined ? { source: membership(args.source), target: membership(args.target) } : undefined)
    },
    async claim(params, context) {
      const args = values(params)
      return locked(args, context, ({ service, task }) => service.claimPage(task(), {
        token: field(args, 'token'), source: membership(args.source), target: membership(args.target), confirm: args.confirm === true,
        skipComment: args.skipComment === true, retryBinding: args.retryBinding === true, ...(typeof args.existing === 'string' ? { existing: args.existing } : {})
      }))
    },
    async claim_status(params, context) {
      const args = values(params)
      if (args.verify === true) return locked(args, context, ({ service, task }) => service.claimStatus(task(), true, {
        version: typeof args.version === 'number' ? args.version : undefined, attempt: typeof args.attempt === 'string' ? args.attempt : undefined
      }))
      const { service, task } = await open(args, context)
      return service.claimStatus(task(), false)
    },
    async retry_start(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请先确认补发开工消息')
      return locked(args, context, ({ service, task }) => service.retryStart(task()))
    },
    async clear_claim_conflict(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请先确认清除本机的领取记录')
      return locked(args, context, ({ service, task }) => service.clearPageConflict(task(), field(args, 'attempt'), field(args, 'holder')))
    },
    async abandon_claim_creation(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请先确认放弃这次未确认的创建记录')
      return locked(args, context, ({ service, task }) => service.abandonCreation(task(), field(args, 'attempt')))
    },
    async sync_title(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请确认同步会话标题')
      return locked(args, context, ({ service, task }) => service.syncTaskTitle(task(), field(args, 'conversation')))
    },
    async ignore(params, context) {
      const args = values(params)
      const opened = await open(args, context)
      return serial(context, scope(opened.account.profile), async () => {
        const { service, task } = await open({ ...args, profile: opened.account.profile }, context)
        const result = await service.ignore(task(), taskIds(args.children))
        invalidateViews(context, opened.account.profile)
        return result
      })
    },
    async restore(params, context) {
      const args = values(params)
      const opened = await open(args, context)
      await serial(context, scope(opened.account.profile), async () => {
        const { service } = await open({ ...args, profile: opened.account.profile }, context)
        await service.restore(taskIds(args.tasks), typeof args.undo === 'string' ? args.undo : undefined)
        invalidateViews(context, opened.account.profile)
      })
      return null
    },
    async open(params, context) {
      const id = field(values(params), 'conversation')
      const { conversation } = await context.host.call('conversations.get', { id })
      await point(context, id, conversation.title)
      return null
    },
    async confirm_session(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请确认关联字段的可见范围')
      return locked(args, context, ({ service }) => service.confirmSession())
    },
    async number_tasks(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请先确认编号写入')
      return locked(args, context, async ({ account, service }) => {
        if (account.prefs.numbering !== true) throw new PluginError('请先启用编号并保存设置')
        await service.authorizeNumbers()
        return service.backfill()
      })
    },
    async discover_session(params, context) {
      const args = values(params)
      return locked(args, context, async ({ account, service }) => {
        const guid = await service.discoverSession()
        return guid && guid !== account.sessionField ? storeAccount(context, account, { sessionField: guid }) : account
      })
    },
    async setup_field(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请先确认飞书字段写入')
      const profile = profileName(args.profile)
      return serial(context, scope(profile), async () => {
        const account = await savedAccount(context, profile)
        if (!account) throw new PluginError('请先保存此账号的设置')
        const list = account.lists.find((item) => item.id === field(args, 'list') && !item.hidden && !item.missing)
        if (!list) throw new PluginError('请从当前清单选择字段归属')
        const kind = args.kind === 'number' ? 'number' : 'session'
        if (kind === 'number' && account.prefs.numbering !== true) throw new PluginError('请先启用编号并保存设置')
        const guid = await work(context, account, lark, transport).fieldSetup(list, kind)
        if (kind === 'session') return { account: guid === account.sessionField ? account : storeAccount(context, account, { sessionField: guid }) }
        return { guid }
      })
    }
  }
  return { todos: Object.fromEntries(Object.entries(handlers).map(([method, fn]) => [method, async (params: unknown, original: PluginPageContext) => {
    const context = withBudget(original, 25_000)
    try { return await fn(params, context) } catch (error) {
      if (context.signal.aborted && !original.signal.aborted && (error as Error)?.name?.match(/AbortError|TimeoutError/)) {
        const profile = values(params).profile ?? storage(context).get('v4:active')
        throw (typeof profile === 'string' ? coolingOff(context, profile) : undefined) ?? new BudgetError()
      }
      throw error
    }
  }])) }
}
