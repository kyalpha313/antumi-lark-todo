import { PluginError, type PluginCallFields } from '@antumi/plugin-sdk'
import { BudgetError, requireTime, withBudget } from './budget.js'
import { isLimit } from './rate.js'
import { invalidateViews } from './reads.js'
import { regulatedLark, type Transport } from './rate.js'
import { serial, storage } from './storage.js'
import { activeAccount, savedAccount, scope, type LegacyReader } from './config.js'
import { readLegacy, runLark, type Lark } from './lark.js'
import { field, membership } from './pages.js'
import { guidOf } from './todos.js'
import { checkSaved, conversationKey, problem, taskIds, work } from './work.js'

type Args = Record<string, unknown>
type Context = PluginCallFields & { conversationId?: string | undefined }
const show = (value: unknown) => JSON.stringify(value)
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

export function createTools(lark: Lark = runLark, legacy: LegacyReader = readLegacy, transport: Transport = regulatedLark) {
  const accountFor = async (context: Context) => {
    if (context.conversationId) {
      const linked = storage(context).get(conversationKey(context.conversationId)) as { profile?: string } | undefined
      if (linked?.profile) {
        const account = await savedAccount(context, linked.profile)
        if (!account) throw new PluginError('找不到此会话关联的飞书账号设置')
        return account
      }
    }
    return activeAccount(context, legacy)
  }
  const change = async <T>(args: Args, original: Context, action: (service: ReturnType<typeof work>, id: string, guid: string) => Promise<T>, updateTitle: boolean | 'append' = false) => {
    const context = withBudget(original, 49_500)
    if (args.confirmed !== true) throw new PluginError('请先取得用户对所选任务及此项操作的明确授权，再传入 confirmed=true')
    const id = requiredId(context)
    const profile = (await accountFor(context)).profile
    return serial(context, scope(profile), () => serial(context, conversationKey(id), async () => {
      const account = await accountFor(context)
      if (profile !== account.profile) throw new PluginError('会话账号已变化，请重新读取任务')
      await checkSaved(context, account)
      const service = work(context, account, lark, transport)
      const tasks = taskIds(args.tasks)
      if (args.task !== undefined) tasks.unshift(guidOf(field(args, 'task')))
      if (!tasks.length) throw new PluginError('请明确指定 task 或 tasks')
      if (tasks.length > 50) throw new PluginError('一次最多操作 50 条已确认的任务')
      const resultFor = async (guid: string) => {
        let result
        try { result = await action(service, id, guid) } finally { invalidateViews(context, profile) }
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
          if (error instanceof BudgetError || isLimit(error) || context.signal.aborted) {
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
    }))
  }
  return {
    async list_todos(args: Args, context: Context) {
      const service = work(context, await accountFor(context), lark, transport)
      if (args.all === true) return show(await service.candidates(null))
      const { conversation } = await context.host.call('conversations.get', { id: requiredId(context) })
      if (!conversation.projects.length) throw new PluginError('这个会话没有选项目，可用 all 列出全部待办')
      return show(await service.candidates(conversation.projects))
    },
    async read_todo(args: Args, context: Context) {
      const data = await work(context, await accountFor(context), lark, transport).read(guidOf(field(args, 'task')))
      const text = show(data)
      if (text.length <= 50_000) return text
      return show({ id: data.id, title: data.title.slice(0, 1000), stage: data.stage, guide: data.guide,
        description: data.description.slice(0, 20_000), note: '正文、评论及子项超出工具回执长度，可在飞书查看' })
    },
    claim_todo: (args: Args, context: Context) => change(args, context, (service, id, task) => service.claim(task, id, args.confirm_field === true), 'append'),
    append_todos: (args: Args, context: Context) => change(args, context, (service, id, task) => service.claim(task, id, args.confirm_field === true), 'append'),
    async sync_todo_title(args: Args, context: Context) {
      if (args.confirmed !== true) throw new PluginError('请先取得用户对同步会话标题的授权')
      const id = requiredId(context)
      const account = await accountFor(context)
      const scoped = withBudget(context, 49_500)
      return serial(scoped, scope(account.profile), () => serial(scoped, conversationKey(id), async () => {
        const current = await accountFor(scoped)
        if (current.profile !== account.profile) throw new PluginError('会话账号已变化，请重新读取')
        await checkSaved(scoped, current)
        const titleProblem = await work(scoped, current, lark, transport).syncTitle(id, false, 'tool')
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
