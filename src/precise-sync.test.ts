import { afterEach, expect, it, vi } from 'vitest'
import { account, setup, T, OTHER, makeTask } from './test-setup.js'
import type { Account, Board } from './row.js'
import { scope } from './config.js'

const refresh = { client: true, refresh: true }
const prefix = scope('fixture')
const directory = 'task tasklists list'
const tasks = 'task tasklists tasks'
afterEach(() => vi.restoreAllMocks())

it('刷新全部只发两次，连续点击合并，下一轮从断点读完', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  m.fixture().set(OTHER, makeTask())
  const first = await m.page<Board>('list', refresh)
  expect(m.calls.length).toBe(2)
  expect(first.nextBatch).toBeUndefined()
  expect(first.sync?.pending).toBe(true)
  await m.page('list', refresh)
  expect(m.calls.length).toBe(2)
  await m.plugin.schedule('sync')
  expect((await m.page<Board>('list', { client: true, snapshot: true })).rows).toHaveLength(2)
  expect(m.calls.filter(x => x.cmd === tasks)).toHaveLength(7)
  expect(m.calls.some(x => x.cmd === directory)).toBe(false)
})

it('101 张清单前台仅两页，不判末页清单丢失，后台续完不预读每张分组', async () => {
  const m = setup({ pageSize: 50, listing: 'complete' })
  const old = m.catalog.get('fixture')!
  m.catalog.set('fixture', [...Array.from({ length: 98 }, (_, i) => ({ guid: 'X' + i, name: '同名', groups: [] })), ...old])
  const result = await m.page<Account>('refresh_lists', { profile: 'fixture' })
  expect(m.calls).toHaveLength(2)
  expect(result.lists).toEqual(account().lists)
  await m.plugin.schedule('sync')
  expect(m.calls.filter(c => c.cmd === directory)).toHaveLength(3)
  expect(m.calls.filter(c => c.cmd === 'task sections list')).toHaveLength(0)
  const saved = m.local.get('v4:account:fixture') as Account
  expect(saved.lists).toHaveLength(101)
  expect(saved.lists.find(x => x.id === 'L3')?.missing).toBe(false)
  expect(saved.lists.find(x => x.id === 'L1')?.path).toBe('/work/a')
})

it('目录 1470500 不删除已有清单，自动恢复，不重置成功页', async () => {
  const m = setup({ listing: 'complete', pageSize: 50 })
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  m.limits.push({ cmd: directory, remaining: 1, error: new Error('1470500 Failed to list tasklist') })
  const result = await m.page<Account>('refresh_lists', { profile: 'fixture' })
  expect(result.lists).toEqual(account().lists)
  expect(m.calls).toHaveLength(1)
  await m.plugin.schedule('sync')
  expect(m.calls.filter(c => c.cmd === directory)).toHaveLength(1)
  clock.mockReturnValue(now + 300000)
  m.advance(300000)
  await m.plugin.schedule('sync')
  expect(m.calls.filter(c => c.cmd === directory)).toHaveLength(2)
  expect((m.local.get('v4:account:fixture') as Account).revision).toBe(result.revision + 1)
})

it('完成唯一关联只查任务，替换叠加前缀并保留正文内的挂起', async () => {
  const first = account()
  first.prefs.prefix = true
  const m = setup({ first, listing: 'complete', task: { version: '100' } })
  const args = { task: T, confirmed: true }
  await m.call('claim_todo', { ...args, confirm_field: true })
  await m.call('submit_todo', { ...args, summary: '已交付' })
  m.chats.get('c1')!.title = '[待同步] [挂起] 自拟 [挂起] 说明'
  m.calls.length = 0
  await m.call('finish_todo', args)
  expect(m.calls.some(c => [tasks, directory].includes(c.cmd))).toBe(false)
  expect(m.chats.get('c1')!.title).toBe('[已完成] 自拟 [挂起] 说明')
  expect(m.local.get(prefix + 'title-notice:c1')).toBeUndefined()
})

it.each(['[待同步]', '[已完成]'])('升级遗留的 %s [挂起] 标题无需再次操作即可修正', async phase => {
  const first = account()
  first.prefs.prefix = true
  const m = setup({ first, listing: 'complete', task: { version: '100' } })
  const args = { task: T, confirmed: true }
  await m.call('claim_todo', { ...args, confirm_field: true })
  await m.call('submit_todo', { ...args, summary: '已交付' })
  await m.call('finish_todo', args)
  const manual = '[挂起] 我的 [挂起] 说明'
  const observed = phase + ' ' + manual
  m.chats.get('c1')!.title = observed
  m.local.set(prefix + 'title-history:c1', { observed, prefix: phase + ' ', manual })
  m.calls.length = 0
  await m.plugin.schedule('sync')
  expect(m.chats.get('c1')!.title).toBe('[已完成] 我的 [挂起] 说明')
  expect(m.calls.filter(c => c.cmd !== tasks).map(c => c.cmd)).toEqual(['task tasks get'])
  expect(m.local.get(prefix + 'title-sample')).toMatchObject({ count: 1, stage: 'association' })
  const n = m.calls.length
  await m.plugin.schedule('sync')
  expect(m.calls).toHaveLength(n)
})

it('正常同步补入未知的第二条关联，纠正单任务已完成，不重放任务操作', async () => {
  const first = account()
  first.prefs.prefix = true
  const m = setup({ first, listing: 'complete', task: { version: '100' } })
  const args = { task: T, confirmed: true }
  await m.call('claim_todo', { ...args, confirm_field: true })
  await m.call('submit_todo', { ...args, summary: '已交付' })
  m.fixture().set(OTHER, makeTask({ session: '关联｜c1', version: '101' }))
  await m.call('finish_todo', args)
  expect(m.chats.get('c1')!.title).toMatch(/^\[已完成\]/)
  m.calls.length = 0
  await m.plugin.schedule('sync')
  expect(m.chats.get('c1')!.title).toMatch(/^\[进行中 1\/2\]/)
  expect(m.calls.every(c => [tasks, 'task tasks get'].includes(c.cmd))).toBe(true)
})

it.each([tasks, directory])('%s 限流即时重试也计入前台上限，并发连点不多读', async cmd => {
  const m = setup({ listing: 'complete', pageSize: 50 })
  m.limits.push({ cmd, remaining: 3, error: new Error('HTTP 429 too many requests') })
  const click = () => cmd === tasks ? m.page('list', refresh) : m.page('refresh_lists', { profile: 'fixture' })
  await Promise.all([click(), click(), click()])
  expect(m.calls.length).toBeGreaterThan(0)
  expect(m.calls.length).toBeLessThanOrEqual(2)
  expect(m.calls.every(c => c.cmd === cmd)).toBe(true)
})

it('清单服务 503 保留会话和完整快照，退避后自动补读，不弹出后台错误', async () => {
  const m = setup({ listing: 'complete', task: { session: '会话｜c2' } })
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await m.plugin.schedule('sync')
  clock.mockReturnValue(now + 3000)
  m.advance(3000)
  m.calls.length = 0
  m.limits.push({ cmd: tasks, remaining: 1, error: new Error('HTTP 503 unavailable') })
  const result = await m.page<Board>('list', refresh)
  expect(result.rows[0]?.conversation?.id).toBe('c2')
  expect(result.sync?.message).toBeUndefined()
  expect(result.sync?.retryAt).toBeGreaterThan(Date.now())
  const foreground = m.calls.length
  expect(foreground).toBeLessThanOrEqual(2)
  await m.plugin.schedule('sync')
  expect(m.calls).toHaveLength(foreground)
  clock.mockReturnValue(now + 303000)
  m.advance(300000)
  await m.plugin.schedule('sync')
  expect((await m.page<Board>('list', { client: true, snapshot: true })).sync?.pending).toBe(false)
  expect(m.calls.filter(c => c.cmd === tasks)).toHaveLength(7)
})

it('单清单只读该 ID 的未完成与已完成，打开和重开页面不触发请求', async () => {
  const first = account()
  first.lists = first.lists.slice(0, 1)
  const m = setup({ first, listing: 'complete' })
  const snapshot = () => m.page<Board>('list', { client: true, snapshot: true })
  await snapshot()
  expect(m.calls).toHaveLength(0)
  await m.page('list', refresh)
  await snapshot()
  expect(m.calls.map(c => [c.cmd, c.params.tasklist_guid, c.params.completed])).toEqual([
    [tasks, 'L1', false], [tasks, 'L1', true]
  ])
  expect((await snapshot()).sync?.pending).toBe(false)
})

it('仅展开所选清单才读分组，名称未变时再次读取不增加设置版本', async () => {
  const m = setup({ listing: 'complete' })
  const args = { profile: 'fixture', groupOf: 'L1' }
  const a = await m.page<Account>('refresh_lists', args)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000)
  const b = await m.page<Account>('refresh_lists', args)
  expect(b.revision).toBe(a.revision)
  expect(m.calls.map(c => [c.cmd, c.params.resource_id])).toEqual([
    ['task sections list', 'L1'], ['task sections list', 'L1']
  ])
})

it('第二页超时后续读，设置轮询只查本机，未完成前不发布部分目录', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const args = { profile: 'fixture', revision: 0 }
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  m.catalog.get('fixture')![0]!.name = '新名称'
  let injected = false
  m.reply.after = async args => {
    if (injected || args.slice(0, 3).join(' ') !== directory) return
    injected = true
    m.limits.push({ cmd: directory, remaining: 1, error: new Error('ETIMEDOUT') })
  }
  expect(await m.page('refresh_lists', args)).toMatchObject({ discovering: true, lists: account().lists })
  expect(await m.page('refresh_lists', { ...args, poll: true })).toMatchObject({ discovering: true })
  expect(m.calls).toHaveLength(2)
  clock.mockReturnValue(now + 300000)
  m.advance(300000)
  await m.plugin.schedule('sync')
  const result = await m.page<Account>('refresh_lists', { ...args, poll: true })
  expect(result.lists[0]).toMatchObject({ name: '新名称', path: '/work/a' })
  expect(m.calls.filter(c => c.cmd === directory).map(c => c.params.page_token)).toEqual([undefined, '1', '1', '2'])
})

it('另一窗口已改变可见范围，旧目录轮询不能覆盖新版本', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const args = { profile: 'fixture', revision: 0 }
  await m.page('refresh_lists', args)
  const draft = account()
  draft.lists[1]!.hidden = true
  await m.page('save_settings', { draft })
  await expect(m.page('refresh_lists', { ...args, poll: true })).rejects.toThrow('其他窗口更新')
  await m.plugin.schedule('sync')
  expect((m.local.get('v4:account:fixture') as Account).lists[1]?.hidden).toBe(true)
})

const target = { profile: 'fixture', revision: 0 }
type Pending = Account & { discoveryId?: string; discovering?: boolean }

it('目录续读期间展开分组，分组结果先返回仍可保留草稿保存', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const draft = account()
  draft.prefs.guide = '尚未保存的指引'
  const catalog = await m.page<Pending>('refresh_lists', target)
  const groups = await m.page<Pending>('refresh_lists', { ...target, groupOf: 'L1' })
  expect(m.calls.filter(c => c.cmd === 'task sections list')).toHaveLength(1)
  expect(groups.discovering).toBeFalsy()
  await m.plugin.schedule('sync')
  const fresh = await m.page<Pending>('refresh_lists', { ...target, poll: true, discoveryId: catalog.discoveryId })
  expect(fresh.discovering).toBe(false)
  expect((await m.page<Account>('save_settings', { draft })).prefs.guide).toBe('尚未保存的指引')
})

it('分组续读期间手动更新目录，两个任务的结果和进度互不串用', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  m.catalog.get('fixture')![0]!.groups.push({ guid: 'G4', name: '四' }, { guid: 'G5', name: '五' })
  const group = await m.page<Pending>('refresh_lists', { ...target, groupOf: 'L1' })
  const catalog = await m.page<Pending>('refresh_lists', target)
  expect(m.calls.filter(c => c.cmd === directory)).toHaveLength(2)
  expect(group.discoveryId).not.toEqual(catalog.discoveryId)
  await m.plugin.schedule('sync')
  await m.plugin.schedule('sync')
  for (const [groupOf, discoveryId] of [['L1', group.discoveryId], [undefined, catalog.discoveryId]]) {
    const r = await m.page<Pending>('refresh_lists', { ...target, groupOf, discoveryId, poll: true })
    expect(r.discovering).toBe(false)
    expect(r.lists[0]!.groups).toHaveLength(3)
  }
})

it('目录续读被拒时轮询明确失败，未完成不能报告成功', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const { discoveryId } = await m.page<Pending>('refresh_lists', target)
  m.limits.push({ cmd: directory, remaining: 1, error: new Error('HTTP 403') })
  await m.plugin.schedule('sync')
  await expect(m.page('refresh_lists', { ...target, discoveryId, poll: true })).rejects.toThrow('权限')
  expect(m.local.get('v4:account:fixture')).toEqual(account())
})

it('单清单失权改变范围后目录续读从首页重建，不能只删除任务', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const { discoveryId } = await m.page<Pending>('refresh_lists', target)
  m.limits.push({ cmd: tasks, remaining: 1, error: new Error('HTTP 403') })
  await m.plugin.schedule('sync')
  expect(m.calls.filter(c => c.cmd === directory && !c.params.page_token)).toHaveLength(2)
  expect(await m.page('refresh_lists', { ...target, discoveryId, poll: true })).toMatchObject({ discovering: false, revision: 1 })
})

it('续读遇到跨页重复 ID 时自动从头重读，不能判作结束', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const { discoveryId } = await m.page<Pending>('refresh_lists', target)
  const list = m.catalog.get('fixture')![2]!
  list.guid = 'L1'
  await m.plugin.schedule('sync')
  expect(await m.page('refresh_lists', { ...target, discoveryId, poll: true })).toMatchObject({ discovering: true })
  list.guid = 'L3'
  clock.mockReturnValue(now + 300000)
  m.advance(300000)
  await m.plugin.schedule('sync')
  expect(await m.page('refresh_lists', { ...target, discoveryId, poll: true })).toMatchObject({ discovering: false, revision: 1 })
})

it('多次超时后手动刷新可立即续读，自动任务仍退避且连点不重复', async () => {
  const first = account()
  first.lists = first.lists.slice(0, 1)
  const m = setup({ first, listing: 'complete' })
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  m.limits.push({ cmd: tasks, remaining: 3, error: new Error('ETIMEDOUT') })
  for (let i = 0; i < 3; i++) {
    clock.mockReturnValue(now + i * 300000)
    m.advance(300000)
    await m.plugin.schedule('sync')
  }
  const prior = m.calls.length
  const board = await m.page<Board>('list', { client: true, snapshot: true })
  expect(board.sync).toMatchObject({ failures: 3, canRefresh: true })
  await m.plugin.schedule('sync')
  expect(m.calls.length).toBe(prior)
  await m.page('list', refresh)
  await m.page('list', refresh)
  expect(m.calls.length - prior).toBe(2)
})

it('旧轮询不能把后一次刷新结果当成自己的成功', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const { discoveryId } = await m.page<Pending>('refresh_lists', target)
  await m.plugin.schedule('sync')
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 3000)
  m.advance(3000)
  const next = await m.page<Pending>('refresh_lists', { ...target, revision: 1 })
  expect(next.discoveryId).not.toEqual(discoveryId)
  await expect(m.page('refresh_lists', { ...target, discoveryId, poll: true })).rejects.toThrow('替换')
})
