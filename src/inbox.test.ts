import { expect, it } from 'vitest'
import { CHILD, FIELD, OTHER, T, THIRD, account, home, makeTask, second, setup } from './test-setup.js'
import { groupedRows } from './page/board.js'
import type { Board, Family, IgnoreResult, InboxDetail } from './row.js'
import { linkKey } from './work.js'

const flags = 'v4:profile:fixture:ignored'
const done = Date.now()
const guid = (n: number) => '88888888-2222-4333-8444-' + String(n).padStart(12, '0')
const ignored = async (m: ReturnType<typeof setup>) => (await m.page<Board>('list', { mode: 'ignored' })).rows

it('点击子项只忽略它自己，整组操作跨过已忽略项，撤销不会恢复之前单独忽略的项', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  m.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  m.fixture().set(OTHER, makeTask({ parent: CHILD, where: [home, second] }))
  m.fixture().set(THIRD, makeTask({ parent: T, where: [], completedAt: done }))
  const one = await m.page('ignore', { task: CHILD })
  expect(one).toMatchObject({ tasks: [CHILD] })
  expect(m.calls.filter(c => c.cmd === 'task subtasks list')).toHaveLength(1)
  const group = await m.page<{ tasks: string[]; undo: string }>('ignore', { task: T })
  expect(group.tasks).toEqual([T, OTHER])
  expect(await ignored(m)).toMatchObject([
    { guid: CHILD, ignoreRoot: CHILD }, { guid: T, ignoreRoot: T }, { guid: OTHER, ignoreRoot: T, where: [home, second] }
  ])
  expect((await m.call('list_todos', { all: true })).tasks).toEqual([])
  await m.page('restore', group)
  expect((await ignored(m)).map(row => row.guid)).toEqual([CHILD])
  expect(m.fixture().get(THIRD)?.completedAt).toBe(done)
  expect(m.calls.every(c => !/patch|\+|POST/.test(c.cmd))).toBe(true)
})

it('本次整组撤销不碰单条恢复后再次忽略的标记，提升的子项仍不连带后代', async () => {
  const m = setup({ listing: 'complete' })
  m.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  const first = await m.page<{ tasks: string[]; undo: string }>('ignore', { task: T })
  await m.page('restore', { tasks: [CHILD], undo: first.undo })
  expect((await m.page<Board>('list')).rows).toMatchObject([{ guid: CHILD, parentIgnored: true }])
  m.fixture().set(OTHER, makeTask({ parent: CHILD }))
  expect(await m.page('ignore', { task: CHILD })).toMatchObject({ tasks: [CHILD] })
  expect(await m.page('restore', { ...first, receipt: true })).toEqual({ tasks: [T], skipped: 1 })
  expect(await ignored(m)).toMatchObject([{ guid: CHILD, ignoreRoot: CHILD }])
  expect((await m.call('list_todos', { all: true })).tasks.map((t: { id: string }) => t.id)).toContain(OTHER)
})

it('分页未结束、重复游标或冷却期间不写入部分结果', async () => {
  const m = setup({ listing: 'complete' })
  m.fixture().set(CHILD, makeTask({ parent: T }))
  m.reject.badPagination = true
  await expect(m.page('ignore', { task: T })).rejects.toThrow('分页')
  expect(m.local.get(flags)).toBeUndefined()
  m.reject.badPagination = false
  m.limits.push({ cmd: 'task subtasks list', remaining: 1, error: new Error('HTTP 429 Too Many Requests\nRetry-After: 180') })
  await expect(m.page('ignore', { task: T })).rejects.toThrow('429')
  expect(m.local.get(flags)).toBeUndefined()
})

it('即使父项计数为零也核对所有分页，隐藏和已完成项不暴露、未决和已有会话不写入', async () => {
  const first = account()
  first.lists[1]!.hidden = true
  const m = setup({ first, listing: 'complete', pageSize: 1 })
  m.inspect.detail = item => ({ ...item, subtask_count: 0 })
  m.fixture().set(CHILD, makeTask({ parent: T, where: [second], title: '不可见的合成内容' }))
  m.fixture().set(OTHER, makeTask({ parent: T, session: '合成｜c1' }))
  m.fixture().set(THIRD, makeTask({ parent: T, completedAt: done }))
  m.fixture().set(guid(1), makeTask({ parent: T, where: [second, home] }))
  m.fixture().set(guid(2), makeTask({ parent: T }))
  m.local.set('v4:profile:fixture:pending:' + guid(2), { id: 'c1', field: FIELD, title: '合成', path: '/test' })
  const result = await m.page('ignore', { task: T })
  expect(result).toMatchObject({ tasks: [T, guid(1)], kept: { 进行中: 1, 领取待核实: 1 } })
  expect(JSON.stringify(m.local.get(flags))).not.toContain('不可见的合成内容')
  expect(await ignored(m)).toMatchObject([{ guid: T }, { guid: guid(1), where: [home] }])
  await expect(m.page('ignore', { task: CHILD })).rejects.toThrow('不可见')
})

it('复核期间移出父项则整组取消，新增的本机关联和远端会话均保留', async () => {
  const m = setup({ listing: 'complete', pageSize: 50 })
  m.fixture().set(CHILD, makeTask({ parent: T }))
  m.fixture().set(OTHER, makeTask({ parent: T }))
  let scanned = false
  m.reply.after = async args => {
    if (args[1] !== 'subtasks' || scanned) return
    scanned = true
    m.fixture().get(CHILD)!.parent = null
  }
  await expect(m.page('ignore', { task: T })).rejects.toThrow('变化')
  expect(m.local.get(flags)).toBeUndefined()
  m.fixture().get(CHILD)!.parent = T
  m.reply.after = async args => {
    if (args[1] !== 'subtasks') return
    m.fixture().get(CHILD)!.session = '合成｜c1'
    m.local.set(linkKey('fixture', OTHER), { id: 'c2', stage: '进行中', updated: Date.now() })
  }
  expect(await m.page('ignore', { task: T })).toMatchObject({ tasks: [T], kept: { 进行中: 2 } })
})

it('跨批扫描直到读全才落标记，拒绝换范围续读，不把正文保存在进度中', async () => {
  const m = setup({ listing: 'complete', pageSize: 2 })
  for (let i = 0; i < 20; i++) m.fixture().set(guid(i), makeTask({ parent: T, description: '合成的私有正文' }))
  let reply = await m.page<IgnoreResult>('ignore', { task: T })
  expect(reply).toHaveProperty('nextBatch')
  expect(m.local.get(flags)).toBeUndefined()
  const key = 'v4:profile:fixture:ignore-scan:' + T
  expect(JSON.stringify(m.local.get(key))).not.toContain('合成的私有正文')
  m.local.set('v4:account:fixture', { ...account(), revision: 3 })
  await expect(m.page('ignore', { ...reply, task: T })).rejects.toThrow('过期')
  reply = await m.page<IgnoreResult>('ignore', { task: T })
  while ('nextBatch' in reply) {
    expect(m.local.get(flags)).toBeUndefined()
    reply = await m.page<IgnoreResult>('ignore', { ...reply, task: T })
  }
  expect(reply.tasks).toHaveLength(21)
  expect(new Set(reply.tasks).size).toBe(21)
  expect(m.calls.filter(c => c.cmd === 'task tasklists tasks')).toHaveLength(0)
})

it('旧版同批记录不猜层级，新记录按最新范围过滤并拒绝恢复隐藏项', async () => {
  const m = setup({ listing: 'complete' })
  m.fixture().set(OTHER, makeTask())
  const old = { undo: 'shared', title: '合成旧记录', url: null }
  m.local.set(flags, { [OTHER]: old, [THIRD]: old })
  m.fixture().set(CHILD, makeTask({ parent: T, where: [second] }))
  await m.page('ignore', { task: T })
  const families = new Map<string, Family>()
  expect(groupedRows(await ignored(m), 'ignored', families).map(item => item.guid)).toEqual([OTHER, THIRD, T])
  expect(families.get(T)?.rows).toMatchObject([{ guid: CHILD }])
  const first = account()
  first.revision++
  first.lists[1]!.hidden = true
  m.local.set('v4:account:fixture', first)
  expect((await ignored(m)).map(row => row.guid)).toEqual([OTHER, THIRD, T])
  await m.page('restore', { tasks: [CHILD, OTHER] })
  expect(m.local.get(flags)).toHaveProperty(CHILD)
  expect(m.local.get(flags)).not.toHaveProperty(OTHER)
})

it('预览只查主项和当前分支，子项缺正文不触发逐条读取，主任务评论独立分页', async () => {
  const m = setup({ listing: 'complete', task: { comments: ['合成评论甲', '合成评论乙'] } })
  m.fixture().set(CHILD, makeTask({ parent: T, description: '合成子项正文' }))
  m.fixture().set(OTHER, makeTask({ parent: T, description: '合成已有摘要' }))
  m.inspect.childSummary = row => row.guid === CHILD ? { ...row, description: undefined } : row
  const detail = await m.page<InboxDetail>('inbox_detail', { task: T, family: true })
  expect(detail).toMatchObject({ description: '第一行\n第二行', family: { total: 2 }, summaries: { [OTHER]: '合成已有摘要' } })
  expect(m.calls.map(c => c.cmd)).toEqual(['task tasks get', 'task subtasks list', 'task subtasks list'])
  expect(JSON.stringify(m.local.get('v4:profile:fixture:read-family:' + T))).not.toContain('合成已有摘要')
  expect(await m.page('inbox_detail', { task: CHILD, parent: T })).toMatchObject({ description: '合成子项正文' })
  expect(m.calls.at(-1)?.params.task_guid).toBe(CHILD)
  expect(await m.page('inbox_comments', { task: T })).toEqual(['合成评论甲', '合成评论乙'])
  expect(m.calls.filter(c => c.cmd.endsWith('/comments'))).toHaveLength(2)
})

it('隐藏父项不回读，独立可见的子项仍可预览，不向隐藏项发评论请求', async () => {
  const first = account()
  first.lists[1]!.hidden = true
  const m = setup({ first, listing: 'complete', task: { where: [second] } })
  m.fixture().set(CHILD, makeTask({ parent: T, where: [home] }))
  await m.page('inbox_detail', { task: CHILD, parent: T })
  expect(m.calls.map(c => c.params.task_guid)).toEqual([CHILD])
  await expect(m.page('inbox_comments', { task: T })).rejects.toThrow('不可见')
  expect(m.calls.some(c => c.cmd.endsWith('/comments'))).toBe(false)
})

it('忽略无独立清单的子项时，未忽略的孙项仍在页面和工具中可见', async () => {
  const m = setup({ listing: 'complete' })
  m.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  m.fixture().set(OTHER, makeTask({ parent: CHILD, where: [] }))
  await m.page('ignore', { task: CHILD })
  expect(new Set((await m.page<Board>('list')).rows.map(row => row.guid))).toEqual(new Set([T, OTHER]))
  expect((await m.call('list_todos', { all: true })).tasks).toContainEqual(expect.objectContaining({ id: OTHER, where: [home] }))
})

it('详情和评论在设置变化时不交付旧内容，忽略拒绝原档案下的迟到结果', async () => {
  for (const method of ['inbox_detail', 'inbox_comments', 'ignore']) {
    const m = setup({ listing: 'complete' })
    m.reply.after = async () => { m.local.set('v4:account:fixture', { ...account(), revision: 2 }) }
    await expect(m.page(method, { task: T })).rejects.toThrow(/已变化|更新/)
    expect(m.local.get(flags)).toBeUndefined()
  }
})

it.each([0, 3, 30])('40 条完整摘要中已有 %i 条忽略时，预览和忽略的请求仅限当前项', async count => {
  const m = setup({ listing: 'complete', pageSize: 50 })
  const records: Record<string, { title: string; url: null; undo: string }> = {}
  for (let i = 1; i < 40; i++) {
    m.fixture().set(guid(i), makeTask())
    if (i <= count) records[guid(i)] = { title: '合成已忽略项', url: null, undo: 'synthetic' }
  }
  m.local.set(flags, records)
  const start = performance.now()
  const result = await m.page<Board>('list')
  const listMs = performance.now() - start
  expect(result.rows).toHaveLength(40 - count)
  expect(m.calls.filter(c => c.cmd === 'task tasklists tasks')).toHaveLength(3)
  const before = m.calls.length
  const previewAt = performance.now()
  await m.page('inbox_detail', { task: T, family: true })
  const previewMs = performance.now() - previewAt
  expect(m.calls.slice(before).map(c => c.cmd)).toEqual(['task tasks get'])
  const ignoreAt = performance.now()
  await m.page('ignore', { task: T })
  const ignoreMs = performance.now() - ignoreAt
  expect(m.calls.slice(before + 1).map(c => c.cmd)).toEqual(['task tasks get', 'task subtasks list', 'task tasks get'])
  expect(m.calls.slice(before).every(c => c.params.task_guid === T)).toBe(true)
  console.info('合成 40 项', { count, listMs: Math.round(listMs), previewMs: Math.round(previewMs), ignoreMs: Math.round(ignoreMs) })
})

it('无独立清单的子项仅使用已验证的主项范围，读取说明时不再请求父项', async () => {
  const m = setup({ listing: 'complete' })
  m.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  await m.page('inbox_detail', { task: T, family: true })
  const before = m.calls.length
  expect(await m.page('inbox_detail', { task: CHILD, parent: T })).toMatchObject({ row: { location: home } })
  expect(m.calls.slice(before).map(call => call.params.task_guid)).toEqual([CHILD])
})

it('错误的父项标识不能让子项按整组忽略，详情缺少关联证据的后代保留', async () => {
  const m = setup({ listing: 'complete' })
  m.fixture().set(CHILD, makeTask({ parent: T }))
  m.inspect.detail = task => task.guid === CHILD ? { ...task, parent_task_guid: 'invalid' } : task
  await expect(m.page('ignore', { task: CHILD })).rejects.toThrow('变化')
  expect(m.local.get(flags)).toBeUndefined()
  m.inspect.detail = task => task.guid === CHILD ? { ...task, custom_fields: null } : task
  m.inspect.childSummary = row => ({ ...row, custom_fields: null })
  expect(await m.page('ignore', { task: T })).toMatchObject({ tasks: [T], kept: { 待核实: 1 } })
})

it('只忽略子项时无独立归属的孙项即时可见，恢复后补回缓存中缺失的子项', async () => {
  const m = setup({ listing: 'complete' })
  m.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  m.fixture().set(OTHER, makeTask({ parent: CHILD, where: [] }))
  await m.plugin.schedule('sync')
  const snapshot = () => m.page<Board>('list', { client: true, snapshot: true })
  const start = m.calls.length
  const receipt = await m.page<{ tasks: string[]; undo: string }>('ignore', { task: CHILD })
  expect(receipt.tasks).toEqual([CHILD])
  expect((await snapshot()).rows.map(row => row.guid).sort()).toEqual([T, OTHER].sort())
  expect((await m.page<Family>('family', { task: T, refresh: true })).rows).toEqual([])
  await m.page('restore', receipt)
  expect((await snapshot()).rows.map(row => row.guid)).toEqual([T])
  const branch = await m.page<Family>('family', { task: T, snapshot: true })
  expect(branch.rows.map(row => row.guid)).toEqual([CHILD])
  expect(branch.total).toBe(1)
  expect(m.calls.slice(start).filter(c => c.cmd === 'task tasklists tasks')).toHaveLength(0)
})
