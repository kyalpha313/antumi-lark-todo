import { afterEach, expect, it, vi } from 'vitest'
import { scope } from './config.js'
import type { Account, Board, ProfileMetadata } from './row.js'
import { account, CHILD, home, makeTask, OTHER, second, setup, T } from './test-setup.js'
import manifest from '../manifest.json' with { type: 'json' }

type Fixture = ReturnType<typeof setup>
const clock = (m: Fixture) => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  return (minutes: number) => { now += minutes * 60_000; m.advance(minutes * 60_000) }
}
afterEach(() => vi.restoreAllMocks())
const snapshot = (m: Fixture, mode = 'open') => m.page<Board>('list', { client: true, snapshot: true, mode })
const sync = (m: Fixture) => m.plugin.schedule('sync')
const refresh = (m: Fixture) => m.page<Board>('list', { client: true, refresh: true })
const count = (m: Fixture, cmd: string) => m.calls.filter(c => c.cmd === cmd).length
const list = 'task tasklists tasks'
const detail = 'task tasks get'
const prefix = scope('fixture')
const id = (i: number) => '77777777-2222-4333-8444-' + String(i).padStart(12, '0')

it('首次空库不查飞书。每五分钟检查，满十五分钟才新开一轮，睡眠只补一次', async () => {
  expect(manifest.contributes.schedules).toContainEqual({ id: 'sync', every: 5 })
  const m = setup({ listing: 'complete', task: { session: '测试｜c1' } })
  const advance = clock(m)
  expect(await snapshot(m)).toMatchObject({ partial: true, rows: [] })
  expect(m.calls).toHaveLength(0)
  await sync(m)
  const first = await snapshot(m)
  expect(first.syncedAt).toBe(Date.now())
  expect((await snapshot(m, 'done')).syncedAt).toBe(first.syncedAt)
  expect(m.plugin.calls).toHaveLength(0)
  expect(count(m, list)).toBe(6)
  for (const step of [5, 5, 4]) { advance(step); await sync(m) }
  expect(count(m, list)).toBe(6)
  advance(1)
  await sync(m)
  expect(count(m, list)).toBe(12)
  advance(360)
  await sync(m)
  await sync(m)
  expect(count(m, list)).toBe(18)
})

it('工具领取、编辑、移动、验收、完成均局部更新，同一档案重开十次不发请求', async () => {
  const m = setup({ listing: 'complete', projects: ['/work/a', '/work/b'] })
  m.fixture().set(OTHER, makeTask({ title: '保留' }))
  await sync(m)
  const time = (await snapshot(m)).syncedAt
  const args = { task: T, confirmed: true }
  await m.call('claim_todo', { ...args, confirm_field: true })
  const requests = m.calls.length
  for (let i = 0; i < 10; i++) {
    const board = await snapshot(m)
    expect(board.rows).toHaveLength(2)
    expect(board.rows.find(r => r.guid === T)).toMatchObject({ stage: '进行中', conversation: { id: 'c1', gone: false } })
    expect(board.syncedAt).toBe(time)
  }
  expect(m.calls).toHaveLength(requests)
  await m.call('update_todo', { ...args, title: '已改名' })
  await m.call('move_todo', { ...args, source: home, target: second })
  await m.call('submit_todo', { ...args, summary: '请验收' })
  expect((await snapshot(m)).rows.find(r => r.guid === T)).toMatchObject({ location: second, stage: '待验收', title: '已改名' })
  await m.call('finish_todo', args)
  expect(await snapshot(m)).toMatchObject({ rows: [{ guid: OTHER }] })
  expect(await snapshot(m, 'done')).toMatchObject({ rows: [{ guid: T, stage: '已完成' }] })
})

it('保存即关闭，首次同步跨三批以上且每批续期。旧分页不覆盖中途领取、忽略', async () => {
  const m = setup({ first: null, listing: 'complete', pageSize: 1 })
  const advance = clock(m)
  const firstPage = await m.page<Account>('refresh_lists', { profile: 'fixture' })
  expect(firstPage.lists).toHaveLength(0)
  await sync(m)
  const draft = await m.page<Account>('refresh_lists', { profile: 'fixture', poll: true, revision: firstPage.revision })
  draft.lists[0]!.path = '/work/a'
  m.fixture().set(CHILD, makeTask({ title: '忽略此项' }))
  for (let i = 0; i < 56; i++) m.fixture().set(id(i), makeTask())
  const saved = await m.page<Account>('save_settings', { draft })
  expect(await snapshot(m)).toMatchObject({ partial: true, sync: { pending: true } })
  const progress = () => m.local.get(prefix + 'sync-batch:open') as { expires: number }
  const firstExpiry = progress().expires
  await m.page('discover_session', { profile: 'fixture', revision: saved.revision })
  await m.call('claim_todo', { confirmed: true, confirm_field: true, task: T })
  advance(35)
  await sync(m)
  expect(progress().expires).toBeGreaterThan(firstExpiry)
  await m.page('ignore', { task: CHILD })
  advance(35)
  await sync(m)
  await sync(m)
  await sync(m)
  expect((await snapshot(m)).rows).toHaveLength(57)
  expect((await snapshot(m)).rows.find(row => row.guid === T)).toMatchObject({ stage: '进行中' })
  // Selecting a new field changes the compact page format and restarts the initial batch once.
  expect(count(m, list)).toBe(81)
  expect(await snapshot(m, 'ignored')).toMatchObject({ rows: [{ guid: CHILD }] })
  expect(JSON.stringify(m.local.get(prefix + 'sync-versions:open'))).not.toContain('第一行')
})

it('上次完整范围始终保留，第三批提交时保留写入、标记及移出记录', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const advance = clock(m)
  m.fixture().set(OTHER, makeTask())
  await sync(m)
  const time = (await snapshot(m)).syncedAt
  for (let i = 0; i < 40; i++) m.fixture().set(id(i), makeTask())
  advance(15)
  await sync(m)
  await m.call('claim_todo', { confirmed: true, task: T, confirm_field: true })
  advance(5)
  await sync(m)
  expect(await snapshot(m)).toMatchObject({ syncedAt: time, sync: { pending: true } })
  expect((await snapshot(m)).rows).toHaveLength(2)
  await m.page('ignore', { task: OTHER })
  advance(5)
  await sync(m)
  const after = await snapshot(m)
  expect(after.syncedAt).toBeGreaterThan(time!)
  expect(new Set(after.rows.map(r => r.guid)).size).toBe(41)
  expect(after.rows).toHaveLength(41)
  expect(after.rows.find(r => r.guid === T)).toMatchObject({ stage: '进行中', conversation: { id: 'c1' } })
  expect(after.rows.some(r => r.guid === OTHER)).toBe(false)
  await m.page('restore', { tasks: [OTHER] })
  expect((await snapshot(m)).rows).toHaveLength(42)
})

it('连续六轮 429 遵守 Retry-After，冷却跳过不计失败，恢复后清除错误', async () => {
  const first = account()
  first.lists = first.lists.slice(0, 1)
  const m = setup({ first, listing: 'complete' })
  const advance = clock(m)
  await sync(m)
  const time = (await snapshot(m)).syncedAt
  advance(15)
  m.limits.push({ cmd: list, remaining: 6, error: new Error('HTTP 429 Too Many Requests\nRetry-After: 600') })
  for (let i = 1; i <= 6; i++) {
    await sync(m)
    const n = m.calls.length
    expect(await snapshot(m)).toMatchObject({ syncedAt: time, rows: [{ guid: T }],
      sync: { error: i >= 3, failures: i, retryAt: expect.any(Number) } })
    advance(5)
    await sync(m)
    await refresh(m)
    expect(m.calls).toHaveLength(n)
    advance(6)
  }
  await sync(m)
  expect(count(m, list)).toBe(10)
  expect(await snapshot(m)).toMatchObject({ sync: { error: false, failures: 0, pending: false }, rows: [{ guid: T }] })
  expect((await snapshot(m)).syncedAt).toBeGreaterThan(time!)
  expect(m.calls.every(c => c.cmd === list)).toBe(true)
})

it('单条详情无权不影响时间和总数，稳定版本不反复补读', async () => {
  const m = setup({ listing: 'section', task: { version: '2' } })
  const advance = clock(m)
  m.fixture().set(OTHER, makeTask({ version: '3' }))
  m.inspect.beforeGet = guid => { if (guid === OTHER) throw new Error('403') }
  await sync(m)
  const first = await snapshot(m)
  expect(first.rows).toHaveLength(2)
  expect(first.rows.find(row => row.guid === OTHER)).toMatchObject({ stage: '待核实' })
  expect(first.syncedAt).toBeTruthy()
  advance(15)
  await refresh(m)
  await sync(m)
  expect(count(m, detail)).toBe(3)
  expect((await snapshot(m)).syncedAt).toBeGreaterThan(first.syncedAt!)
})

it('手动刷新与后台共享同一轮，额外点击不重复读', async () => {
  const m = setup({ listing: 'complete' })
  await Promise.all([refresh(m), refresh(m), sync(m)])
  expect(count(m, list)).toBe(6)
  expect((await snapshot(m)).rows).toHaveLength(1)
})

it('清单失权先撤下该范围，其他清单保留，身份失效立刻停用，恢复后重建', async () => {
  const first = { ...account(), profileIdentity: 'synthetic' }
  let tokenStatus: ProfileMetadata['tokenStatus'] = 'valid'
  const m = setup({ first, listing: 'complete', profileReader: async () => [
    { identity: 'synthetic', profile: 'fixture', active: true, label: '合成', tokenStatus }
  ] })
  m.fixture().set(OTHER, makeTask({ where: [second] }))
  await sync(m)
  m.limits.push({ cmd: list, remaining: 1, error: new Error('HTTP 403') })
  await refresh(m)
  expect(await snapshot(m)).toMatchObject({ rows: [{ guid: OTHER }] })
  const n = m.calls.length
  tokenStatus = 'expired'
  await sync(m)
  await expect(snapshot(m)).rejects.toThrow(/登录/)
  expect(m.calls).toHaveLength(n)
  tokenStatus = 'valid'
  expect((await snapshot(m)).rows).toHaveLength(0)
  await sync(m)
  expect(await snapshot(m)).toMatchObject({ rows: [{ guid: OTHER }], sync: { error: false } })
})

it('未知程序错误仍由宿主报告', async () => {
  const m = setup()
  m.limits.push({ cmd: list, remaining: 1, error: new TypeError('synthetic bug') })
  await expect(sync(m)).rejects.toThrow('synthetic bug')
})

it('游标失效只丢弃出错清单的分页，重读后去重', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const advance = clock(m)
  for (let i = 0; i < 20; i++) m.fixture().set(id(i), makeTask())
  await sync(m)
  const countList = (name: string) => m.calls.filter(c => c.cmd === list && !c.params.completed && c.params.tasklist_guid === name)
  expect(countList('L2')).toHaveLength(1)
  m.limits.push({ cmd: list, remaining: 1, error: new Error('invalid page_token') })
  advance(5)
  await sync(m)
  advance(5)
  await sync(m)
  advance(5)
  await sync(m)
  expect(countList('L2')).toHaveLength(1)
  expect(countList('L1').filter(c => !c.params.page_token)).toHaveLength(2)
  expect((await snapshot(m)).rows).toHaveLength(21)
})

it.each([0, 4, 34])('40 条任务，已忽略 %i 条，读取快照永不遍历子树或重查详情', async ignored => {
  const m = setup({ pageSize: 50, listing: 'complete' })
  const flags: Record<string, { title: string; undo: string; url: null }> = {}
  for (let i = 1; i < 40; i++) {
    m.fixture().set(id(i), makeTask({ version: '1' }))
    if (i <= ignored) flags[id(i)] = { title: '合成', undo: 'one', url: null }
  }
  m.local.set(prefix + 'ignored', flags)
  await sync(m)
  expect(count(m, list)).toBe(6)
  expect(count(m, detail)).toBe(0)
  expect(count(m, 'task subtasks list')).toBe(0)
  const calls = m.calls.length
  expect((await snapshot(m)).rows).toHaveLength(40 - ignored)
  expect((await snapshot(m, 'ignored')).rows).toHaveLength(ignored)
  expect(m.calls).toHaveLength(calls)
  const result = await m.page<{ undo: string }>('ignore', { task: T })
  expect((await snapshot(m)).rows).toHaveLength(39 - ignored)
  await m.page('restore', { tasks: [T], undo: result.undo })
  expect((await snapshot(m)).rows).toHaveLength(40 - ignored)
  expect(count(m, list)).toBe(6)
  // 忽略主项须核对子树并在写入前复核主项。
  expect(count(m, 'task subtasks list')).toBe(1)
  expect(count(m, detail)).toBe(2)
})

it('归属变为隐藏后，旧分页、旧快照均不能再带回已移出范围的任务', async () => {
  const first = account()
  first.lists[1]!.hidden = true
  const m = setup({ first, pageSize: 1, listing: 'complete' })
  const advance = clock(m)
  await sync(m)
  for (let i = 0; i < 20; i++) m.fixture().set(id(i), makeTask())
  advance(15)
  await sync(m)
  m.fixture().get(T)!.where = [second]
  await m.call('comment_todo', { task: T, text: '合成', confirmed: true })
  expect((await snapshot(m)).rows.some(r => r.guid === T)).toBe(false)
  await sync(m)
  expect((await snapshot(m)).rows.some(r => r.guid === T)).toBe(false)
})

it('挂起的关联写入不能被摘要显示为待领取，恢复忽略跨完整同步可用', async () => {
  const m = setup({ listing: 'complete' })
  const advance = clock(m)
  m.fixture().set(OTHER, makeTask())
  await sync(m)
  await m.page('ignore', { task: OTHER })
  m.local.set(prefix + 'bind-write:' + T, 'c1')
  advance(15)
  await sync(m)
  expect(await snapshot(m)).toMatchObject({ rows: [{ guid: T, stage: '待核实', pending: true }] })
  await expect(m.page('ignore', { task: T })).rejects.toThrow(/未完成/)
  await m.page('restore', { tasks: [OTHER] })
  expect((await snapshot(m)).rows).toHaveLength(2)
})

it('无有效身份时只做本地核对，不启动定时任务读取，401 后保留停用状态', async () => {
  const m = setup({ profileReader: async () => [] })
  await sync(m)
  expect(m.calls).toHaveLength(0)
  const named = setup({ listing: 'complete' })
  await sync(named)
  named.limits.push({ cmd: list, remaining: 1, error: new Error('HTTP 401 unauthorized') })
  await refresh(named)
  expect(await snapshot(named)).toMatchObject({ rows: [], sync: { error: true, paused: true } })
  const calls = named.calls.length
  await sync(named)
  expect(named.calls).toHaveLength(calls)
})

it('恢复后重新读取丢失的清单，直接列表接口也不回退到已撤权范围', async () => {
  const m = setup({ listing: 'complete' })
  await sync(m)
  m.limits.push({ cmd: list, remaining: 1, error: new Error('403 权限不足') })
  await expect(m.page('list', { refresh: true })).rejects.toThrow('范围已变化')
  expect((await snapshot(m)).rows).toEqual([])
  await m.page('refresh_lists', { profile: 'fixture' })
  await sync(m)
  expect((await snapshot(m)).rows).toMatchObject([{ guid: T }])
})

it('未完成先读全，最近完成失败只保留该视图的旧时间，冷却结束后优先续读', async () => {
  const m = setup({ listing: 'complete' })
  const advance = clock(m)
  await sync(m)
  const first = (await snapshot(m, 'done')).syncedAt
  advance(15)
  m.reply.after = async args => {
    if (args.slice(0, 3).join(' ') !== list || !args.some(arg => arg.includes('"completed":true'))) return
    m.reply.after = async () => {}
    throw new Error('network timeout')
  }
  await sync(m)
  expect((await snapshot(m)).syncedAt).toBeGreaterThan(first!)
  expect((await snapshot(m, 'done')).syncedAt).toBe(first)
  const before = m.calls.length
  advance(5)
  await sync(m)
  expect(m.calls.slice(before).every(c => c.params.completed === true)).toBe(true)
  expect((await snapshot(m, 'done')).syncedAt).toBeGreaterThan(first!)
})

it.each([
  ['', '待领取'], ['原会话｜c1', '进行中'], ['[待验收] 原会话｜c1', '待验收']
])('同步缺少详情时保留上次状态 %s → %s，恢复后接受新归属和解除关联', async (session, stage) => {
  const m = setup({ listing: 'empty-fields', task: { version: '1', session } })
  const advance = clock(m)
  await sync(m)
  expect((await snapshot(m)).rows[0]).toMatchObject({ stage, verified: true })
  Object.assign(m.fixture().get(T)!, { version: '2', title: '新版标题' })
  m.inspect.beforeGet = () => { throw new Error('network timeout') }
  for (const minutes of [15, 60]) {
    advance(minutes)
    await sync(m)
    const before = m.calls.length
    const row = (await snapshot(m)).rows[0]!
    expect(m.calls).toHaveLength(before)
    expect(row).toMatchObject({ stage, title: '新版标题', statusDelayed: true, verified: false, claimExact: false })
    expect(row.conversation?.id).toBe(session ? 'c1' : undefined)
    const tasks = (await m.call('list_todos', { all: true })).tasks
    expect(tasks[0]).toMatchObject({ stage, sessionKnown: false, statusDelayed: true })
  }
  m.inspect.beforeGet = () => {}
  Object.assign(m.fixture().get(T)!, { session: '另一会话｜c2', version: '3' })
  if (!session) {
    const before = count(m, 'task tasks patch')
    await expect(m.call('claim_todo', { task: T, confirmed: true, confirm_field: true })).rejects.toThrow()
    expect(count(m, 'task tasks patch')).toBe(before)
  }
  const before = count(m, list)
  const preview = await m.page<{ row: Board['rows'][number] }>('inbox_detail', { task: T })
  expect(preview.row.conversation?.id).toBe('c2')
  const current = (await snapshot(m)).rows[0]!
  expect(current.statusDelayed).toBeFalsy()
  expect(current.conversation?.id).toBe('c2')
  expect(count(m, list)).toBe(before)
  Object.assign(m.fixture().get(T)!, { session: '', version: '4' })
  advance(15)
  await sync(m)
  expect((await snapshot(m)).rows[0]).toMatchObject({ stage: '待领取', conversation: null, verified: true })
})

it('同步缺少成员和字段读取失败时沿用状态，新任务不猜测，单条重读可恢复', async () => {
  const m = setup({ listing: 'empty-fields', task: { version: '1' } })
  m.fixture().get(T)!.field = false
  await sync(m)
  const advance = clock(m)
  m.fixture().set(OTHER, makeTask({ version: '2', field: false }))
  m.fixture().get(T)!.version = '2'
  m.inspect.detail = ({ members: _, ...row }) => row
  advance(15)
  await sync(m)
  const stale = (await snapshot(m)).rows
  expect(stale.find(r => r.guid === T)).toMatchObject({ stage: '待领取', statusDelayed: true })
  expect(stale.find(r => r.guid === OTHER)).toMatchObject({ stage: '待核实' })
  expect(await m.call('read_todo', { task: T })).toMatchObject({ stage: '待领取', statusDelayed: true, sessionKnown: false })
  m.inspect.detail = row => row
  m.limits.push({ cmd: 'task custom_fields list', remaining: 1, error: new Error('network timeout') })
  advance(15)
  await sync(m)
  expect((await snapshot(m)).rows.find(r => r.guid === T)).toMatchObject({ stage: '待领取', statusDelayed: true })
  const before = count(m, list)
  await m.page('detail', { task: T })
  expect((await snapshot(m)).rows.find(r => r.guid === T)?.statusDelayed).toBeFalsy()
  expect(count(m, list)).toBe(before)
})

it('同步缺少详情时不沿用已撤权任务的会话，已完成的任务退出未完成列表', async () => {
  const m = setup({ listing: 'empty-fields', task: { version: '1', session: '原会话｜c1' } })
  const advance = clock(m)
  await sync(m)
  m.fixture().get(T)!.version = '2'
  m.inspect.beforeGet = () => { throw new Error('403 Forbidden') }
  advance(15)
  await sync(m)
  expect((await snapshot(m)).rows[0]).toMatchObject({ stage: '待核实', conversation: null })
  m.inspect.beforeGet = () => {}
  advance(15)
  await sync(m)
  Object.assign(m.fixture().get(T)!, { version: '3', completedAt: Date.now() })
  advance(15)
  await sync(m)
  expect((await snapshot(m)).rows).toHaveLength(0)
  expect((await snapshot(m, 'done')).rows[0]).toMatchObject({ stage: '已完成', conversation: { id: 'c1' } })
  m.fixture().get(T)!.version = '4'
  m.inspect.beforeGet = () => { throw new Error('network timeout') }
  advance(15)
  await sync(m)
  expect((await snapshot(m, 'done')).rows[0]).toMatchObject({ stage: '已完成', conversation: { id: 'c1' }, statusDelayed: true })
})

it('同步缺少详情时以最新预览为准，不回到旧会话，已确认的解除也不会被旧数据覆盖', async () => {
  const m = setup({ listing: 'section', task: { version: '1', session: '旧会话｜c1' } })
  const advance = clock(m)
  await sync(m)
  const item = m.fixture().get(T)!
  Object.assign(item, { version: '2', session: '接手｜c2' })
  await m.page('inbox_detail', { task: T })
  m.inspect.beforeGet = () => { throw new Error('network timeout') }
  advance(15)
  await sync(m)
  expect((await snapshot(m)).rows[0]).toMatchObject({ stage: '进行中', conversation: { id: 'c2' }, statusDelayed: true })
  m.inspect.beforeGet = () => {}
  Object.assign(item, { version: '3', session: '' })
  await m.page('inbox_detail', { task: T })
  m.inspect.beforeGet = () => { throw new Error('network timeout') }
  advance(15)
  await sync(m)
  expect((await snapshot(m)).rows[0]).toMatchObject({ stage: '待领取', conversation: null, statusDelayed: true })
})

it('同步缺少详情时，已提交的本地验收记录优先于旧列表，待定写入仍禁止领取', async () => {
  const m = setup({ listing: 'empty-fields', task: { version: '1' } })
  const advance = clock(m)
  await sync(m)
  const args = { task: T, confirmed: true }
  await m.call('claim_todo', { ...args, confirm_field: true })
  await m.call('submit_todo', { ...args, summary: '验收' })
  m.inspect.beforeGet = () => { throw new Error('network timeout') }
  m.fixture().get(T)!.version = '2'
  advance(15)
  await sync(m)
  expect((await snapshot(m)).rows[0]).toMatchObject({ stage: '待验收', statusDelayed: true, conversation: { id: 'c1' } })
  const pending = setup({ listing: 'empty-fields', task: { version: '1' } })
  await sync(pending)
  pending.local.set(prefix + 'bind-write:' + T, 'c2')
  pending.fixture().get(T)!.version = '2'
  pending.inspect.beforeGet = () => { throw new Error('network timeout') }
  advance(15)
  await sync(pending)
  expect((await snapshot(pending)).rows[0]).toMatchObject({ stage: '待核实', pending: true, verified: false })
})

it('同步缺少详情时不能复用上个访问范围的状态', async () => {
  const m = setup({ listing: 'section', task: { version: '1', session: '原会话｜c1' } })
  const advance = clock(m)
  await sync(m)
  const draft = m.local.get('v4:account:fixture') as Account
  draft.lists[1]!.hidden = true
  m.inspect.beforeGet = () => { throw new Error('network timeout') }
  await m.page('save_settings', { draft })
  advance(15)
  await sync(m)
  expect((await snapshot(m)).rows[0]).toMatchObject({ stage: '待核实', conversation: null })
})
