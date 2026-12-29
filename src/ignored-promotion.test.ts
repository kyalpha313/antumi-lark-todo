import { expect, it } from 'vitest'
import type { Board } from './row.js'
import { account, CHILD, home, makeTask, second, setup, T, THIRD } from './test-setup.js'

const active = { profile: 'fixture' }
const hiddenTitle = '合成子项，只能在允许范围显示'
// Isolate promotion reads from ignore-tree verification. This reproduces both
// a pre-upgrade parent mark and children added after a parent was ignored.
const seedIgnoredParent = (made: ReturnType<typeof setup>) => made.local.set('v4:profile:fixture:ignored', {
  [T]: { title: '合成父项', url: null, undo: 'legacy' }
})

it.each([true, false])('忽略父项后按子项自身归属过滤隐藏和项目范围（隐藏 %s）', async (hidden) => {
  const first = account()
  first.lists[1]!.hidden = hidden
  const made = setup({ first, listing: 'complete', projects: ['/work/a'] })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [second], title: hiddenTitle, session: '合成已关联｜c1' }))
  seedIgnoredParent(made)
  expect(await made.page('list', active)).toMatchObject({ rows: hidden ? [] : [{ guid: CHILD, location: second }] })
  const scoped = await made.call('list_todos')
  const all = await made.call('list_todos', { all: true })
  expect(all.tasks).toEqual(hidden ? [] : [expect.objectContaining({ id: CHILD, where: [second] })])
  expect(scoped.tasks).toEqual([])
  expect(JSON.stringify(scoped)).not.toContain(hiddenTitle)
  if (hidden) expect(await made.call('read_todo', { task: CHILD })).toMatchObject({ id: CHILD, title: hiddenTitle })
  made.chats.get('c1')!.projects = ['/work/a', '/work/b']
  expect((await made.call('list_todos')).tasks).toEqual(hidden ? [] : [expect.objectContaining({ id: CHILD })])
})

it('子项没有独立归属时继承已确认的上级归属', async () => {
  const made = setup({ listing: 'complete', projects: ['/work/a'] })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  seedIgnoredParent(made)
  const board = await made.page<Board>('list', active)
  const scoped = await made.call('list_todos')
  expect(board.rows).toMatchObject([{ guid: CHILD, where: [], location: home }])
  expect(scoped.tasks).toMatchObject([{ id: CHILD, where: [home] }])
})

it('稀疏子项摘要不能覆盖已经核实的独立清单归属与会话', async () => {
  const made = setup({ listing: 'partial', projects: ['/work/a'] })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [second], session: '合成已关联｜c1' }))
  seedIgnoredParent(made)
  const board = await made.page<Board>('list', active)
  expect(board.rows).toMatchObject([{ guid: CHILD, location: second, conversation: { id: 'c1' } }])
  expect((await made.call('list_todos')).tasks).toEqual([])
  const all = await made.call('list_todos', { all: true })
  expect(all.tasks).toMatchObject([{ id: CHILD, where: [second], session: '合成已关联｜c1' }])
})

it('子项的归属无法核实时，在两个列表中保留范围不完整状态', async () => {
  const first = account()
  first.lists[1]!.hidden = true
  const made = setup({ first, listing: 'partial', projects: ['/work/a'] })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [second], title: hiddenTitle }))
  made.inspect.detail = (row) => {
    if (row.guid === CHILD) throw new Error('HTTP 403 合成详情权限不足')
    return row
  }
  seedIgnoredParent(made)
  expect(await made.page('list', active)).toMatchObject({ partial: true, rows: [] })
  expect(await made.call('list_todos')).toMatchObject({ partial: true, tasks: [] })
})

it('同清单多组目录与跨清单多归属都有明确证据时只提升一次', async () => {
  const first = account()
  first.lists[0]!.path = null
  first.lists[0]!.groups[0]!.path = '/work/a'
  first.lists[0]!.groups.push({ id: 'group-b', name: '合成分组 B', path: '/work/b', missing: false })
  const otherGroup = { list: home.list, group: 'group-b' }
  const made = setup({ first, listing: 'complete', projects: ['/work/a'] })
  made.catalog.get('fixture')![0]!.groups.push({ guid: otherGroup.group, name: '合成分组 B' })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [otherGroup, second] }))
  made.fixture().set(THIRD, makeTask({ parent: T, where: [home, second] }))
  seedIgnoredParent(made)
  const all = await made.call('list_todos', { all: true })
  expect(all.tasks).toMatchObject([{ id: CHILD, where: [otherGroup, second] }, { id: THIRD, where: [home, second] }])
  expect((await made.call('list_todos')).tasks).toMatchObject([{ id: THIRD, where: [home, second] }])
  expect(made.calls.filter(({ cmd, params }) => cmd === 'task tasks get' && params.task_guid !== T)).toHaveLength(0)
})

it('清单的完整子项遇到稀疏的子项页时，保留已有证据且无需再查详情', async () => {
  const made = setup({ listing: 'complete' })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [home], session: '清单已核实｜c1', title: hiddenTitle }))
  made.inspect.childSummary = (row) => ({ guid: row.guid, completed_at: row.completed_at })
  seedIgnoredParent(made)
  expect(await made.page('list', active)).toMatchObject({
    rows: [{ guid: CHILD, location: home, title: hiddenTitle, conversation: { id: 'c1' } }]
  })
  expect(await made.call('list_todos')).toMatchObject({ tasks: [{ id: CHILD, where: [home], title: hiddenTitle, session: '清单已核实｜c1' }] })
  expect(made.calls.filter(({ cmd, params }) => cmd === 'task tasks get' && params.task_guid === CHILD)).toHaveLength(0)
})

it('仍被忽略的隐藏子项会阻断无独立归属的孙项继承', async () => {
  const first = account()
  first.lists[1]!.hidden = true
  const made = setup({ first, listing: 'complete' })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [second] }))
  made.fixture().set(THIRD, makeTask({ parent: CHILD, where: [] }))
  await made.page('ignore', { ...active, task: T, children: [CHILD] })
  expect(await made.page('list', active)).toMatchObject({ rows: [] })
  expect(await made.call('list_todos', { all: true })).toMatchObject({ tasks: [] })
  expect(made.calls.some(({ cmd, params }) => cmd === 'task subtasks list' && params.task_guid === CHILD)).toBe(false)
})

it('明确无独立归属但进度字段缺失时，不把子项算进确定的未完成范围', async () => {
  const made = setup({ listing: 'complete' })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  made.inspect.childSummary = ({ completed_at: _, ...row }) => row
  seedIgnoredParent(made)
  expect(await made.page('list', active)).toMatchObject({ rows: [], partial: true })
  expect(await made.call('list_todos')).toMatchObject({ tasks: [], partial: true })
  expect(made.calls.filter(({ cmd, params }) => cmd === 'task tasks get' && params.task_guid === CHILD)).toHaveLength(0)
})

it('大列表裁剪后仍保留未能查全子项的标记和限流时间', async () => {
  const made = setup({ listing: 'complete', pageSize: 50 })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  seedIgnoredParent(made)
  for (let i = 0; i < 180; i++) {
    const guid = '77777777-2222-4333-8444-' + String(i).padStart(12, '0')
    made.fixture().set(guid, makeTask({ title: '合成'.repeat(200) }))
  }
  made.limits.push({ cmd: 'task subtasks list', remaining: 1, error: new Error('HTTP 429 Too Many Requests\nRetry-After: 120') })
  const data = await made.call('list_todos', { all: true })
  expect(data.omitted).toBeGreaterThan(0)
  expect(JSON.stringify(data).length).toBeLessThanOrEqual(50_000)
  expect(data.partial).toBe(true)
  expect(data.warning?.retryAt).toEqual(expect.any(Number))
})
