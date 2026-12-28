import { expect, it } from 'vitest'
import { FIELD, makeTask, setup, T } from './test-setup.js'
import type { Board, Row } from './row.js'
import { linkKey } from './work.js'

function sparse() {
  const made = setup({ listing: 'section', task: { version: '101' } })
  made.inspect.detail = (task) => {
    if (!task.custom_fields[0]?.text_value) delete task.custom_fields
    return task
  }
  return made
}
const writes = (m: ReturnType<typeof setup>) => m.calls.filter(({ cmd }) => cmd === 'task tasks patch')

it('详情省略整个字段数组时提供核对入口，确认后才允许原地领取', async () => {
  const m = sparse()
  const row = await m.page<Row>('detail', { task: T })
  expect(row).toMatchObject({ stage: '待核实', verified: false, reviewClaim: true })
  const plan = await m.preview()
  expect(plan).toMatchObject({ reviewClaim: true })
  await expect(m.claim(plan)).rejects.toThrow('确认')
  expect(m.plugin.calls.some(({ method }) => method === 'conversations.create')).toBe(false)
  expect(writes(m)).toHaveLength(0)
  const result = await m.claim(await m.preview(), { confirmEmpty: true })
  expect(result.conversation).toBeTruthy()
  expect(writes(m)).toHaveLength(1)
  expect(await m.page('detail', { task: T })).toMatchObject({ stage: '进行中', verified: true })
})

it.each(['removed', 'denied', 'bound', 'version', 'malformed', 'local', 'unknown', 'move'])('不确定时不创建会话、不写入 %s', async (scenario) => {
  const m = sparse()
  const plan = await m.preview()
  if (scenario === 'removed') m.fields.delete('L1')
  if (scenario === 'denied') m.limits.push({ cmd: 'task custom_fields list', remaining: 1, error: new Error('403') })
  if (scenario === 'bound') m.fixture().get(T)!.session = '其他｜c1'
  if (scenario === 'version') m.fixture().get(T)!.version = '102'
  if (scenario === 'malformed') m.inspect.detail = (task) => ({ ...task, custom_fields: null })
  if (scenario === 'local') m.local.set(linkKey('fixture', T), { id: 'c2', stage: '进行中', updated: Date.now() })
  if (scenario === 'unknown') m.fixture().get(T)!.version = undefined
  if (scenario === 'move') m.fixture().get(T)!.where = [{ list: 'L2', group: 'G2' }]
  await expect(m.claim(plan, { confirmEmpty: true })).rejects.toThrow()
  expect(writes(m)).toHaveLength(0)
  expect(m.plugin.calls.some(({ method }) => method === 'conversations.create')).toBe(false)
})

it('创建期间有其他持有者时停止关联', async () => {
  const m = sparse()
  m.reply.afterCreate = () => { m.fixture().get(T)!.session = '抢先领取｜c2' }
  await expect(m.claim(await m.preview(), { confirmEmpty: true })).rejects.toThrow()
  expect(writes(m)).toHaveLength(0)
})

function multiple(pageSize: number) {
  const m = setup({ listing: 'section', pageSize })
  for (let i = 1; i < 40; i++) m.fixture().set('77777777-2222-4333-8444-' + String(i).padStart(12, '0'), makeTask())
  return m
}
it.each([1, 50])('多轮补齐 40 条，不重读清单和已核实的详情，每页 %i 条', async (pageSize) => {
  const m = multiple(pageSize)
  let board = await m.page<Board>('list')
  expect(board.partial).toBe(true)
  let rounds = 1
  while (board.nextBatch && rounds++ < 12) board = await m.page<Board>('list', { nextBatch: board.nextBatch })
  expect(board.nextBatch).toBeUndefined()
  expect(board.partial).toBeFalsy()
  expect(board.rows).toHaveLength(40)
  expect(board.rows.every((r) => r.verified)).toBe(true)
  expect(m.calls.filter(c => c.cmd === 'task tasks get')).toHaveLength(40)
  expect(m.calls.filter(c => c.cmd === 'task tasklists tasks')).toHaveLength(Math.ceil(40 / pageSize) + 2)
})

it('清单范围变化，拒绝旧续读', async () => {
  const m = multiple(50)
  const first = await m.page<Board>('list')
  expect(first.nextBatch).toBeTruthy()
  const a = m.local.get('v4:account:fixture') as import('./row.js').Account
  a.revision++
  a.lists[0]!.hidden = true
  m.local.set('v4:account:fixture', a)
  const count = m.calls.length
  await expect(m.page('list', { nextBatch: first.nextBatch })).rejects.toThrow(/变化|过期/)
  expect(m.calls).toHaveLength(count)
})

it('汇总已经发现会话时，即使详情省略字段也不得允许再次领取', async () => {
  const m = sparse()
  m.inspect.summary = (raw) => ({ ...raw, custom_fields: [{ guid: FIELD, text_value: '原会话｜c1' }] })
  await m.page('list')
  await expect(m.preview()).rejects.toThrow()
  expect(writes(m)).toHaveLength(0)
})

it('关联写入回执不明时不因省略字段而重放', async () => {
  const m = sparse()
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('关联超时') })
  await expect(m.claim(await m.preview(), { confirmEmpty: true })).rejects.toThrow()
  await expect(m.preview()).rejects.toThrow()
  expect(writes(m)).toHaveLength(1)
})

it('手动刷新续读期间保留较新的单条结果，重复请求不重复拉取', async () => {
  const m = multiple(50)
  const first = await m.page<Board>('list', { refresh: true })
  const target = first.rows.find(row => !row.verified)!.guid
  m.fixture().get(target)!.session = '已领取｜c2'
  await m.page('detail', { task: target })
  const args = { nextBatch: first.nextBatch }
  const next = await m.page<Board>('list', args)
  const n = m.calls.length
  expect((await m.page<Board>('list', args)).nextBatch).toBe(next.nextBatch)
  expect(m.calls).toHaveLength(n)
  let final = next
  for (let i = 0; i < 10 && final.nextBatch; i++) final = await m.page<Board>('list', { nextBatch: final.nextBatch })
  expect(final.rows.find(r => r.guid === target)).toMatchObject({ stage: '进行中', claimOwner: 'c2' })
  expect(m.calls.filter(c => c.cmd === 'task sections list')).toHaveLength(3)
  expect(m.calls.filter(c => c.cmd === 'task tasks get')).toHaveLength(40)
})

it('续读限流保留前批，停止自动重试', async () => {
  const m = multiple(50)
  const first = await m.page<Board>('list')
  m.limits.push({ cmd: 'task tasks get', remaining: 1, error: new Error('HTTP 429 Too Many Requests\nRetry-After: 45') })
  const stopped = await m.page<Board>('list', { nextBatch: first.nextBatch })
  expect(stopped.warning?.retryAt).toBeTruthy()
  expect(stopped.nextBatch).toBeUndefined()
  expect(stopped.rows.filter(r => r.verified).length).toBeGreaterThanOrEqual(first.rows.filter(r => r.verified).length)
})

it('读取时限只提示同步影响和恢复入口，避免误导用户继续批量写入', async () => {
  const m = setup({ listing: 'complete' })
  await m.page('list')
  m.limits.push({ cmd: 'task tasklists tasks', remaining: 1, error: new Error('本次操作接近插件时限，请继续处理剩余任务') })
  const result = await m.page<Board>('list', { refresh: true })
  expect(result.stale?.message).toContain('列表同步超时')
  expect(result.stale?.message).not.toContain('继续处理剩余任务')
  expect(result.rows).toHaveLength(1)
})

it('未核对的任务不能由工具直接代为确认', async () => {
  const m = sparse()
  await expect(m.call('claim_todo', { task: T, confirmed: true, confirm_field: true, confirmEmpty: true })).rejects.toThrow()
  expect(writes(m)).toHaveLength(0)
})

it('续读数据不含正文、成员和无关自定义字段，结束后回收', async () => {
  const m = multiple(50)
  m.inspect.summary = row => ({ ...row, description: '合成正文独占值', members: [{ id: '合成人员独占值' }],
    custom_fields: [{ guid: '无关字段', text_value: '不可留存' }] })
  let board = await m.page<Board>('list')
  const key = 'v4:profile:fixture:list-batch:open'
  expect(m.local.get(key)).toBeDefined()
  expect(JSON.stringify(m.local.get(key))).not.toMatch(/合成正文独占值|合成人员独占值|无关字段|不可留存/)
  for (let i = 0; i < 10 && board.nextBatch; i++) board = await m.page<Board>('list', { nextBatch: board.nextBatch })
  expect(m.local.get(key)).toBeUndefined()
})

it('之前成功的会话在省略字段时不被覆盖', async () => {
  const m = sparse()
  const plan = await m.preview()
  const result = await m.claim(plan, {confirmEmpty: true})
  m.detailFieldsOmitted.add(T)
  await expect(m.preview()).rejects.toThrow()
  expect(writes(m)).toHaveLength(1)
  expect(m.fixture().get(T)!.session).toContain(result.conversation)
})

it('实际省略字段的多批列表保留逐条核实入口，不把任务标记为无人领取', async () => {
  const m = multiple(50)
  for (const [guid, task] of m.fixture()) {
    task.version = '4567'
    m.detailFieldsOmitted.add(guid)
  }
  let board = await m.page<Board>('list')
  for (let i = 0; i < 10 && board.nextBatch; i++) board = await m.page<Board>('list', { nextBatch: board.nextBatch })
  expect(board.partial).toBeFalsy()
  expect(board.rows).toHaveLength(40)
  expect(board.rows.every(r => r.stage === '待核实' && !r.verified && r.reviewClaim && r.groupKnown)).toBe(true)
  expect(m.calls.filter(c => c.cmd === 'task tasks get')).toHaveLength(40)
  expect(writes(m)).toHaveLength(0)
})

it('页数与任务数均不多但读取耗时接近时限时也分批', async () => {
  const m = setup({ listing: 'section' })
  let shifted = false
  const originalNow = Date.now
  m.reply.after = async (args) => {
    if (!shifted && args[1] === 'tasklists') {
      shifted = true
      Date.now = () => originalNow() + 15_000
    }
  }
  let first: Board
  try { first = await m.page<Board>('list') }
  finally { Date.now = originalNow }
  expect(first.nextBatch).toBeTruthy()
  expect(first.partial).toBe(true)
  const final = await m.page<Board>('list', { nextBatch: first.nextBatch })
  expect(final.rows[0]?.verified).toBe(true)
  expect(final.nextBatch).toBeUndefined()
})
