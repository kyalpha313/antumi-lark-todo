import { PluginError, type PluginCallFields } from '@antumi/plugin-sdk'
import { readConfig, runLark, type Config, type Lark } from './lark.js'
import { finishedKey } from './archive.js'
import { todos, type Stage } from './todos.js'

type Args = Record<string, unknown>
type Context = PluginCallFields & { conversationId?: string | undefined }

function required(args: Args, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) throw new PluginError(`缺少 ${key}`)
  return value.trim()
}
const show = (value: unknown): string => JSON.stringify(value, null, 1)

export function createTools(lark: Lark = runLark, config: () => Promise<Config> = readConfig) {
  const open = async (context: Context) => todos(lark, await config(), context.signal)

  // Feishu is written first: it decides who holds the task. A name that fails to change afterwards is
  // reported and repaired by calling the same tool again.
  const moveTo = async (context: Context, args: Args, to: Stage, text = '') => {
    const id = context.conversationId
    if (!id) throw new PluginError('只能在 Antumi 会话里使用')
    const title = (await (await open(context)).stage(required(args, 'task'), id, to, text)).slice(0, 200)
    // The schedule in archive.ts puts the conversation away a week from now.
    if (to === '已完成') await context.host.storage.set(finishedKey(id), Date.now()).catch(() => undefined)
    let failed: string | null = null
    try {
      const renamed = await context.host.call('conversations.rename', { id, title })
      if (!renamed.ok) failed = renamed.message
    } catch (error) { failed = error instanceof Error ? error.message : String(error) }
    return failed === null ? `已更新飞书，会话名改为“${title}”` : `飞书已更新，但会话改名失败：${failed}。应改为“${title}”`
  }

  return {
    async list_todos(args: Args, context: Context) {
      if (args.all === true) return show(await (await open(context)).list(null))
      if (!context.conversationId) throw new PluginError('只能在 Antumi 会话里使用')
      const { conversation } = await context.host.call('conversations.get', { id: context.conversationId })
      const project = conversation.projects[0]
      if (!project) throw new PluginError('这个会话没有选项目。请用户在对应的项目文件夹里新建会话，或用 all 列出全部待办')
      return show(await (await open(context)).list(project))
    },
    read_todo: async (args: Args, context: Context) => show(await (await open(context)).read(required(args, 'task'))),
    claim_todo: (args: Args, context: Context) => moveTo(context, args, '进行中'),
    submit_todo: async (args: Args, context: Context) => moveTo(context, args, '待验收', required(args, 'summary')),
    finish_todo: (args: Args, context: Context) => moveTo(context, args, '已完成'),
    release_todo: (args: Args, context: Context) => moveTo(context, args, '放弃'),
    async comment_todo(args: Args, context: Context) {
      await (await open(context)).comment(required(args, 'task'), required(args, 'text'))
      return '已写评论'
    },
    move_todo: async (args: Args, context: Context) => show(await (await open(context)).move(required(args, 'task'), required(args, 'list'),
      typeof args.group === 'string' && args.group ? args.group : null))
  }
}
