import { pauseIfUnauthorized } from './sync.js'
import { pushPageBadge } from './page-badge.js'
import { PluginError, type PluginCallFields } from '@antumi/plugin-sdk'
import { BudgetError, requireTime, withBudget } from './budget.js'
import { isLimit, OperationGuardError } from './rate.js'
import { invalidateViews, VIEW_CHANGED } from './reads.js'
import { regulatedLark, type Transport } from './rate.js'
import { serial, storage } from './storage.js'
import { activeAccount, checkSaved, savedAccount, scope, writeAccess, type LegacyReader } from './config.js'
import { accessMessage, WRITE_ACCESS } from './access.js'
import { readLegacy, runLark, type Lark } from './lark.js'
import { field, membership } from './pages.js'
import { guidOf } from './todos.js'
import { conversationKey, problem, taskIds, work } from './work.js'
import { profileGuard, type ProfileReader } from './profiles.js'
import type { Account } from './row.js'
import { viewScope } from './view-evidence.js'

type Args = Record<string, unknown>
type Context = PluginCallFields & { conversationId?: string | undefined }
const show = (value: unknown) => JSON.stringify(value)
const TEXT_LIMIT = 50_000 // SDK 0.22 serialized tool response limit.
type Outcome = { task: string; status: string; result?: unknown; reason?: string; next?: string; titleProblem?: string }

export function batchReceipt(outcomes: Outcome[]) {
  const guides = new Map<string, string>()
  const rows = outcomes.map((row) => {
    if (!row.result || typeof row.result !== 'object') return row
    const result = { ...row.result } as Record<string, unknown>
    if (typeof result.guide === 'string' && result.guide) {
      const existing = guides.get(result.guide)
      if (existing) { delete result.guide; result.guideRef = existing }
      else guides.set(result.guide, row.task)
    }
    return { ...row, result }
  })
  if (show(rows).length <= 50_000) return show(rows)
  return show(rows.map(({ task, status, result, reason, next, titleProblem }) => ({
    task, status, ...(result && typeof result === 'object' && 'stage' in result ? { stage: result.stage } : {}),
    ...(reason ? { reason: reason.slice(0, 250) } : {}), ...(titleProblem ? { titleProblem: titleProblem.slice(0, 250) } : {}),
    next: next ?? '按 GUID 使用 read_todo 获取完整结果和工作指引'
  })))
}
const requiredId = (context: Context) => {
  if (!context.conversationId) throw new PluginError('只能在 Antumi 会话里使用')
  return context.conversationId
}

export function createTools(lark: Lark = runLark, legacy: LegacyReader = readLegacy, transport: Transport = regulatedLark, profiles?: ProfileReader) {
  const linkedProfile = (context: Context) => {
    const linked = context.conversationId && storage(context).get(conversationKey(context.conversationId))
    return (linked as { profile?: string } | undefined)?.profile || undefined
  }
  const accountFor = async (context: Context) => {
    const linked = linkedProfile(context)
    return (linked && await savedAccount(context, linked)) || activeAccount(context, legacy, linked)
  }
  const mutationGuard = (context: Context, account: Account) => profileGuard(context, account, profiles, () => {
    checkSaved(context, account)
    const selected = linkedProfile(context) ?? storage(context).get('v4:active')
    if (selected !== account.profile) throw new PluginError(accessMessage(WRITE_ACCESS.settings_changed))
  })
  const projectScope = async (context: Context) =>
    [...new Set((await context.host.call('conversations.get', { id: requiredId(context) })).conversation.projects)].sort()
  const reader = (context: Context, account: Account) => {
    const signature = viewScope(context, account)
    const check = profileGuard(context, account, profiles)
    return {
      service: work(context, account, lark, transport, check),
      assertCurrent() {
        const selected = linkedProfile(context) ?? storage(context).get('v4:active')
        const access = writeAccess(context, account)
        if ((selected !== account.profile && !(typeof selected !== 'string' && account.legacySource)) ||
            access?.reason === 'settings_changed' || viewScope(context, account) !== signature) throw new PluginError(VIEW_CHANGED)
        return access
      },
      async validate(projects?: string[] | null) {
        try {
          if (projects && JSON.stringify(await projectScope(context)) !== JSON.stringify(projects)) throw new PluginError(VIEW_CHANGED)
          await check?.()
          const current = await accountFor(context)
          if (viewScope(context, current) !== signature) throw new PluginError(VIEW_CHANGED)
        } catch {
          context.signal.throwIfAborted()
          throw new PluginError(VIEW_CHANGED)
        }
      }
    }
  }
  const change = async <T>(args: Args, original: Context, action: (service: ReturnType<typeof work>, id: string, guid: string) => Promise<T>, updateTitle: boolean | 'append' = false) => {
    const context = withBudget(original, 49_500)
    if (args.confirmed !== true) throw new PluginError('请先取得用户对所选任务及此项操作的明确授权，再传入 confirmed=true')
    const id = requiredId(context)
    const account = await accountFor(context)
    const { profile } = account
    const signature = viewScope(context, account)
    return serial(context, scope(profile), () => serial(context, conversationKey(id), async () => {
      const check = mutationGuard(context, account)
      await check?.()
      const service = work(context, account, lark, transport, check)
      const tasks = taskIds(args.tasks)
      if (args.task !== undefined) tasks.unshift(guidOf(field(args, 'task')))
      if (!tasks.length) throw new PluginError('请明确指定 task 或 tasks')
      if (tasks.length > 50) throw new PluginError('一次最多操作 50 条已确认的任务')
      const resultFor = async (guid: string) => {
        let result
        let failed = true
        try {
          result = await action(service, id, guid)
          failed = false
        } catch (error) {
          pauseIfUnauthorized(context, account, signature, error)
          throw error
        } finally {
          await service.publishChanges([guid], failed)
          invalidateViews(context, profile)
        }
        if (!updateTitle || args.tasks !== undefined) return result
        const titleProblem = await service.syncTitle(id, updateTitle === 'append')
        return titleProblem ? { ...result, titleProblem } : result
      }
      if (args.tasks === undefined) return show(await resultFor(tasks[0]!))
      const results: Outcome[] = []
      let deferred: string | undefined
      for (const guid of new Set(tasks)) {
        if (deferred) { results.push({ task: guid, status: '待继续', reason: deferred, next: '用原操作仅提交待继续任务的 GUID' }); continue }
        try {
          requireTime(context, 850)
          results.push({ task: guid, status: '已处理', result: await resultFor(guid) })
        } catch (error) {
          const reason = problem(error)
          if (error instanceof BudgetError || error instanceof OperationGuardError || isLimit(error) || context.signal.aborted) {
            deferred = reason
            results.push({ task: guid, status: '待继续', reason, next: '先用 read_todo 核实此任务，再用原操作继续' })
          } else results.push({ task: guid, status: reason.includes('已忽略') ? '已跳过' : '失败', reason, next: '核实原因后按 GUID 重试' })
        }
      }
      if (updateTitle) {
        const first = results.find((item) => item.status === '已处理')
        if (first) {
          const problem = await service.syncTitle(id, updateTitle === 'append')
          if (problem) first.titleProblem = problem
        }
      }
      return batchReceipt(results)
    })).catch((error: unknown) => {
      pauseIfUnauthorized(context, account, signature, error)
      throw error
    }).finally(() => pushPageBadge(original))
  }
  return {
    async list_todos(args: Args, context: Context) {
      const account = await accountFor(context)
      const { service, validate, assertCurrent } = reader(context, account)
      const projects = args.all === true ? null : await projectScope(context)
      if (projects?.length === 0) throw new PluginError('这个会话没有选项目，可用 all 列出全部待办')
      const data = await service.candidates(projects).finally(() => validate(projects))
      const access = assertCurrent()
      const text = show({ ...data, writeAccess: access })
      if (text.length <= TEXT_LIMIT) return text
      const tasks: Pick<typeof data.tasks[number], 'id' | 'title' | 'stage'>[] = []
      const partial = { tasks, ignored: data.ignored, writeAccess: access,
        partial: data.partial, warning: data.warning && { ...data.warning, message: data.warning.message.slice(0, 500) },
        total: data.tasks.length, omitted: data.tasks.length, unresolvedCount: data.unresolved?.length ?? 0,
        note: '结果超出工具回执长度，仅展示部分任务和简要字段。',
        next: '在待办页或飞书查看完整列表，使用 read_todo 按 GUID 查看详情。如有待核实分组，请在飞书确认归属。' }
      let remaining = TEXT_LIMIT - show(partial).length
      for (const { id, title, stage, statusDelayed } of data.tasks) {
        const item = { id, title: title.slice(0, 240), stage, ...(statusDelayed ? { statusDelayed } : {}) }
        remaining -= show(item).length + 1
        if (remaining < 0) break
        tasks.push(item)
      }
      return show({ ...partial, omitted: data.tasks.length - tasks.length })
    },
    async read_todo(args: Args, context: Context) {
      const account = await accountFor(context)
      const { service, validate, assertCurrent } = reader(withBudget(context, 49_500), account)
      const data = await service.read(guidOf(field(args, 'task'))).finally(() => validate())
      const access = assertCurrent()
      const text = show({ ...data, writeAccess: access })
      if (text.length <= TEXT_LIMIT) return text
      const partial = { id: data.id, title: data.title.slice(0, 1000), stage: data.stage, ...(data.statusDelayed ? { statusDelayed: true } : {}), guide: data.guide.slice(0, 4000),
        description: '', note: '结果超出工具回执长度，仅显示部分详情。', next: '在飞书查看完整正文、评论和子项。', writeAccess: access }
      let low = 0, high = Math.min(data.description.length, TEXT_LIMIT)
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (show({ ...partial, description: data.description.slice(0, mid) }).length <= TEXT_LIMIT) low = mid
        else high = mid - 1
      }
      return show({ ...partial, description: data.description.slice(0, low) })
    },
    claim_todo: (args: Args, context: Context) => change(args, context, (service, id, task) => service.claim(task, id, args.confirm_field === true, args.retry_binding === true), 'append'),
    append_todos: (args: Args, context: Context) => change(args, context, (service, id, task) => service.claim(task, id, args.confirm_field === true, args.retry_binding === true), 'append'),
    async resume_todo(args: Args, original: Context) {
      const guid = guidOf(field(args, 'task'))
      const id = requiredId(original)
      const context = withBudget(original, 49_500)
      const account = await accountFor(context)
      const check = mutationGuard(context, account)
      const signature = viewScope(context, account)
      const execute = args.confirmed === true
      if (execute !== (args.token !== undefined)) throw new PluginError('请先预览续接，再经用户确认后提供 token 和 confirmed=true')
      return serial(context, scope(account.profile), () => serial(context, conversationKey(id), async () => {
        await check?.()
        const service = work(context, account, lark, transport, check)
        let transferred = false
        try {
          const result = await service.resume(guid, id, execute ? field(args, 'token') : undefined)
          if (!execute) return show(result)
          transferred = true
          const titleProblem = await service.syncTitle(id, false, 'tool')
          return show({ ...result, titleProblem: titleProblem ?? null })
        } catch (error) {
          pauseIfUnauthorized(context, account, signature, error)
          throw error
        } finally {
          if (execute) {
            invalidateViews(context, account.profile)
            await service.publishChanges([guid], !transferred)
          }
        }
      }))
    },
    async sync_todo_title(args: Args, context: Context) {
      if (args.confirmed !== true) throw new PluginError('请先取得用户对同步会话标题的授权')
      const id = requiredId(context)
      const account = await accountFor(context)
      const scoped = withBudget(context, 49_500)
      return serial(scoped, scope(account.profile), () => serial(scoped, conversationKey(id), async () => {
        const check = mutationGuard(scoped, account)
        await check?.()
        const titleProblem = await work(scoped, account, lark, transport, check).syncTitle(id, false, 'tool')
        return show({ conversation: id, titleProblem: titleProblem ?? null })
      }))
    },
    submit_todo: (args: Args, context: Context) => change(args, context, (service, id, task) =>
      service.transition(task, id, '待验收', { summary: field(args, 'summary') }), true),
    revise_todo: (args: Args, context: Context) => change(args, context, (service, id, task) => service.transition(task, id, '进行中', {}), true),
    finish_todo: (args: Args, context: Context) => change(args, context, (service, id, task) =>
      service.transition(task, id, '已完成', { confirmOpenChildren: args.confirm_open_children === true }), true),
    release_todo: (args: Args, context: Context) => change(args, context, (service, id, task) => service.transition(task, id, '已释放', {}), true),
    update_todo: (args: Args, context: Context) => change(args, context, (service, id, task) => {
      const changes = { ...(typeof args.title === 'string' ? { summary: field(args, 'title') } : {}),
        ...(typeof args.description === 'string' ? { description: args.description } : {}) }
      if (!Object.keys(changes).length) throw new PluginError('请选择要更新的标题或描述')
      return service.edit(task, id, changes)
    }, true),
    comment_todo: (args: Args, context: Context) => change(args, context, async (service, id, guid) => {
      const task = await service.get(guid)
      const held = service.owner(task)
      if (held && held !== id) throw new PluginError('已被别的会话领取')
      await service.writeComment(guid, field(args, 'text'))
      return { task: guid, comment: '已核实' }
    }),
    move_todo: (args: Args, context: Context) => change(args, context, (service, id, task) => {
      const target = membership(args.target)
      if (!target) throw new PluginError('请指定目标清单和分组 ID')
      return service.moveTool(task, id, membership(args.source), target, args.confirm_old_comment === true)
    }, true)
  }
}
