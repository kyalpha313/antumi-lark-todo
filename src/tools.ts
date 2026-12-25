import { PluginError, type PluginCallFields } from '@antumi/plugin-sdk'
import { overSsh, type Remote } from './remote.js'

type Args = Record<string, unknown>
type Context = PluginCallFields & { conversationId?: string | undefined }
type Stage = '进行中' | '待验收' | '已完成' | '放弃'

const PAGE = 40_000

function required(args: Args, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) throw new PluginError(`缺少 ${key}`)
  return value.trim()
}

export function createTools(remote: Remote = overSsh) {
  const run = (context: Context, args: string[], input = ''): Promise<string> =>
    remote(String(context.settings.sshTarget ?? ''), args, input, context.signal)

  // Feishu is written first: it decides who holds the task. A name that fails to change afterwards is
  // reported and repaired by calling the same tool again.
  const moveTo = async (context: Context, args: Args, to: Stage, text = '') => {
    const id = context.conversationId
    if (!id) throw new PluginError('只能在 Antumi 会话里使用')
    const result = await run(context, ['stage', '--task', required(args, 'task'), '--session', id, '--to', to], text)
    const title = String((JSON.parse(result) as { conversation_title: unknown }).conversation_title).slice(0, 200)
    try {
      const renamed = await context.host.call('conversations.rename', { id, title })
      if (!renamed.ok) return `飞书已更新，但会话改名失败：${renamed.message}\n\n${result}`
    } catch (error) {
      return `飞书已更新，但会话改名失败：${error instanceof Error ? error.message : String(error)}\n\n${result}`
    }
    return `已更新飞书，会话名改为“${title}”。\n\n${result}`
  }

  return {
    async list_todos(args: Args, context: Context) {
      if (args.all === true) return run(context, ['list'])
      if (!context.conversationId) throw new PluginError('只能在 Antumi 会话里使用')
      const { conversation } = await context.host.call('conversations.get', { id: context.conversationId })
      const project = conversation.projects[0]
      if (!project) throw new PluginError('这个会话没有选项目。请用户在对应的项目文件夹里新建会话，或用 all 列出全部待办')
      return run(context, ['list', '--path', project])
    },
    read_todo: (args: Args, context: Context) => run(context, ['show', '--task', required(args, 'task')]),
    async read_minutes(args: Args, context: Context) {
      const text = await run(context, ['minutes', '--url', required(args, 'url')])
      const pages = Math.max(1, Math.ceil(text.length / PAGE))
      const page = args.page === undefined ? 1 : Number(args.page)
      if (!Number.isInteger(page) || page < 1 || page > pages) throw new PluginError(`page 应在 1 到 ${pages} 之间`)
      return `第 ${page} 页，共 ${pages} 页\n\n${text.slice((page - 1) * PAGE, page * PAGE)}`
    },
    claim_todo: (args: Args, context: Context) => moveTo(context, args, '进行中'),
    submit_todo: (args: Args, context: Context) => moveTo(context, args, '待验收', required(args, 'summary')),
    finish_todo: (args: Args, context: Context) => moveTo(context, args, '已完成'),
    release_todo: (args: Args, context: Context) => moveTo(context, args, '放弃'),
    comment_todo: (args: Args, context: Context) => run(context, ['comment', '--task', required(args, 'task')], required(args, 'text')),
    move_todo: (args: Args, context: Context) => run(context, ['move', '--task', required(args, 'task'), '--list', required(args, 'list'),
      ...(typeof args.group === 'string' && args.group ? ['--group', args.group] : [])])
  }
}
