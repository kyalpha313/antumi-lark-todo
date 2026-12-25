import { PluginError } from '@antumi/plugin-sdk'
import type { Config, Json, Lark } from './lark.js'

export type Stage = '进行中' | '待验收' | '已完成' | '放弃'
export const INBOX = '其他任务'

const GUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/

function guidOf(task: string): string {
  const match = GUID.exec(task)
  if (!match) throw new PluginError('task 要写任务链接或 GUID')
  return match[0]
}

// The field holds "conversation title｜conversation id".
export const holder = (session: string | null): string | null => session ? session.slice(session.lastIndexOf('｜') + 1).trim() : null

// The innermost folder of a project's path that has a list: a conversation opened in a subfolder still finds it.
export function folderOf(project: string, config: Config): string | null {
  const known = new Set(Object.values(config.lists).map((list) => list.folder))
  return project.split('/').filter(Boolean).reverse().find((part) => known.has(part)) ?? null
}

function dueText(due: Json | undefined): string | null {
  const at = Number(due?.timestamp ?? 0)
  if (!at) return null
  const text = new Date(at + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')
  return due?.is_all_day ? text.slice(0, 10) : text
}

// When a task was completed, 0 while it is open.
const finished = (task: Json): number => Number(task.completed_at ?? 0) || 0

// Every call is a lark-cli process: a few at a time.
async function each<T>(items: readonly T[], act: (item: T) => Promise<void>): Promise<void> {
  const waiting = [...items]
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let item = waiting.shift(); item !== undefined; item = waiting.shift()) await act(item)
  }))
}

export function todos(run: Lark, config: Config, signal: AbortSignal) {
  const lark = (...args: string[]) => run([...args, '--profile', config.profile, '--as', 'user'], signal)
  const setSession = (guid: string, text: string) => lark('task', 'tasks', 'patch', '--params', JSON.stringify({ task_guid: guid }), '--data',
    JSON.stringify({ task: { custom_fields: [{ guid: config.session_field, text_value: text }] }, update_fields: ['custom_fields'] }))

  const view = async (guid: string) => {
    const { task } = await lark('task', 'tasks', 'get', '--params', JSON.stringify({ task_guid: guid }))
    const where = ((task.tasklists ?? []) as Json[]).flatMap((at) => Object.entries(config.lists)
      .filter(([, list]) => list.guid === at.tasklist_guid)
      .map(([name, list]) => ({ list: name, group: Object.entries(list.sections).find(([, id]) => id === at.section_guid)?.[0] ?? null, folder: list.folder })))
    const session = ((task.custom_fields ?? []) as Json[]).find((field) => field.guid === config.session_field)?.text_value
    return {
      guid, title: String(task.summary ?? ''), where, session: session ? String(session) : null, due: dueText(task.due),
      done: finished(task) > 0, completedAt: finished(task) || null, url: task.url as string | undefined,
      description: String(task.description ?? '').replaceAll('\\n', '\n')
    }
  }
  const brief = async (guid: string) => { const { description: _, ...rest } = await view(guid); return rest }

  const collect = async (lists: Config['lists'][string][], completed: boolean, since = 0) => {
    const found = new Set<string>()
    await each(lists, async (list) => {
      let token: string | undefined
      do {
        const page = await lark('task', 'tasklists', 'tasks', '--params', JSON.stringify({ tasklist_guid: list.guid, completed, page_size: 100, ...(token ? { page_token: token } : {}) }))
        for (const item of (page.items ?? []) as Json[]) if (!completed || finished(item) >= since) found.add(String(item.guid))
        token = page.has_more && page.page_token !== token ? String(page.page_token) : undefined
      } while (token)
    })
    const tasks: Awaited<ReturnType<typeof brief>>[] = []
    await each([...found], async (guid) => { tasks.push(await brief(guid)) })
    return tasks
  }

  return {
    get: (task: string) => brief(guidOf(task)),
    async recent(since: number) {
      return (await collect(Object.values(config.lists), true, since)).sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))
    },
    async list(project: string | null) {
      const folder = project === null ? null : folderOf(project, config)
      const lists = Object.entries(config.lists).filter(([name, list]) => project === null || name === INBOX || (folder !== null && list.folder === folder))
      const tasks = await collect(lists.map(([, list]) => list), false)
      tasks.sort((a, b) => (a.due ?? '9').localeCompare(b.due ?? '9') || a.title.localeCompare(b.title))
      return { ...(project !== null && folder === null ? { note: `这个项目没有对应的清单，只列「${INBOX}」` } : {}), tasks }
    },
    async read(task: string) {
      const guid = guidOf(task)
      const [found, comments] = await Promise.all([view(guid),
        lark('api', 'GET', '/open-apis/task/v2/comments', '--params', JSON.stringify({ resource_type: 'task', resource_id: guid, page_size: 100 }))])
      return { ...found, comments: ((comments.items ?? []) as Json[]).map((each) => each.content) }
    },
    // What can be repeated is written first and the comment last. Returns the name the conversation should have.
    async stage(task: string, conversation: string, to: Stage, text: string) {
      const guid = guidOf(task)
      const now = await view(guid)
      const held = holder(now.session)
      if (held && held !== conversation) throw new PluginError(`已被别的会话领取：${now.session}`)
      if (!held && to !== '进行中') throw new PluginError('这个会话还没有领取这条任务，先领取')
      const name = to === '放弃' ? now.title : `[${to}] ${now.title}`
      if (now.done) {
        if (to === '已完成') return name // Asked again because the conversation could not be renamed.
        throw new PluginError('这条任务已经完成')
      }
      if (!now.where.length) throw new PluginError('这条任务不在配置的清单里，先移到对应的清单')
      await setSession(guid, to === '放弃' ? '' : `${name}｜${conversation}`)
      if (to === '已完成') await lark('task', '+complete', '--task-id', guid)
      if (text) await lark('task', '+comment', '--task-id', guid, '--content', text)
      return name
    },
    async comment(task: string, text: string) {
      await lark('task', '+comment', '--task-id', guidOf(task), '--content', text)
    },
    async move(task: string, to: string, group: string | null) {
      const guid = guidOf(task)
      const list = Object.hasOwn(config.lists, to) ? config.lists[to] : undefined
      if (!list) throw new PluginError(`清单可选：${Object.keys(config.lists).join('、')}`)
      const section = group === null ? null : Object.hasOwn(list.sections, group) ? list.sections[group] : undefined
      if (section === undefined) throw new PluginError(`「${to}」的分组可选：${Object.keys(list.sections).join('、') || '无'}`)
      await lark('task', '+tasklist-task-add', '--tasklist-id', list.guid, '--task-id', guid, ...(section ? ['--section-guid', section] : []))
      for (const at of (await view(guid)).where) {
        const old = config.lists[at.list]
        if (old && at.list !== to) await lark('api', 'POST', `/open-apis/task/v2/tasks/${guid}/remove_tasklist`, '--data', JSON.stringify({ tasklist_guid: old.guid }))
      }
      return brief(guid)
    }
  }
}
