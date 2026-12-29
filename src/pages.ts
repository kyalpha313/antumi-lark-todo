import { PluginError, type PluginPages, type PluginPageContext } from '@antumi/plugin-sdk'
import { agentCatalog } from './agents.js'
import { BudgetError, withBudget } from './budget.js'
import { assertView, boardRead, boardSnapshot, familyRead, invalidateViews, listError, VIEW_CHANGED } from './reads.js'
import { coolingOff, regulatedLark, type Transport } from './rate.js'
import { serial, storage } from './storage.js'
import { activeAccount, assertLegacySource, checkSaved, profileName, refreshLists, savedAccount, saveSettings, scope, settingsView, storeAccount, writeAccess } from './config.js'
import type { LegacyReader } from './config.js'
import { readLegacy, runLark, type Lark } from './lark.js'
import type { Account, Board, BoardReply, Membership, Mode } from './row.js'
import { viewScope } from './view-evidence.js'
import { guidOf } from './todos.js'
import { point, problem, taskIds, work } from './work.js'
import { profileByName, profileCatalog, profileGuard, verifyProfileSelection, type ProfileReader } from './profiles.js'
import { accessMessage, WRITE_ACCESS } from './access.js'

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

export function createPages(lark: Lark = runLark, legacy: LegacyReader = readLegacy, transport: Transport = regulatedLark, profiles?: ProfileReader): PluginPages {
  const open = async (params: Params, context: PluginPageContext) => {
    const account = await activeAccount(context, legacy, typeof params.profile === 'string' ? params.profile : undefined)
    const check = profileGuard(context, account, profiles)
    return { account, task: () => guidOf(field(params, 'task')), service: work(context, account, lark, transport, check), check }
  }
  const savedGuard = (context: PluginPageContext, account: Account, active: boolean, identity = account.profileIdentity) =>
    profileGuard(context, { ...account, profileIdentity: identity }, profiles, () => {
      checkSaved(context, account)
      if (active && storage(context).get('v4:active') !== account.profile)
        throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
    })
  const locked = async <T>(params: Params, context: PluginPageContext, action: (opened: Awaited<ReturnType<typeof open>>) => Promise<T>, localOnly = false) => {
    const { account, task } = await open(params, context)
    return serial(context, scope(account.profile), async () => {
      const check = savedGuard(context, account, true)
      await check?.()
      try {
        return await action({ account, task, service: work(context, account, lark, transport, check), check })
      } finally { invalidateViews(context, account.profile, localOnly) }
    })
  }
  const edit = async (params: Params, context: PluginPageContext, loadProjects = false) => {
    const selected = profileName(params.profile)
    return (await settingsView(context, legacy, selected, loadProjects, false)).account
  }
  const settingsLocked = async <T>(args: Params, context: PluginPageContext, action: (account: Account, service: ReturnType<typeof work>) => Promise<T>, active = true) => {
    const profile = profileName(args.profile)
    return serial(context, scope(profile), async () => {
      const account = await savedAccount(context, profile)
      if (!account || account.revision !== args.revision || (active && storage(context).get('v4:active') !== profile))
        throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
      const identity = await verifyProfileSelection(context, account, args.profileIdentity, profiles)
      const check = savedGuard(context, account, active, identity)
      await check?.()
      return action(account, work(context, account, lark, transport, check))
    })
  }

  const validateRead = async (context: PluginPageContext, account: Account, signature: string) => {
    await profileGuard(context, account, profiles)?.()
    const current = await activeAccount(context, legacy, account.profile)
    await assertView(context, account, signature)
    if (viewScope(context, current) !== signature) throw new PluginError(VIEW_CHANGED)
  }

  const handlers: PluginPages['todos'] = {
    async list(params, context): Promise<BoardReply | null> {
      const args = values(params)
      const mode: Mode = args.mode === 'ignored' ? 'ignored' : args.mode === 'done' || args.done === true ? 'done' : 'open'
      const { account, service } = await open(args, context)
      const signature = viewScope(context, account)
      const visibility = viewScope(context, account, true)
      if (args.retainVisibility && args.retainVisibility !== visibility) throw new PluginError(VIEW_CHANGED)
      const token = typeof args.nextBatch === 'string' && args.nextBatch ? args.nextBatch : undefined
      const refresh = args.refresh === true
      const board = args.snapshot === true ? boardSnapshot(context, account, mode) :
        await boardRead(context, account, mode, (publish) => service.board(mode, publish, refresh, token), refresh, token)
          .catch((error: unknown) => {
            if (!account.legacySource) throw error
            return { profile: account.profile, loadError: listError(error) }
          })
      if (!board || 'loadError' in board) {
        await validateRead(context, account, signature)
        return board && { ...board, writeAccess: writeAccess(context, account) }
      }
      const current = await service.readThrough(board.rows, mode, board.lists)
      const rows = await Promise.all(current.map((row) => service.viewFeedback(row, Boolean(board.stale))))
      await validateRead(context, account, signature)
      return { ...board, visibility, rows, writeAccess: writeAccess(context, account) }
    },
    async detail(params, context) {
      const { account, service, task } = await open(values(params), context)
      const signature = viewScope(context, account)
      const row = await service.viewFeedback(await service.detail(task()))
      await validateRead(context, account, signature)
      return row
    },
    async family(params, context) {
      const { account, service, task } = await open(values(params), context)
      const guid = task()
      const signature = viewScope(context, account)
      const refresh = values(params).refresh === true
      const family = await familyRead(context, account, guid, () => service.childRows(guid, refresh), refresh)
      const current = await service.readThrough(family.rows, 'open', account.lists, true)
      const rows = await Promise.all(current.map((row) => service.viewFeedback(row)))
      await validateRead(context, account, signature)
      const completed = (items: Board['rows']) => items.filter(({ completedAt }) => completedAt).length
      return { ...family, rows, total: family.total + rows.length - family.rows.length,
        done: family.done + completed(rows) - completed(family.rows) }
    },
    async settings(params, context) {
      const { profile, projects, byName, profileIdentity } = values(params)
      const selected = byName === true ? profileByName(profile, profiles) : profile ? profileName(profile) : undefined
      const preview = profiles ? (profileIdentity === undefined ? false as const
        : (base: Account) => verifyProfileSelection(context, base, profileIdentity, profiles)) : undefined
      return settingsView(context, legacy, selected, projects !== false, preview)
    },
    async list_agents(_params, context) {
      return agentCatalog(context)
    },
    async list_profiles(_params, context) {
      return profileCatalog(context, profiles)
    },
    async refresh_lists(params, context) {
      const args = values(params)
      const account = await edit(args, context)
      if (Object.hasOwn(args, 'legacySource')) assertLegacySource(args.legacySource ?? undefined, account)
      if (args.revision !== undefined && args.revision !== account.revision) throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
      return refreshLists(context, account, lark, transport, account.revision,
        (current) => verifyProfileSelection(context, current, args.profileIdentity, profiles), args.profileIdentity)
    },
    async save_settings(params, context) {
      const args = values(params)
      const draft = args.draft as Account | undefined
      if (!draft || !Array.isArray(draft.lists) || !draft.prefs || !Array.isArray(draft.prefs.extra)) throw new PluginError('缺少设置草稿')
      const view = await settingsView(context, legacy, profileName(draft.profile), true, false)
      const saved = await saveSettings(context, view.account, draft, view.projects, legacy, args.confirmLegacyImport === true, {
        profile: (current) => verifyProfileSelection(context, current, args.profileIdentity, profiles),
        numberField: async (current, list, id) => {
          const fields = await work(context, current, lark, transport).api.listFields(list)
          if (!fields.some((field) => field.type === 'number' && field.guid === id)) throw new PluginError('所选数字字段已不可用，请在清单内重新查找。')
        }
      })
      invalidateViews(context, saved.profile)
      return saved
    },
    async preview(params, context) {
      const args = values(params)
      const { account, service, task } = await open(args, context)
      const signature = viewScope(context, account)
      const preview = await service.preview(task(), args.source !== undefined || args.target !== undefined ? { source: membership(args.source), target: membership(args.target) } : undefined)
      await validateRead(context, account, signature)
      return preview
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
      const { account, service, task } = await open(args, context)
      const signature = viewScope(context, account)
      const status = await service.claimStatus(task(), false)
      await validateRead(context, account, signature)
      return status
    },
    async retry_start(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请先确认补发开工消息')
      return locked(args, context, ({ service, task }) => service.retryStart(task()))
    },
    async confirm_released(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请先核对飞书并确认关联已解除')
      await locked(args, context, ({ service, task }) => service.confirmReleased(task(), field(args, 'holder'), field(args, 'version')))
      return null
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
      return locked(args, context, ({ service, task }) => service.ignore(task(), taskIds(args.children)), true)
    },
    async restore(params, context) {
      const args = values(params)
      await locked(args, context, ({ service }) => service.restore(taskIds(args.tasks), typeof args.undo === 'string' ? args.undo : undefined), true)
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
      return settingsLocked(args, context, async (account, service) => {
        if (account.prefs.numbering !== true) throw new PluginError('请先启用编号并保存设置')
        await service.authorizeNumbers()
        try { return await service.backfill() } finally { invalidateViews(context, account.profile) }
      })
    },
    async discover_session(params, context) {
      const args = values(params)
      return settingsLocked(args, context, async (account, service) => {
        const guid = await service.discoverSession()
        return guid && guid !== account.sessionField ? storeAccount(context, account, { sessionField: guid }) : account
      })
    },
    async number_fields(params, context) {
      const args = values(params)
      return settingsLocked(args, context, async (account, service) => {
        const id = field(args, 'list')
        if (!account.lists.some((list) => list.id === id && !list.missing && !list.hidden)) throw new PluginError('请从当前清单选择字段归属')
        const fields = await service.api.listFields(id)
        return fields.filter(({ guid, name, type }) => typeof guid === 'string' && guid && typeof name === 'string' && name && type === 'number')
          .map(({ guid, name }) => ({ id: String(guid), name: String(name) }))
      }, false)
    },
    async setup_field(params, context) {
      const args = values(params)
      if (args.confirm !== true) throw new PluginError('请先确认飞书字段写入')
      return settingsLocked(args, context, async (account, service) => {
        const list = account.lists.find((item) => item.id === field(args, 'list') && !item.hidden && !item.missing)
        if (!list) throw new PluginError('请从当前清单选择字段归属')
        const kind = args.kind === 'number' ? 'number' : 'session'
        if (kind === 'number' && account.prefs.numbering !== true) throw new PluginError('请先启用编号并保存设置')
        const guid = await service.fieldSetup(list, kind)
        try { await service.checkCurrent() } catch (error) {
          throw new PluginError('字段操作结果待核实。' + problem(error))
        }
        if (kind === 'session') {
          // Attaching an existing field changes availability even when its GUID stays the same.
          invalidateViews(context, account.profile)
          return { account: guid === account.sessionField ? account : storeAccount(context, account, { sessionField: guid }) }
        }
        return { guid }
      })
    }
  }
  return { todos: Object.fromEntries(Object.entries(handlers).map(([method, fn]) => [method, async (params: unknown, original: PluginPageContext) => {
    const context = withBudget(original, 25_000)
    try { return await fn(params, context) } catch (error) {
      if (method === 'list' && !original.signal.aborted && (error instanceof BudgetError || context.signal.aborted)) {
        const profile = values(params).profile ?? storage(context).get('v4:active')
        throw (typeof profile === 'string' ? coolingOff(context, profile) : undefined) ?? new PluginError(listError(new BudgetError()))
      }
      if (context.signal.aborted && !original.signal.aborted && (error as Error)?.name?.match(/AbortError|TimeoutError/)) {
        const profile = values(params).profile ?? storage(context).get('v4:active')
        throw (typeof profile === 'string' ? coolingOff(context, profile) : undefined) ?? new BudgetError()
      }
      throw error
    }
  }])) }
}
