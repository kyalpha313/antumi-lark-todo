import { expect, it } from 'vitest'
import { BudgetError } from './budget.js'
import { familyRequests, needsFamilyRefresh } from './page/read-view.js'
import type { Board, Family } from './row.js'
import { account, CHILD, FIELD, home, makeTask, setup, T, THIRD } from './test-setup.js'

const open = { profile: 'fixture' }
const boardKey = 'v4:profile:fixture:read-board:open'
const detailCalls = (made: ReturnType<typeof setup>) => made.calls.filter(({ cmd }) => cmd === 'task tasks get')
const gate = () => {
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  return { release: () => release(), wait }
}

it('冷读中摘要会话为 null 时，首批未知，核实后页面及 list_todos 显示关联', async () => {
  const made = setup({ listing: 'null-fields', task: { session: '已关联｜c1' } })
  const started = gate()
  const release = gate()
  made.reply.after = async (args) => {
    if (args.slice(0, 3).join(' ') === 'task tasklists tasks') {
      if (args.some((value) => value.includes('"tasklist_guid":"L2"'))) {
        started.release()
        await release.wait
      }
    }
  }
  const pending = made.page<Board>('list', open)
  await started.wait
  try {
    expect(await made.page('list', { ...open, snapshot: true })).toMatchObject({
      partial: true, rows: [{ stage: '待核实', verified: false }]
    })
  } finally {
    release.release()
    await pending
  }
  expect(await pending).toMatchObject({ rows: [{ stage: '进行中', conversation: { id: 'c1' } }] })
  expect(await made.call('list_todos', { all: true })).toMatchObject({ tasks: [{ stage: '进行中', session: '已关联｜c1' }] })
  expect(await made.call('read_todo', { task: T })).toMatchObject({ stage: '进行中', session: '已关联｜c1' })
})

it('强制查到 B 后，普通缓存过期也不会复活仍在有效期内的种子 A', async () => {
  const made = setup({ listing: 'complete' })
  made.fixture().set(CHILD, makeTask({ parent: T }))
  await made.page('list', open)
  expect(await made.page<Family>('family', { ...open, task: T })).toMatchObject({ rows: [{ guid: CHILD }] })
  made.fixture().delete(CHILD)
  made.fixture().set(THIRD, makeTask({ parent: T }))
  expect(await made.page<Family>('family', { ...open, task: T, refresh: true })).toMatchObject({ rows: [{ guid: THIRD }] })
  const key = 'v4:profile:fixture:read-family:' + T
  const cached = made.local.get(key) as { at: number }
  made.local.set(key, { ...cached, at: cached.at - 3000 })
  expect(await made.page<Family>('family', { ...open, task: T })).toMatchObject({ rows: [{ guid: THIRD }] })
})

it('触发预算警告时，不能把尚未提升的忽略父项子任务视作完整范围', async () => {
  const made = setup({ listing: 'partial' })
  made.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  made.fixture().set(THIRD, makeTask())
  made.local.set('v4:profile:fixture:ignored', { [T]: { undo: 'synthetic', title: '忽略的父项', url: null } })
  made.limits.push({ cmd: 'task tasks get', remaining: 1, error: { status: 429, message: '合成限流', headers: { 'Retry-After': '30' } } })
  const board = await made.page<Board>('list', open)
  expect(board).toMatchObject({ partial: true, warning: { retryAt: expect.any(Number) }, rows: [{ guid: THIRD }] })
  expect(made.calls.filter(({ cmd }) => cmd === 'task subtasks list')).toHaveLength(0)
})

it('详情证据只保存用于显示的字段，工具仍返回完整实时正文和人员', async () => {
  const made = setup({ listing: 'complete', task: {
    description: '合成正文独占值', assignees: ['合成人员独占值'], custom: { 'unrelated-field': '无关字段独占值' },
    session: '已关联｜c1'
  } })
  const result = await made.call('read_todo', { task: T })
  expect(result).toMatchObject({ description: '合成正文独占值', assignees: ['合成人员独占值'] })
  const entries = made.local.keys('v4:profile:fixture:view-detail:').map((key) => made.local.get(key))
  expect(entries).toHaveLength(1)
  const stored = JSON.stringify(entries)
  expect(stored).not.toMatch(/合成正文独占值|合成人员独占值|无关字段独占值|unrelated-field/)
  expect(stored).toContain('已关联｜c1')
})

it('九条稀疏摘要可靠版本一致时重开无需再补核，手动强刷重新核对', async () => {
  const made = setup({ listing: 'complete', pageSize: 4, task: { session: '已关联｜c1', version: '1000' } })
  for (let index = 1; index <= 8; index++) made.fixture().set(
    '77777777-2222-4333-8444-' + String(index).padStart(12, '0'),
    makeTask({ where: [home], version: '1000' })
  )
  made.inspect.summary = (row) => ({ guid: row.guid, completed_at: row.completed_at, updated_at: row.updated_at })
  expect((await made.page<Board>('list', open)).rows).toHaveLength(9)
  expect(detailCalls(made)).toHaveLength(9)
  made.local.set(boardKey, { ...(made.local.get(boardKey) as object), at: 0 })
  expect(await made.page('list', open)).toMatchObject({ rows: expect.arrayContaining([expect.objectContaining({ guid: T, stage: '进行中' })]) })
  expect(detailCalls(made)).toHaveLength(9)
  made.fixture().get(T)!.session = ''
  expect(await made.page('list', { ...open, refresh: true })).toMatchObject({
    rows: expect.arrayContaining([expect.objectContaining({ guid: T, stage: '待领取' })])
  })
  expect(detailCalls(made)).toHaveLength(18)
})

it.each([
  { label: '403', error: new Error('HTTP 403 合成权限不足'), remaining: 5 },
  { label: '429', error: { status: 429, message: '合成限流', headers: { 'Retry-After': '120' } }, remaining: 5 }
])('摘要 null 在 $label 下保持待核实，单条未知仍是完整范围', async ({ error, remaining }) => {
  const made = setup({ listing: 'null-fields', task: { session: '已关联｜c1' } })
  made.limits.push({ cmd: 'task tasks get', remaining, error })
  const board = await made.page<Board>('list', open)
  expect(board).toMatchObject({ rows: [{ stage: '待核实', verified: false, conversation: null }] })
  expect(board).not.toHaveProperty('partial')
  const tools = setup({ listing: 'null-fields', task: { session: '已关联｜c1' } })
  tools.limits.push({ cmd: 'task tasks get', remaining, error })
  expect(await tools.call('list_todos', { all: true })).toMatchObject({
    tasks: [{ stage: '待核实', session: null, sessionKnown: false }]
  })
})

it('完整摘要的明确空字符串仍零补查，精确详情中的 null 可确认未关联', async () => {
  const full = setup({ listing: 'complete' })
  expect(await full.page('list', open)).toMatchObject({ rows: [{ stage: '待领取', claimOwner: null }] })
  expect(detailCalls(full)).toHaveLength(0)
  const nullableDetail = setup({ listing: 'null-fields' })
  nullableDetail.inspect.detail = (task) => ({ ...task, custom_fields: [{ guid: FIELD, text_value: null }] })
  expect(await nullableDetail.page('list', open)).toMatchObject({ rows: [{ stage: '待领取', claimOwner: null }] })
  expect(detailCalls(nullableDetail)).toHaveLength(1)
})

it('补读未列出的 pending 超出预算时保留部分状态，不显示成完整空列表', async () => {
  const made = setup({ listing: 'complete' })
  made.fixture().get(T)!.where = []
  made.local.set('v4:profile:fixture:pending:' + T, { creating: true })
  made.limits.push({ cmd: 'task tasks get', remaining: 1, error: new BudgetError(true) })
  const board = await made.page<Board>('list', open)
  expect(board).toMatchObject({ partial: true, rows: [], warning: { message: expect.stringContaining('列表同步超时') } })
  expect(board.warning?.message).not.toContain('继续处理剩余任务')
})

it('种子和按需查询按相同可见范围过滤已换到隐藏清单的子项', async () => {
  const first = account()
  first.lists[1]!.hidden = true
  const made = setup({ first, listing: 'complete' })
  made.fixture().set(CHILD, makeTask({ parent: T, session: '已关联｜c1' }))
  made.inspect.summary = (task) => task.guid === CHILD ? { ...task, custom_fields: [] } : task
  made.inspect.detail = (task) => task.guid === CHILD ?
    { ...task, tasklists: [{ tasklist_guid: 'L2', section_guid: 'G2' }] } : task
  await made.page('list', open)
  const count = made.calls.length
  const family = await made.page<Family>('family', { ...open, task: T })
  expect(family).toEqual({ rows: [], total: 0, done: 0, complete: true })
  expect(made.calls).toHaveLength(count)
  expect(await made.page('family', { ...open, task: T, refresh: true })).toEqual(family)
})

it('初次分页时展开，最终清单刷新已展开子项且迟到查询不回写旧集合', async () => {
  const made = setup({ listing: 'complete', pageSize: 1 })
  const dropped = '77777777-2222-4333-8444-000000000011'
  const added = '77777777-2222-4333-8444-000000000012'
  const moved = '77777777-2222-4333-8444-000000000013'
  const completed = '77777777-2222-4333-8444-000000000014'
  made.fixture().set(THIRD, makeTask({ where: [{ list: 'L2', group: 'G2' }] }))
  for (const child of [dropped, moved, completed]) made.fixture().set(child, makeTask({ parent: T, where: [] }))
  const listingStarted = gate()
  const releaseListing = gate()
  const familyStarted = gate()
  const releaseFamily = gate()
  made.reply.after = async (args) => {
    const cmd = args.slice(0, 3).join(' ')
    if (cmd === 'task tasklists tasks' && args.some((value) => value.includes('"tasklist_guid":"L2"'))) {
      listingStarted.release()
      await releaseListing.wait
    }
    if (cmd === 'task subtasks list') {
      familyStarted.release()
      await releaseFamily.wait
    }
  }
  const requests = familyRequests<Family>()
  const states: Family[] = []
  const errors: unknown[] = []
  let current: Board | undefined
  const sync = made.page<Board>('list', open)
  await listingStarted.wait
  const partial = await made.page<Board>('list', { ...open, snapshot: true })
  expect(partial).toMatchObject({ partial: true, rows: [{ guid: T }] })
  current = partial
  const load = (revision: number | undefined) => requests.load(T, revision, () => current?.familyRevision === revision,
    () => made.page<Family>('family', { ...open, task: T }), (family) => states.push(family), (error) => errors.push(error))
  const old = load(partial.familyRevision)
  expect(load(partial.familyRevision)).toBe(old)
  await familyStarted.wait
  made.fixture().delete(dropped)
  made.fixture().get(moved)!.parent = THIRD
  made.fixture().get(completed)!.completedAt = Date.now()
  made.fixture().set(added, makeTask({ parent: T }))
  releaseListing.release()
  const next = await sync
  current = next
  expect(needsFamilyRefresh(partial, next)).toBe(true)
  const fresh = load(next.familyRevision)
  expect(fresh).not.toBe(old)
  releaseFamily.release()
  await Promise.all([old, fresh])
  expect(errors).toEqual([])
  expect(states).toHaveLength(1)
  expect(states[0]).toMatchObject({ complete: true, total: 2, done: 1 })
  expect(states[0]?.rows.map(({ guid }) => guid).sort()).toEqual([added, completed].sort())
  expect(await made.page('family', { ...open, task: THIRD })).toMatchObject({ rows: [{ guid: moved }] })
})

it('过期详情和旧格式记录被清理，每个档案有独立的保留上限', async () => {
  const made = setup({ listing: 'complete' })
  const prefix = 'v4:profile:fixture:view-detail:'
  const other = 'v4:profile:other:view-detail:' + T
  const now = Date.now()
  made.local.setMany([
    [prefix + 'legacy', { task: { description: '旧合成正文' } }],
    [prefix + 'expired', { at: now - 11 * 60_000, order: 1 }],
    [other, { at: now - 11 * 60_000, order: 1 }],
    ...Array.from({ length: 520 }, (_, i) => [prefix + 'fixture-' + i, { at: now, order: i + 2 }] as const)
  ])
  await made.page('list', open)
  expect(made.local.keys(prefix)).toHaveLength(512)
  expect(made.local.get(prefix + 'legacy')).toBeUndefined()
  expect(made.local.get(prefix + 'expired')).toBeUndefined()
  expect(made.local.get(other)).toBeDefined()
})

it('另一个档案的同 GUID 同版本证据不能替代当前档案的详细读取', async () => {
  const made = setup({ listing: 'null-fields', task: { version: '1000', session: '原账号｜c1' } })
  await made.page('list', open)
  made.local.set('v4:account:other', account('other'))
  made.local.set('v4:active', 'other')
  made.fixture('other').get(T)!.version = '1000'
  made.limits.push({ cmd: 'task tasks get', profile: 'other', remaining: 5, error: new Error('HTTP 403 合成权限不足') })
  expect(await made.page('list', { profile: 'other' })).toMatchObject({ rows: [{ stage: '待核实', conversation: null }] })
  expect(detailCalls(made).map(({ profile }) => profile)).toEqual(['fixture', 'other'])
})

it('旧的 read_todo 响应被观察到落后时重新读取完整正文，不用页面样本覆盖', async () => {
  const made = setup({ listing: 'complete', task: { description: '旧合成正文', assignees: ['旧合成人员'], session: '旧会话｜c1' } })
  const reached = gate()
  const release = gate()
  let delayed = false
  made.reply.after = async (args) => {
    if (!delayed && args.slice(0, 3).join(' ') === 'task tasks get') {
      delayed = true
      reached.release()
      await release.wait
    }
  }
  const old = made.call('read_todo', { task: T })
  await reached.wait
  Object.assign(made.fixture().get(T)!, { description: '最新合成正文', assignees: ['最新合成人员'], session: '新会话｜c2' })
  const newer = await made.call('read_todo', { task: T })
  release.release()
  const latest = { description: '最新合成正文', assignees: ['最新合成人员'], session: '新会话｜c2' }
  expect(newer).toMatchObject(latest)
  expect(await old).toMatchObject(latest)
  expect(detailCalls(made)).toHaveLength(3)
  const sample = made.local.get('v4:profile:fixture:view-detail:' + T)
  expect(JSON.stringify(sample)).not.toMatch(/最新合成正文|最新合成人员/)
})

it('摘要无可靠版本、版本变化或同版本可见字段矛盾时重新读详情', async () => {
  const made = setup({ listing: 'complete', task: { version: '1000', session: '已关联｜c1' } })
  let version: string | undefined = '1000'
  let visibleSession: string | undefined
  made.inspect.summary = (row) => ({
    guid: row.guid, completed_at: row.completed_at, updated_at: version,
    ...(visibleSession !== undefined ? { custom_fields: [{ guid: FIELD, text_value: visibleSession }] } : {})
  })
  const run = () => {
    made.local.set(boardKey, { ...(made.local.get(boardKey) as object), at: 0 })
    return made.page<Board>('list', open)
  }
  await run()
  const task = made.fixture().get(T)!
  task.session = ''
  version = undefined
  expect(await run()).toMatchObject({ rows: [{ stage: '待领取' }] })
  task.session = '版本已变｜c2'
  task.version = version = '2000'
  expect(await run()).toMatchObject({ rows: [{ stage: '进行中', conversation: { id: 'c2' } }] })
  task.session = visibleSession = ''
  expect(await run()).toMatchObject({ rows: [{ stage: '待领取' }] })
  expect(detailCalls(made)).toHaveLength(4)
})
