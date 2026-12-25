import { describe, expect, it } from 'vitest'
import { finishedKey, KEEP_MS } from './archive.js'
import { sections, when } from './page/board.js'
import type { Board, Claimed, Row } from './row.js'
import { setup, T } from './test-setup.js'

const list = async (options: Parameters<typeof setup>[0], done = false) => await setup(options).plugin.page('todos', 'list', { done }) as Board
const claim = async (made: ReturnType<typeof setup>) => await made.plugin.page('todos', 'claim', { task: T }) as Claimed

describe('list', () => {
  it('says where each to-do stands', async () => {
    expect((await list({})).rows).toMatchObject([{ guid: T, stage: '待领取', list: 'CMDB', group: '日常运营', conversation: null }])
    expect((await list({ session: '[进行中] 整理规则｜c1', state: 'waiting' })).rows).toMatchObject([{ stage: '进行中', conversation: { id: 'c1', waiting: true, gone: false } }])
    expect((await list({ session: '[待验收] 整理规则｜c1' })).rows).toMatchObject([{ stage: '待验收' }])
    expect((await list({ session: '[进行中] 整理规则｜c1', missing: true })).rows).toMatchObject([{ conversation: { gone: true } }])
  })
  it('keeps finished ones apart', async () => {
    expect((await list({ done: true })).rows).toEqual([])
    expect((await list({ done: true }, true)).rows).toMatchObject([{ stage: '已完成' }])
  })
  it('offers claiming only where the list has a project', async () => {
    expect((await list({})).lists.map((each) => [each.name, each.claimable])).toEqual([['CMDB', true], ['其他任务', false]])
  })
})

describe('claim', () => {
  it('opens a conversation in the project, claims, starts the agent and points there', async () => {
    const made = setup()
    expect(await claim(made)).toEqual({ conversation: 'new', title: '[进行中] 整理规则', problem: null })
    expect(made.task.session).toBe('[进行中] 整理规则｜new')
    expect(made.plugin.calls.map((call) => call.method)).toEqual(['conversations.create', 'conversations.rename', 'conversations.send', 'notify'])
    expect(made.plugin.calls[0]?.params).toMatchObject({ projects: ['/work/cmdb'], agent: 'claude' })
  })
  it.each([[{ session: '[进行中] 整理规则｜c2' }, '已被别的会话领取'], [{ done: true }, '已经完成'], [{ lists: ['L2'] }, '没有对应的项目文件夹']])('opens nothing for %o', async (options, why) => {
    const made = setup(options)
    await expect(claim(made)).rejects.toThrow(why)
    expect(made.plugin.calls).toEqual([])
  })
  it('puts its conversation away when another one was faster', async () => {
    const made = setup({ taken: true })
    await expect(claim(made)).rejects.toThrow('已被别的会话领取')
    expect([made.archives, made.task.session]).toEqual([['new'], '[进行中] 整理规则｜c2'])
  })
  it('stays claimed when the agent did not start, and says so', async () => {
    const made = setup({ sends: false })
    expect((await claim(made)).problem).toContain('没能开工')
    expect([made.archives, made.task.session]).toEqual([[], '[进行中] 整理规则｜new'])
  })
})

describe('archive', () => {
  const run = async (options: Parameters<typeof setup>[0], age: number) => {
    const made = setup({ title: '[已完成] 整理规则', ...options })
    made.plugin.storage.set(finishedKey('c1'), Date.now() - age)
    await made.plugin.schedule('archive')
    return [made.archives, made.plugin.storage.size]
  }
  const old = KEEP_MS + 1000
  it('waits a week from finishing, or from the last use after it', async () => {
    expect(await run({}, old)).toEqual([['c1'], 0])
    expect(await run({}, KEEP_MS - 60_000)).toEqual([[], 1])
    expect(await run({ updatedAt: Date.now() - 1000 }, old)).toEqual([[], 1])
  })
  it('leaves alone what was taken up again, archived or deleted', async () => {
    expect(await run({ title: '[进行中] 整理规则' }, old)).toEqual([[], 0])
    expect(await run({ archived: true }, old)).toEqual([[], 0])
    expect(await run({ missing: true }, old)).toEqual([[], 0])
  })
  it('asks again later when refused', async () => {
    expect(await run({ refuse: true }, old)).toEqual([[], 1])
  })
  it('is set going by finish_todo alone', async () => {
    const made = setup({ session: '[待验收] 整理规则｜c1' })
    await made.call('claim_todo', { task: T })
    expect(made.plugin.storage.size).toBe(0)
    await made.call('finish_todo', { task: T })
    expect([...made.plugin.storage.keys()]).toEqual([finishedKey('c1')])
  })
})

describe('board', () => {
  const row = (fields: Partial<Row>): Row => ({ guid: 'g', title: 't', url: null, due: null, completedAt: null, list: 'A', group: null, stage: '待领取', conversation: null, ...fields })
  it('follows the configured order and leaves out what is empty', () => {
    const lists = [{ name: 'B', groups: [], claimable: false }, { name: 'A', groups: ['x', 'y'], claimable: true }, { name: 'C', groups: [], claimable: true }]
    const rows = [row({ group: 'y' }), row({}), row({ list: 'B' })]
    expect(sections({ lists, rows }).map((each) => [each.list, each.groups.map((group) => group.name)])).toEqual([['B', [null]], ['A', [null, 'y']]])
  })
  it('counts days in Beijing time', () => {
    const now = Date.parse('2026-12-25T17:00:00Z')
    expect(when(row({ due: '2026-12-25' }), now)).toEqual({ text: '2026-12-25 截止，已过期', late: true })
    expect(when(row({ due: '2026-12-26' }), now)).toEqual({ text: '2026-12-26 截止，今天', late: false })
  })
})
