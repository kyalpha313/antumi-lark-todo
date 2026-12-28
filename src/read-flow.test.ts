import { expect, it } from 'vitest'
import { sections } from './page/board.js'
import { visibleRows } from './page/read-view.js'
import type { Board, Family, Row } from './row.js'
import { account, CHILD, FIELD, makeTask, setup, T, THIRD } from './test-setup.js'

const open = { profile: 'fixture' }
const guid = (index: number) => '77777777-2222-4333-8444-' + String(index).padStart(12, '0')
const command = (args: string[]) => args.slice(0, 3).join(' ')
const gate = () => {
  let unlock!: () => void
  return { wait: new Promise<void>((resolve) => { unlock = resolve }), open: () => unlock() }
}
const summaries = (made: ReturnType<typeof setup>) => made.calls.filter(({ cmd }) => cmd === 'task tasklists tasks')
const details = (made: ReturnType<typeof setup>) => made.calls.filter(({ cmd }) => cmd === 'task tasks get')

it('分页未完成时先发布首批，旧快照无传输调用，完整摘要不回查', async () => {
  const made = setup({ listing: 'complete', pageSize: 1 })
  made.fixture().set(CHILD, makeTask())
  made.fixture().set(THIRD, makeTask({ where: [{ list: 'L2', group: 'G2' }] }))
  const slow = gate()
  const reached = gate()
  made.reply.after = async (args) => {
    if (command(args) === 'task tasklists tasks' && args.some((part) => part.includes('"page_token":"1"'))) {
      reached.open()
      await slow.wait
    }
  }
  expect(await made.page('list', { ...open, snapshot: true })).toBeNull()
  const syncing = made.page<Board>('list', open)
  await reached.wait
  const batch = await made.page<Board>('list', { ...open, snapshot: true })
  expect(batch).toMatchObject({ partial: true, rows: [{ guid: T }] })
  expect(batch.syncedAt).toBeUndefined()
  slow.open()
  const synced = await syncing
  expect(synced.rows).toHaveLength(3)
  expect(synced).toHaveProperty('syncedAt', expect.any(Number))
  expect(synced.partial).toBeUndefined()
  const count = made.calls.length
  expect(await made.page<Board>('list', { ...open, snapshot: true })).toEqual(synced)
  expect(made.calls).toHaveLength(count)
  expect(summaries(made)).toHaveLength(4)
  expect(details(made)).toHaveLength(0)
})

it('账号切换后慢请求无法交付旧任务，同一 GUID 的详情和快照不串档', async () => {
  const made = setup({ listing: 'complete' })
  const reached = gate()
  const slow = gate()
  made.reply.after = async (args) => {
    if (command(args) === 'task tasklists tasks' && args.at(-3) === 'fixture') {
      reached.open()
      await slow.wait
    }
  }
  const old = made.page('list', open)
  const outcome = expect(old).rejects.toThrow('账号已切换')
  await reached.wait
  made.local.set('v4:account:other', account('other'))
  made.local.set('v4:active', 'other')
  made.fixture('other').get(T)!.title = '另一账号的合成任务'
  expect(await made.page('list', { profile: 'other', snapshot: true })).toBeNull()
  expect(await made.page('list', { profile: 'other' })).toMatchObject({ rows: [{ title: '另一账号的合成任务' }] })
  slow.open()
  await outcome
})

it('保存隐藏范围期间读回的旧响应被作废，旧缓存也不会出现隐藏任务', async () => {
  const made = setup({ listing: 'complete' })
  await made.page('list', open)
  const slow = gate()
  const reached = gate()
  made.reply.after = async (args) => {
    if (command(args) === 'task tasklists tasks') { reached.open(); await slow.wait }
  }
  const old = made.page('list', { ...open, refresh: true })
  const outcome = expect(old).rejects.toThrow('待办范围已变化')
  await reached.wait
  const { account: draft } = await made.page<{ account: ReturnType<typeof account> }>('settings', open)
  draft.lists[0]!.hidden = true
  await made.page('save_settings', { draft })
  expect(await made.page('list', { ...open, snapshot: true })).toBeNull()
  slow.open()
  await outcome
  expect(await made.page('list', open)).toMatchObject({ rows: [] })
})

it('超过六条缺字段仍能逐批核实，单条拒绝保留未知，列表和详情的会话与链接一致', async () => {
  const made = setup({ listing: 'complete', pageSize: 4 })
  for (let index = 0; index < 11; index++) {
    made.fixture().set(guid(index), makeTask({ session: index === 0 ? '' : '已关联｜c1' }))
  }
  made.inspect.summary = (row) => row.guid === T || row.guid === guid(0) ? row : {
    ...row, tasklists: [], custom_fields: row.guid === guid(1) ? [] : undefined, url: undefined
  }
  made.inspect.detail = (row) => {
    if (row.guid === guid(5)) throw new Error('403 合成详情不可读')
    return row
  }
  const board = await made.page<Board>('list', open)
  expect(board.rows).toHaveLength(12)
  expect(details(made)).toHaveLength(10)
  expect(board.rows.find((row) => row.guid === guid(5))).toMatchObject({
    stage: '待核实', groupKnown: false, verified: false, conversation: null, url: null
  })
  expect(board.rows.find((row) => row.guid === guid(0))).toMatchObject({ stage: '待领取', claimOwner: null })
  const selected = guid(10)
  const list = await made.call('list_todos', { all: true })
  const detail = await made.call('read_todo', { task: selected })
  const item = list.tasks.find(({ id }: { id: string }) => id === selected)
  expect(item).toMatchObject({ stage: '进行中', session: '已关联｜c1', url: detail.url, where: detail.where })
  expect(board.rows.find(({ guid }) => guid === selected)).toMatchObject({
    stage: detail.stage, conversation: { id: 'c1' }, url: detail.url, location: { list: 'L1', group: 'G1' }
  })
  expect(list.tasks.find(({ id }: { id: string }) => id === guid(5))).toMatchObject({ stage: '待核实', session: null })
})

it('按清单身份解析分组，默认和省略不同，改名和移动保留目录映射及设置版本', async () => {
  const first = account()
  first.lists[0]!.groups = [
    { id: 'default-a', name: '默认分组', default: true, missing: false, path: '/work/default' },
    { id: 'G1', name: '同名', missing: false, path: '/work/group' },
    { id: 'move-a', name: '准备中', missing: false }
  ]
  first.lists[1]!.groups[0]!.name = '同名'
  const made = setup({ first, listing: 'complete' })
  made.catalog.get('fixture')![0]!.groups = first.lists[0]!.groups.map(({ id, name, default: initial }) => ({
    guid: id, name, is_default: initial
  }))
  made.catalog.get('fixture')![1]!.groups[0]!.name = '同名'
  made.fixture().set(CHILD, makeTask({ where: [{ list: 'L1', group: 'default-a' }] }))
  made.fixture().set(THIRD, makeTask({ where: [{ list: 'L2', group: 'G2' }] }))
  made.fixture().set(guid(11), makeTask({ where: [{ list: 'L1', group: null }, { list: 'L2', group: 'G2' }] }))
  made.fixture().set(guid(12), makeTask())
  made.inspect.summary = (row, list) => {
    if (row.guid === guid(12)) return { ...row, tasklists: [{ tasklist_guid: list }] }
    if (row.guid === guid(11)) return { ...row, tasklists: undefined, section_guid: list === 'L1' ? null : 'G2' }
    return row
  }
  made.inspect.detail = (row) => row.guid === guid(12) ? { ...row, tasklists: [{ tasklist_guid: 'L1' }] } : row
  const initial = await made.page<Board>('list', open)
  expect(initial.rows.find(({ guid }) => guid === CHILD)).toMatchObject({ location: { list: 'L1', group: null }, groupKnown: true })
  expect(initial.rows.find((row) => row.guid === guid(11))?.where).toEqual([{ list: 'L1', group: null }, { list: 'L2', group: 'G2' }])
  expect(sections(initial).find(({ id }) => id === 'L1')?.groups).toContainEqual(expect.objectContaining({
    name: '分组待核实', rows: [expect.objectContaining({ guid: guid(12) })]
  }))
  expect(sections(initial).filter(({ groups }) => groups.some(({ name }) => name === '同名'))).toHaveLength(2)
  expect(await made.preview()).toMatchObject({ path: '/work/group' })
  expect(await made.preview({ task: CHILD })).toMatchObject({ path: '/work/default' })
  await expect(made.preview({ task: guid(12) })).rejects.toThrow('分组待核实')
  made.fixture().get(T)!.where = [{ list: 'L1', group: 'move-a' }]
  made.catalog.get('fixture')![0]!.groups.find(({ guid }) => guid === 'move-a')!.name = '改名后的分组'
  const refreshed = await made.page<Board>('list', { ...open, refresh: true })
  expect(sections(refreshed).find(({ id }) => id === 'L1')?.groups).toContainEqual(expect.objectContaining({
    name: '改名后的分组', rows: [expect.objectContaining({ guid: T })]
  }))
  const { account: saved } = await made.page<{ account: typeof first }>('settings', open)
  expect(saved).toEqual(first)
  expect(await made.preview()).toMatchObject({ path: '/work/a' })
  made.catalog.get('fixture')![0]!.groups.push({ guid: 'added-a', name: '新建分组' })
  made.fixture().get(T)!.where = [{ list: 'L1', group: 'added-a' }]
  const preview = await made.preview()
  expect(preview).toMatchObject({ source: { list: 'L1', group: 'added-a' }, path: '/work/a' })
  const newest = await made.page<Board>('list', { ...open, refresh: true })
  expect(sections(newest).find(({ id }) => id === 'L1')?.groups).toContainEqual(expect.objectContaining({
    name: '新建分组', rows: [expect.objectContaining({ guid: T })]
  }))
})

it('复用清单内已经读全的子项，刷新后补读新增、完成和删除', async () => {
  const made = setup({ listing: 'complete' })
  made.fixture().set(CHILD, makeTask({ parent: T }))
  const board = await made.page<Board>('list', open)
  expect(board.rows.map(({ guid }) => guid)).toEqual([T])
  const initialCount = made.calls.length
  const [first, repeated] = await Promise.all([
    made.page<Family>('family', { ...open, task: T }),
    made.page<Family>('family', { ...open, task: T })
  ])
  expect(first).toEqual(repeated)
  expect(first).toMatchObject({ complete: true, total: 1, rows: [{ guid: CHILD }] })
  expect(made.calls).toHaveLength(initialCount)
  made.fixture().delete(CHILD)
  made.fixture().set(THIRD, makeTask({ parent: T, completedAt: Date.now() }))
  made.fixture().set(guid(13), makeTask({ parent: T }))
  await made.page('list', { ...open, refresh: true })
  const updated = await made.page<Family>('family', { ...open, task: T })
  expect(updated).toMatchObject({ complete: true, done: 1, total: 2 })
  expect(new Set(updated.rows.map(({ guid }) => guid))).toEqual(new Set([THIRD, guid(13)]))
  expect(made.calls.filter(({ cmd }) => cmd === 'task subtasks list')).toHaveLength(2)
})

it('摘要与已核实会话矛盾而详情不可用时保持待核实，刷新后处理外部释放', async () => {
  const made = setup({ listing: 'complete', task: { session: '已关联｜c1' } })
  await made.page('detail', { ...open, task: T })
  made.inspect.summary = (row) => ({ ...row, custom_fields: [{ guid: FIELD, text_value: '' }] })
  made.inspect.detail = () => { throw new Error('403 合成详情不可读') }
  const uncertain = await made.page<Board>('list', open)
  expect(uncertain.rows[0]).toMatchObject({ stage: '待核实', verified: false })
  expect(uncertain.rows[0]).not.toHaveProperty('claimOwner')
  made.fixture().get(T)!.session = ''
  made.inspect.detail = (row) => row
  const latest = await made.page<Board>('list', { ...open, refresh: true })
  expect(latest.rows[0]).toMatchObject({ stage: '待领取', conversation: null, claimOwner: null })
})

it('按读取顺序处理迟到的详情与列表，较新的详情及时更新快照', async () => {
  const made = setup({ listing: 'complete', task: { session: '原会话｜c1' } })
  await made.page('list', open)
  const slow = gate()
  const reached = gate()
  let delay = true
  made.reply.after = async (args) => {
    if (delay && command(args) === 'task tasks get') { delay = false; reached.open(); await slow.wait }
  }
  const oldDetail = made.page<Row>('detail', { ...open, task: T })
  await reached.wait
  made.fixture().get(T)!.session = '新会话｜c2'
  const freshBoard = await made.page<Board>('list', { ...open, refresh: true })
  slow.open()
  const delayed = await oldDetail
  expect(visibleRows(freshBoard, 'open', new Map([[T, delayed]]))).toMatchObject([{ conversation: { id: 'c2' } }])
  made.fixture().get(T)!.session = ''
  const released = await made.call('read_todo', { task: T })
  expect(released).toMatchObject({ stage: '待领取', session: null })
  expect(await made.page('list', { ...open, snapshot: true })).toMatchObject({
    rows: [{ stage: '待领取', claimOwner: null, conversation: null }]
  })
})
