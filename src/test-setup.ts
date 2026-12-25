import { PluginHostError } from '@antumi/plugin-sdk'
import { testPlugin } from '@antumi/plugin-sdk/testing'
import manifest from '../manifest.json' with { type: 'json' }
import { schedules } from './archive.js'
import type { Config, Json, Lark } from './lark.js'
import { createPages } from './pages.js'
import { createTools } from './tools.js'

type State = 'stopped' | 'starting' | 'idle' | 'running' | 'waiting'
export const T = '11111111-2222-3333-4444-555555555555'
export const config: Config = {
  profile: 'work', session_field: 'F', lists: {
    CMDB: { guid: 'L1', folder: 'cmdb', path: '/work/cmdb', sections: { 日常运营: 'S1' } },
    其他任务: { guid: 'L2', folder: null, sections: {} }
  }
}

// A Feishu with one task in it, answering the calls the plugin makes.
export function setup({ session = '', done = false, lists = ['L1'], projects = ['/work/cmdb/SI'], refuse = false, taken = false, sends = true, title = '新会话', updatedAt = 1, archived = false, state = 'idle' as State, missing = false } = {}) {
  const task = { session, done, lists: [...lists], comments: [] as string[] }
  const calls: string[][] = []
  const names: string[] = []
  const archives: string[] = []
  const lark: Lark = async (args) => {
    calls.push(args)
    const flag = (name: string) => args[args.indexOf(name) + 1] ?? ''
    const command = args.slice(0, 3).join(' ')
    if (command === 'task tasks get') return { task: {
      summary: '整理规则', description: 'a\\nb', url: 'u', completed_at: task.done ? String(Date.now()) : '0', due: { timestamp: '1798387200000', is_all_day: true },
      tasklists: task.lists.map((guid) => ({ tasklist_guid: guid, section_guid: 'S1' })), custom_fields: [{ guid: 'F', text_value: task.session }]
    } }
    if (command === 'task tasks patch') task.session = (JSON.parse(flag('--data')) as Json).task.custom_fields[0].text_value
    else if (command === 'task tasklists tasks') {
      const params = JSON.parse(flag('--params')) as Json
      if (params.tasklist_guid === 'L1' && !params.page_token) return { items: [], has_more: true, page_token: 'next' }
      return { items: task.lists.includes(params.tasklist_guid) && params.completed === task.done ? [{ guid: T, completed_at: task.done ? String(Date.now()) : '0' }] : [], has_more: false }
    } else if (args[1] === '+complete') task.done = true
    else if (args[1] === '+comment') task.comments.push(flag('--content'))
    else if (args[1] === '+tasklist-task-add') task.lists.push(flag('--tasklist-id'))
    else if (args[2]?.endsWith('/remove_tasklist')) task.lists = task.lists.filter((guid) => guid !== (JSON.parse(flag('--data')) as Json).tasklist_guid)
    else if (args[2] === '/open-apis/task/v2/comments') return { items: task.comments.map((content) => ({ content })) }
    else throw new Error(`unexpected ${command}`)
    return {}
  }
  const conversation = (id: string) => ({
    id, title, agent: 'claude', profileName: null, projects, taskId: null, routineId: null,
    state, lastTurn: null, archived, pinned: false, source: null, createdAt: 1, updatedAt
  })
  const plugin = testPlugin({
    manifest, tools: createTools(lark, async () => config), pages: createPages(lark, async () => config), schedules,
    answers: {
      'conversations.get': ({ id }) => {
        if (missing) throw new PluginHostError('not-found', '没有这个会话')
        return { conversation: conversation(id) }
      },
      'conversations.create': ({ title: made }) => {
        // Another conversation takes the task while this one is being opened.
        if (taken) task.session = '[进行中] 整理规则｜c2'
        return { ok: true as const, conversation: { ...conversation('new'), title: made ?? '' } }
      },
      'conversations.send': () => sends ? { ok: true as const, ref: 'r' } : { ok: false as const, reason: 'busy', message: '正忙' },
      'conversations.archive': ({ id }) => {
        if (refuse) return { ok: false as const, reason: 'chat-busy', message: '会话正忙' }
        archives.push(id)
        return { ok: true as const }
      },
      'notify': () => ({ shown: 1 }),
      'conversations.rename': ({ title }) => {
        if (refuse) return { ok: false as const, reason: 'busy', message: '会话正忙' }
        names.push(title)
        return { ok: true as const }
      }
    }
  })
  const call = async (name: string, args: Record<string, string | boolean> = {}) => {
    const result: unknown = await plugin.tool(name, args, 'c1')
    return typeof result === 'string' ? result : (result as { text: string }).text
  }
  return { task, calls, names, archives, call, plugin }
}
