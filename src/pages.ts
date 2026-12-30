import { readWindow } from './read-window.js'
import { pendingDiscovery, resultKey, type Receipt } from './discovery.js'
import { pushPageBadge } from './page-badge.js'
import { PluginError, PluginHostError, type PluginPages, type PluginPageContext } from '@antumi/plugin-sdk'
import { agentCatalog } from './agents.js'
import { BudgetError, withBudget } from './budget.js'
import { assertView, boardRead, boardSnapshot, familyRead, familySnapshot, invalidateViews, listError, VIEW_CHANGED } from './reads.js'
import { coolingOff, OperationGuardError, regulatedLark, type Transport } from './rate.js'
import { serial, storage } from './storage.js'
import { activeAccount, assertLegacySource, checkDraftRevision, checkSaved, profileName, refreshLists, savedAccount, saveSettings, scope, settingsView, storeAccount, writeAccess } from './config.js'
import type { LegacyReader } from './config.js'
import { readLegacy, runLark, type Lark } from './lark.js'
import type { Account, Board, BoardReply, Membership, Mode } from './row.js'
import { generationKey, viewEvidence, viewScope } from './view-evidence.js'
import { pauseIfUnauthorized, revoke, syncActive, syncInfo } from './sync.js'
import { authFailure, RevokedList } from './list-batch.js'
import { guidOf, limited } from './todos.js'
import { problem, taskIds, work } from './work.js'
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
  const open = async (params: Params, context: PluginPageContext, readTransport = transport) => {
    const account = await activeAccount(context, legacy, typeof params.profile === 'string' ? params.profile : undefined)
    const check = profileGuard(context, account, profiles)
    return { account, task: () => guidOf(field(params, 'task')), service: work(context, account, lark, readTransport, check), check }
  }
  const savedGuard = (context: PluginPageContext, account: Account, active: boolean, identity = account.profileIdentity) =>
    profileGuard(context, { ...account, profileIdentity: identity }, profiles, () => {
      checkSaved(context, account)
      if (active && storage(context).get('v4:active') !== account.profile)
        throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
    })
  const locked = async <T>(params: Params, context: PluginPageContext, action: (opened: Awaited<ReturnType<typeof open>>) => Promise<T>, operation: 'write' | 'ignore' | 'restore' = 'write') => {
    const { account, task } = await open(params, context)
    const signature = viewScope(context, account)
    if (params.visibility && params.visibility !== signature) throw new PluginError(VIEW_CHANGED)
    return serial(context, scope(account.profile), async () => {
      if (signature !== viewScope(context, account)) throw new PluginError(VIEW_CHANGED)
      if (syncInfo(context, account).paused) throw new PluginError('档案授权已失效，请重新核对连接。')
      const check = savedGuard(context, account, true)
      await check?.()
      const service = work(context, account, lark, transport, check)
      let failed = true
      try {
        const result = await action({ account, task, service, check })
        failed = false
        return result
      } finally {
        if (operation !== 'restore')
          await service.publishChanges(typeof params.task === 'string' ? [task()] : taskIds(params.tasks), failed && operation === 'write')
        invalidateViews(context, account.profile)
      }
    }).catch((error: unknown) => {
      pauseIfUnauthorized(context, account, signature, error)
      throw error
    }).finally(() => pushPageBadge(context))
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
    try { await profileGuard(context, account, profiles)?.() } catch (error) {
      if (storage(context).get('v4:active') === account.profile && pauseIfUnauthorized(context, account, signature, error))
        await pushPageBadge(context)
      throw error
    }
    const current = await activeAccount(context, legacy, account.profile)
    await assertView(context, account, signature)
    if (viewScope(context, current) !== signature) throw new PluginError(VIEW_CHANGED)
  }

  // Bind both success and failure to the original scope. Nested reads may
  // tolerate a failed detail, but must never turn an expired login into a row.
  const readTask = async <T>(params: unknown, context: PluginPageContext,
    action: (opened: Awaited<ReturnType<typeof open>>) => Promise<T>, writing = false) => {
    let denied: unknown
    const scoped: Transport = (...args) => {
      const send = transport(...args)
      return async (...request) => {
        if (denied) throw denied
        try { return await send(...request) } catch (error) {
          if (authFailure(error)) denied = error
          throw error
        }
      }
    }
    const args = values(params)
    const opened = await open(args, context, scoped)
    const { account } = opened
    const signature = viewScope(context, account)
    if (args.visibility && args.visibility !== signature) throw new PluginError(VIEW_CHANGED)
    if (syncInfo(context, account).paused) throw new PluginError('档案授权已失效，请重新核对连接。')
    try {
      if (writing) {
        const check = savedGuard(context, account, true)
        await check?.()
        opened.service = work(context, account, lark, scoped, async () => {
          if (denied) throw denied
          await check?.()
        })
      }
      const result = await action(opened)
      if (denied) throw denied
      await validateRead(context, account, signature)
      return result
    } catch (error) {
      if (denied || error instanceof OperationGuardError && authFailure(error)) {
        if (storage(context).get('v4:active') !== account.profile && !account.legacySource)
          throw new PluginError(VIEW_CHANGED)
        if (pauseIfUnauthorized(context, account, signature, denied ?? error)) await pushPageBadge(context)
      }
      throw denied ?? error
    }
  }

  const handlers: PluginPages['todos'] = {
    async list(params, context): Promise<BoardReply | null> {
      const args = values(params)
      const mode: Mode = args.mode === 'ignored' ? 'ignored' : args.mode === 'done' || args.done === true ? 'done' : 'open'
      let { account, service } = await open(args, context)
      const client = args.client === true
      const manual = client && !account.legacySource && args.refresh === true && args.snapshot !== true
      if (client && account.legacySource && args.refresh === true) {
        const limited = readWindow(lark, 2)
        service = work(context, account, limited.read, transport, profileGuard(context, account, profiles))
      }
      if (manual) await syncActive(context, lark, transport, profiles, {
        profile: account.profile, step: typeof args.nextBatch === 'string' ? args.nextBatch : undefined
      })
      if (manual) ({ account, service } = await open(args, context))
      const signature = viewScope(context, account)
      const visibility = signature
      if (args.retainVisibility && args.retainVisibility !== visibility) throw new PluginError(VIEW_CHANGED)
      const token = typeof args.nextBatch === 'string' && args.nextBatch ? args.nextBatch : undefined
      const refresh = args.refresh === true
      const info = syncInfo(context, account)
      const local = storage(context)
      const ns = scope(account.profile)
      const dataVersion = JSON.stringify([signature, mode, account.revision, local.get(generationKey(account.profile)),
        local.get(ns + 'view-order'), local.get(ns + 'sync'), local.get(ns + 'title-revision'), info])
      if (client && args.snapshot === true && args.ifVersion === dataVersion) {
        await validateRead(context, account, signature)
        return null
      }
      let board: BoardReply | null = info.paused ? null : mode === 'ignored'
        ? (await service.board(mode, async () => {}, false)).board
        : args.snapshot === true || client && !account.legacySource ? boardSnapshot(context, account, mode) :
        await boardRead(context, account, mode, (publish) => service.board(mode, publish, refresh, token), refresh, token)
          .catch(async (error: unknown) => {
            if (!account.legacySource) {
              if (signature !== viewScope(context, account)) throw new PluginError(VIEW_CHANGED)
              if (error instanceof RevokedList) { revoke(context, account, error.list); throw new PluginError(VIEW_CHANGED) }
              if (pauseIfUnauthorized(context, account, signature, error)) await pushPageBadge(context)
              throw error
            }
            return { profile: account.profile, loadError: listError(error) }
          })
      if (client && mode === 'ignored' && board && !('loadError' in board))
        board.syncedAt = boardSnapshot(context, account, 'open')?.syncedAt
      if (!board && client) board = { profile: account.profile, scope: signature, lists: info.paused ? [] : account.lists,
        rows: [], recent: account.prefs.recent, zone: account.prefs.zone, partial: true }
      if (!board || 'loadError' in board) {
        await validateRead(context, account, signature)
        return board && { ...board, writeAccess: writeAccess(context, account) }
      }
      const current = await service.readThrough(board.rows, mode, board.lists, false, client)
      const rows = await Promise.all(current.map((row) => service.viewFeedback(row, Boolean(board.stale))))
      await validateRead(context, account, signature)
      const lists = client ? board.lists.filter(list => !list.hidden && !list.missing) : board.lists
      return { ...board, lists, visibility, rows, writeAccess: writeAccess(context, account),
        ...(client ? { dataVersion, sync: info, nextBatch: undefined } : {}) }
    },
    async sessions(params, context) {
      const args = values(params)
      const { account } = await open(args, context)
      const signature = viewScope(context, account)
      if (args.visibility !== signature || syncInfo(context, account).paused) throw new PluginError(VIEW_CHANGED)
      const ids = [...new Set(Array.isArray(args.ids) ? args.ids.filter(id => typeof id === 'string' && id) : [])]
      const states = await limited(ids, async (id: string) => {
        try {
          const { conversation } = await context.host.call('conversations.get', { id })
          if (conversation.id === id) return { id, title: conversation.title, waiting: conversation.state === 'waiting', gone: false }
        } catch { /* A host lookup failure never releases the existing association. */ }
      })
      await validateRead(context, account, signature)
      return states.filter(Boolean)
    },
    detail: (params, context) => readTask(params, context, async ({ service, task }) =>
      service.viewFeedback(await service.detail(task()))),
    inbox_detail: (params, context) => readTask(params, context, async ({ account, service, task }) => {
      const args = values(params)
      const guid = task()
      const detail = await service.inboxDetail(guid, args.ignored === true,
        args.parent === null ? null : typeof args.parent === 'string' ? guidOf(args.parent) : undefined)
      let children = {}
      if (!detail.row.ignored && args.family === true && detail.row.children !== 0) {
        try {
          const family = await familyRead(context, account, guid, () => service.inboxFamily(guid), args.refresh === true)
          children = { family: await service.previewFamily(family), summaries: service.summaries }
        } catch (error) { children = { familyError: problem(error) } }
      }
      return { ...detail, ...children }
    }),
    inbox_comments: (params, context) => readTask(params, context, ({ service, task }) => {
      const args = values(params)
      return service.inboxComments(task(), args.ignored === true,
        args.parent === null ? null : typeof args.parent === 'string' ? guidOf(args.parent) : undefined)
    }),
    family: (params, context) => readTask(params, context, async ({ account, service, task }) => {
      const guid = task()
      const refresh = values(params).refresh === true
      const family = values(params).snapshot === true ? familySnapshot(context, account, guid) : await familyRead(context, account, guid, () => service.childRows(guid, refresh), refresh)
      if (!family) throw new PluginError('子任务尚未核实，请重试。')
      const current = await service.readThrough(family.rows, 'open', account.lists, true, values(params).snapshot === true)
      const rows = await Promise.all(current.map((row) => service.viewFeedback(row)))
      const completed = (items: Board['rows']) => items.filter(({ completedAt }) => completedAt).length
      return { ...family, rows, total: family.total + rows.length - family.rows.length,
        done: family.done + completed(rows) - completed(family.rows) }
    }),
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
      if (args.revision !== undefined) checkDraftRevision(context, account, args.revision)
      const signature = viewScope(context, account)
      const group = typeof args.groupOf === 'string' ? args.groupOf : undefined
      if (args.poll === true) return serial(context, scope(account.profile), async () => {
        const view = await settingsView(context, legacy, account.profile, false, base =>
          verifyProfileSelection(context, base, args.profileIdentity, profiles))
        assertLegacySource(account.legacySource, view.account)
        checkDraftRevision(context, view.account, args.revision)
        const identity = await verifyProfileSelection(context, view.account, args.profileIdentity, profiles)
        const pending = pendingDiscovery(context, account.profile, group)
        const result = pending ?? storage(context).get(resultKey(account.profile, group)) as Receipt | undefined
        if (!result?.id || (args.discoveryId !== undefined && args.discoveryId !== result.id) ||
            result.identity !== identity || result.source !== view.account.legacySource)
          throw new PluginError('刷新任务已被替换，已保留当前草稿。')
        if ('error' in result && result.error) throw new PluginError(result.error)
        return { ...view.account, discovering: !!pending, ...(pending ? { discoveryId: pending.id } : {}) }
      })
      return refreshLists(context, account, lark, transport, account.revision,
        (current) => verifyProfileSelection(context, current, args.profileIdentity, profiles), args.profileIdentity,
        typeof args.groupOf === 'string' ? args.groupOf : undefined).catch(error => {
          pauseIfUnauthorized(context, account, signature, error)
          throw error
        })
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
      const local = storage(context)
      if (local.get(scope(saved.profile) + 'sync-request') || local.get(scope(saved.profile) + 'sync-paused')) {
        await pushPageBadge(context)
        await syncActive(context, lark, transport, profiles, { profile: saved.profile, initialize: true })
      }
      return saved
    },
    preview: (params, context) => readTask(params, context, ({ service, task }) => {
      const args = values(params)
      return service.preview(task(), args.source !== undefined || args.target !== undefined ? { source: membership(args.source), target: membership(args.target) } : undefined)
    }),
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
      return readTask(args, context, ({ service, task }) => service.claimStatus(task(), false))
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
      let resultProfile = ''
      const result = await readTask(args, context, async ({ account, task, service }) => {
        resultProfile = account.profile
        return service.ignore(task(), typeof args.nextBatch === 'string' ? args.nextBatch : undefined, {
          parent: args.parent === null ? null : typeof args.parent === 'string' ? guidOf(args.parent) : undefined,
          version: typeof args.version === 'string' ? args.version : undefined
        })
      }, true)
      if ('tasks' in result) { invalidateViews(context, resultProfile); await pushPageBadge(context) }
      return result
    },
    async restore(params, context) {
      const args = values(params)
      const result = await locked(args, context, ({ service }) =>
        service.restore(taskIds(args.tasks), typeof args.undo === 'string' ? args.undo : undefined), 'restore')
      return args.receipt === true ? { tasks: result.restored, skipped: result.skipped, affected: result.affected } : result.skipped ? result : null
    },
    open: (params, context) => readTask(params, context, async () => {
      const id = field(values(params), 'conversation')
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
        throw new PluginError('会话标识无效，请刷新任务后重试。')
      try {
        const { conversation } = await context.host.call('conversations.get', { id })
        if (conversation.id !== id) throw new PluginError('会话关联已变化，请刷新后重试。')
        return { id }
      } catch (error) {
        // The host also reports not-found for conversations hidden from plugins.
        if (error instanceof PluginHostError && error.code === 'not-found') return { unavailable: true }
        throw error
      }
    }),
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
        try { return await service.backfill() } finally { await service.publishChanges(); invalidateViews(context, account.profile) }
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
          const next = guid === account.sessionField ? account : storeAccount(context, account, { sessionField: guid })
          storage(context).set(scope(account.profile) + 'field-ready:' + list.id,
            { field: guid, scope: viewScope(context, next), order: viewEvidence(context, next).begin() })
          return { account: next }
        }
        return { guid }
      })
    }
  }
  return { todos: Object.fromEntries(Object.entries(handlers).map(([method, fn]) => [method, async (params: unknown, original: PluginPageContext) => {
    const context = withBudget(original, 25_000)
    let publish = method === 'save_settings' || method === 'refresh_lists'
    try {
      const result = await fn(params, context)
      if (method === 'inbox_detail' || method === 'list' && !values(params).ifVersion) publish = true
      return result
    } catch (error) {
      if (method === 'list' && error instanceof PluginError && error.message === VIEW_CHANGED) publish = true
      if (method === 'list' && !original.signal.aborted && (error instanceof BudgetError || context.signal.aborted)) {
        const profile = values(params).profile ?? storage(context).get('v4:active')
        throw (typeof profile === 'string' ? coolingOff(context, profile) : undefined) ?? new PluginError(listError(new BudgetError()))
      }
      if (context.signal.aborted && !original.signal.aborted && (error as Error)?.name?.match(/AbortError|TimeoutError/)) {
        const profile = values(params).profile ?? storage(context).get('v4:active')
        throw (typeof profile === 'string' ? coolingOff(context, profile) : undefined) ?? new BudgetError()
      }
      throw error
    } finally {
      if (publish) await pushPageBadge(original)
    }
  }])) }
}
