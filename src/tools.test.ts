import { testPlugin } from '@antumi/plugin-sdk/testing'
import { describe, expect, it } from 'vitest'
import manifest from '../manifest.json' with { type: 'json' }
import { sshArgs, type Remote } from './remote.js'
import { createTools } from './tools.js'

const TASK = '11111111-2222-3333-4444-555555555555'
const conversation = (projects: string[]) => ({
  id: 'c1', title: '新会话', agent: 'claude' as const, profileName: null, projects, taskId: null, routineId: null,
  state: 'running' as const, lastTurn: null, archived: false, pinned: false, source: null, createdAt: 1, updatedAt: 1
})

function setup({ reply = '{}', projects = ['/work/cmdb/SI'], rename = 'ok' }: { reply?: string; projects?: string[]; rename?: 'ok' | 'refused' } = {}) {
  const ran: { args: string[]; input: string }[] = []
  const names: string[] = []
  const remote: Remote = async (_target, args, input) => { ran.push({ args, input }); return reply }
  const plugin = testPlugin({
    manifest, tools: createTools(remote), settings: { sshTarget: 'me@host.test:2222' },
    answers: {
      'conversations.get': () => ({ conversation: conversation(projects) }),
      'conversations.rename': ({ title }) => {
        if (rename === 'refused') return { ok: false as const, reason: 'busy', message: '会话正忙' }
        names.push(title)
        return { ok: true as const }
      }
    }
  })
  const call = (name: string, args: Record<string, string | number | boolean> = {}) => plugin.tool(name, args, 'c1')
  return { ran, names, call }
}
const text = (result: unknown): string => typeof result === 'string' ? result : (result as { text: string }).text

describe('stages', () => {
  it.each([
    ['claim_todo', '进行中', {}, ''],
    ['submit_todo', '待验收', { summary: '成果在 a.md' }, '成果在 a.md'],
    ['finish_todo', '已完成', {}, ''],
    ['release_todo', '放弃', {}, '']
  ])('%s writes Feishu, then renames the conversation', async (tool, stage, extra, input) => {
    const { ran, names, call } = setup({ reply: JSON.stringify({ conversation_title: '名字' }) })
    await call(tool, { task: TASK, ...extra })
    expect(ran).toEqual([{ args: ['stage', '--task', TASK, '--session', 'c1', '--to', stage], input }])
    expect(names).toEqual(['名字'])
  })
  it('says so when Feishu changed but the name did not', async () => {
    const { call } = setup({ reply: JSON.stringify({ conversation_title: '名字' }), rename: 'refused' })
    expect(text(await call('claim_todo', { task: TASK }))).toContain('飞书已更新，但会话改名失败：会话正忙')
  })
  it('does nothing without a summary', async () => {
    const { ran, names, call } = setup()
    await expect(call('submit_todo', { task: TASK })).rejects.toThrow('缺少 summary')
    expect([ran, names]).toEqual([[], []])
  })
})

describe('reading', () => {
  it('lists by the project of the conversation, or everything', async () => {
    const { ran, call } = setup()
    await call('list_todos')
    await call('list_todos', { all: true })
    expect(ran.map((each) => each.args)).toEqual([['list', '--path', '/work/cmdb/SI'], ['list']])
  })
  it('explains a conversation without a project', async () => {
    await expect(setup({ projects: [] }).call('list_todos')).rejects.toThrow('没有选项目')
  })
  it('pages long minutes', async () => {
    const { call } = setup({ reply: 'a'.repeat(40_000) + 'end' })
    expect(text(await call('read_minutes', { url: 'https://x.test/minutes/abc', page: 2 }))).toBe('第 2 页，共 2 页\n\nend')
    await expect(call('read_minutes', { url: 'https://x.test/minutes/abc', page: 3 })).rejects.toThrow('1 到 2')
  })
})

describe('ssh', () => {
  it('quotes every argument for the remote shell', () => {
    const args = sshArgs('me@host.test:2222', ['show', '--task', `x'; rm -rf ~ #`])
    expect(args.slice(-4, -1)).toEqual(['-p', '2222', 'me@host.test'])
    expect(args.at(-1)).toBe(`python3 "$HOME"/todo-flow/tasks.py 'show' '--task' 'x'\\''; rm -rf ~ #'`)
  })
  it.each(['', 'host', '-oProxyCommand=x@h', 'me@host -v'])('refuses the target %j', (target) => {
    expect(() => sshArgs(target, [])).toThrow('SSH 主机')
  })
})
