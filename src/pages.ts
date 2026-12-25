import { PluginError, type PluginPages, type PluginPageContext } from '@antumi/plugin-sdk'
import { readConfig, runLark, type Config, type Lark } from './lark.js'
import type { Board, Claimed, Row } from './row.js'
import { holder, todos } from './todos.js'

export const RECENT_MS = 30 * 24 * 3600_000
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

function field(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | null)?.[key]
  if (typeof value !== 'string' || !value) throw new PluginError(`缺少 ${key}`)
  return value
}

// A page cannot open a conversation itself; a click on a notification can.
const point = (host: PluginPageContext['host'], id: string, title: string) =>
  host.call('notify', { title: '点这里打开会话', body: title.slice(0, 300), open: { kind: 'conversation', id } })

export function createPages(lark: Lark = runLark, config: () => Promise<Config> = readConfig): PluginPages {
  return {
    todos: {
      async list(params, { host, signal }): Promise<Board> {
        const known = await config()
        const feishu = todos(lark, known, signal)
        const done = (params as { done?: unknown } | null)?.done === true
        const tasks = done ? await feishu.recent(Date.now() - RECENT_MS) : (await feishu.list(null)).tasks
        const rows = await Promise.all(tasks.map(async (task): Promise<Row> => {
          const id = holder(task.session)
          let conversation: Row['conversation'] = null
          if (id) {
            try {
              const found = (await host.call('conversations.get', { id })).conversation
              conversation = { id, title: found.title, waiting: found.state === 'waiting', gone: false }
            } catch { conversation = { id, title: task.session ?? id, waiting: false, gone: true } }
          }
          return {
            guid: task.guid, title: task.title, url: task.url ?? null, due: task.due, completedAt: task.completedAt,
            list: task.where[0]?.list ?? '', group: task.where[0]?.group ?? null, conversation,
            stage: task.done ? '已完成' : !id ? '待领取' : task.session?.startsWith('[待验收]') ? '待验收' : '进行中'
          }
        }))
        return { rows, lists: Object.entries(known.lists).map(([name, list]) => ({ name, groups: Object.keys(list.sections), claimable: Boolean(list.path) })) }
      },

      async claim(params, { host, signal, settings }): Promise<Claimed> {
        const known = await config()
        const feishu = todos(lark, known, signal)
        const task = await feishu.get(field(params, 'task'))
        if (task.done) throw new PluginError('这条任务已经完成')
        if (task.session) throw new PluginError(`已被别的会话领取：${task.session}`)
        const list = task.where[0]?.list
        const project = list ? known.lists[list]?.path : undefined
        if (!project) throw new PluginError(`「${list ?? '未归类'}」没有对应的项目文件夹，先把任务移到对应的清单`)
        const agent = settings.agent === 'codex' ? 'codex' : 'claude'
        const made = await host.call('conversations.create', { projects: [project], agent, title: `[进行中] ${task.title}`.slice(0, 200) })
        if (!made.ok) throw new PluginError(`没能新建会话：${made.message}`)
        const { id } = made.conversation
        let title: string
        try { title = (await feishu.stage(task.guid, id, '进行中', '')).slice(0, 200) } catch (error) {
          // Someone else took it, or Feishu failed: leave no empty conversation behind.
          await host.call('conversations.archive', { id }).catch(() => undefined)
          throw error
        }
        // Claimed from here on: what fails now is told, not undone.
        const problems: string[] = []
        const attempt = async (what: string, act: () => Promise<{ ok: boolean; message?: string }>) => {
          try { const done = await act(); if (!done.ok) problems.push(`${what}：${done.message ?? ''}`) } catch (error) { problems.push(`${what}：${message(error)}`) }
        }
        await attempt('会话没能改名', () => host.call('conversations.rename', { id, title }))
        await attempt('智能体没能开工，请到会话里说“继续这条待办”', () => host.call('conversations.send', { id, text:
          `继续这条待办：${task.url ?? task.guid}\n\n这个会话已经领取了它，不用再列出待办，也不用再领取。先读取待办、补齐背景，再和我对齐目标、交付物、验收标准和做法。` }))
        await point(host, id, title).catch(() => undefined)
        return { conversation: id, title, problem: problems.join('；') || null }
      },

      async open(params, { host }): Promise<null> {
        const id = field(params, 'conversation')
        const { conversation } = await host.call('conversations.get', { id })
        await point(host, id, conversation.title)
        return null
      }
    }
  }
}
