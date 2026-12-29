import { expect, it } from 'vitest'
import { account, CHILD, FIELD, home, makeTask, second, setup, T } from './test-setup.js'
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

it('字段可见且详情省略未设置的值时直接领取，仍保留首次写入授权', async () => {
  const m = sparse()
  const row = await m.page<Row>('detail', { task: T })
  expect(row).toMatchObject({ stage: '待领取', verified: true })
  const plan = await m.preview()
  expect(plan).toMatchObject({ firstWrite: true })
  await expect(m.claim(plan, {confirm: false})).rejects.toThrow('确认')
  expect(m.plugin.calls.some(({ method }) => method === 'conversations.create')).toBe(false)
  expect(writes(m)).toHaveLength(0)
  const result = await m.claim(await m.preview())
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
  await expect(m.claim(plan)).rejects.toThrow()
  expect(writes(m)).toHaveLength(0)
  expect(m.plugin.calls.some(({ method }) => method === 'conversations.create')).toBe(false)
})

it('创建期间有其他持有者时停止关联', async () => {
  const m = sparse()
  m.reply.afterCreate = () => { m.fixture().get(T)!.session = '抢先领取｜c2' }
  await expect(m.claim(await m.preview())).rejects.toThrow()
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
  await expect(m.claim(await m.preview())).rejects.toThrow()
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

it('工具不能通过旧的确认参数跳过字段权限检查', async () => {
  const m = sparse()
  m.fields.delete('L1')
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
  const result = await m.claim(plan)
  m.detailFieldsOmitted.add(T)
  await expect(m.preview()).rejects.toThrow()
  expect(writes(m)).toHaveLength(1)
  expect(m.fixture().get(T)!.session).toContain(result.conversation)
})

it('多批同步 40 条可见字段未赋值任务，全部可领取且每清单只检查一次字段', async () => {
  const m = multiple(50)
  for (const [guid, task] of m.fixture()) {
    task.version = '4567'
    m.detailFieldsOmitted.add(guid)
  }
  let board = await m.page<Board>('list')
  for (let i = 0; i < 10 && board.nextBatch; i++) board = await m.page<Board>('list', { nextBatch: board.nextBatch })
  expect(board.partial).toBeFalsy()
  expect(board.rows).toHaveLength(40)
  expect(board.rows.every(r => r.stage === '待领取' && r.verified && r.groupKnown)).toBe(true)
  expect(m.calls.filter(c => c.cmd === 'task custom_fields list')).toHaveLength(1)
  expect(board.syncedAt).toBeTruthy()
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


it('会话工具、页面与详情同一口径，领取重试不重写', async () => {
  const m = sparse()
  expect(await m.call('list_todos', { all: true })).toMatchObject({ tasks: [{ stage: '待领取', session: null, sessionKnown: true }] })
  expect(await m.call('read_todo', { task: T })).toMatchObject({ stage: '待领取', session: null, sessionKnown: true })
  const args = { task: T, confirmed: true, confirm_field: true }
  await m.call('claim_todo', args)
  await m.call('claim_todo', args)
  expect(writes(m)).toHaveLength(1)
  expect(await m.page('list')).toMatchObject({ rows: [{ stage: '进行中', conversation: { id: 'c1' } }] })
})

it.each(['错误类型', '权限不足', '异常格式', '字段内容异常', '缺少版本'])('单条异常保留恢复入口，清单时间照常更新，不能领取：%s', async kind => {
  const m = sparse()
  if (kind === '错误类型') m.fields.get('L1')![0]!.type = 'number'
  if (kind === '权限不足') m.limits.push({ cmd: 'task custom_fields list', remaining: 10, error: new Error('403') })
  if (kind === '异常格式') m.inspect.detail = task => ({ ...task, custom_fields: null })
  if (kind === '字段内容异常') m.inspect.detail = task => ({ ...task, custom_fields: [{guid: FIELD}] })
  if (kind === '缺少版本') m.fixture().get(T)!.version = undefined
  const board = await m.page<Board>('list')
  expect(board.rows[0]).toMatchObject({ stage: '待核实', verified: false })
  expect(board.syncedAt).toEqual(expect.any(Number))
  await expect(m.preview()).rejects.toThrow()
  await expect(m.call('claim_todo', { task: T, confirmed: true, confirm_field: true })).rejects.toThrow()
  expect(writes(m)).toHaveLength(0)
})

it('稀疏任务与已关联任务共享清单，单条忽略不影响会话', async () => {
  const m = sparse()
  const other = '77777777-2222-4333-8444-000000000111'
  m.fixture().set(other, makeTask({ session: '原会话｜c2' }))
  m.chats.get('c2')!.state = 'waiting'
  const first = await m.page<Board>('list')
  expect(first.rows.find(r => r.guid === other)?.conversation).toMatchObject({ waiting: true, id: 'c2' })
  await m.page('ignore', { task: T })
  expect((await m.page<Board>('list')).rows.map(r => r.guid)).toEqual([other])
  expect(writes(m)).toHaveLength(0)
})

it('清单字段不在第一页也能识别，缓存不会因后来的单条读取失去领取入口', async () => {
  const m = sparse()
  m.fields.get('L1')!.reverse()
  const second = '77777777-2222-4333-8444-000000000121'
  m.fixture().set(second, makeTask({ version: '43' }))
  const rows = [{ stage: '待领取' }, { stage: '待领取' }]
  expect(await m.page('list')).toMatchObject({ rows })
  expect(m.calls.filter(c => c.cmd === 'task custom_fields list')).toHaveLength(2)
  await m.call('read_todo', { task: T })
  await m.call('read_todo', { task: second })
  const before = m.calls.length
  expect(await m.page('list', { snapshot: true })).toMatchObject({ rows })
  expect(m.calls).toHaveLength(before)
})

it('先前已领取、最新详情缺字段，保留会话入口且不允许忽略', async () => {
  const m = sparse()
  const result = await m.claim(await m.preview())
  m.detailFieldsOmitted.add(T)
  expect(await m.page('list', { refresh: true })).toMatchObject({ rows: [{ stage: '进行中', conversation: { id: result.conversation } }] })
  await expect(m.page('ignore', { task: T })).rejects.toThrow()
  expect(writes(m)).toHaveLength(1)
})

it('缓存中的已领取摘要不能被会话工具当成未领取', async () => {
  const m = sparse()
  m.inspect.summary = row => ({ ...row, custom_fields: [{ guid: FIELD, text_value: '外部会话｜c2' }] })
  expect(await m.call('list_todos', { all: true })).toMatchObject({ tasks: [{ stage: '进行中' }] })
  await expect(m.call('claim_todo', { task: T, confirmed: true, confirm_field: true })).rejects.toThrow()
  expect(writes(m)).toHaveLength(0)
})

it('字段列表限流保留重试时间，禁止领取，冷却恢复后可领取', async () => {
  const m = sparse()
  m.limits.push({ cmd: 'task custom_fields list', remaining: 1, error: new Error('HTTP 429 Too Many Requests\nRetry-After: 90') })
  expect(await m.page('list')).toMatchObject({ warning: { retryAt: expect.any(Number) }, rows: [{ stage: '待核实' }] })
  expect(writes(m)).toHaveLength(0)
  m.advance(91_000)
  expect(await m.page('list', { refresh: true })).toMatchObject({ rows: [{ stage: '待领取' }] })
})

it('只返回其他字段时也能识别未赋值会话，字段标识损坏则拒绝推断', async () => {
  const m = sparse()
  m.inspect.detail = row => ({ ...row, custom_fields: [{ guid: 'number', number_value: '3' }] })
  expect(await m.page('list')).toMatchObject({ rows: [{ stage: '待领取' }] })
  m.inspect.detail = row => ({ ...row, custom_fields: [{ text_value: '归属不明｜c2' }] })
  expect(await m.page('list', {refresh: true})).toMatchObject({ rows: [{ stage: '待核实' }] })
  await expect(m.preview()).rejects.toThrow()
})

it('释放后可重新领取，后续摘要若显示新会话则停止自动推断', async () => {
  const m = sparse()
  const select = { task: T, confirmed: true, confirm_field: true }
  await m.call('claim_todo', select)
  await m.call('release_todo', select)
  expect(await m.page('list')).toMatchObject({ rows: [{ stage: '待领取' }] })
  m.inspect.summary = row => ({ ...row, custom_fields: [{ guid: FIELD, text_value: '第二个会话｜c2' }] })
  await m.page('list', {refresh: true})
  await expect(m.preview()).rejects.toThrow()
  await expect(m.call('claim_todo', select)).rejects.toThrow()
  expect(writes(m)).toHaveLength(2)
})

it.each(['未配置', '未挂载'])('缺少字段只需设置一次，仍可本地忽略：%s', async kind => {
  const first = account()
  if (kind === '未配置') first.sessionField = ''
  const m = setup({ first, listing: 'section', task: { version: '101', field: false } })
  m.fields.delete('L1')
  expect(await m.page('list')).toMatchObject({ rows: [{ stage: '待领取', prepareField: true, verified: false }] })
  await m.page('ignore', { task: T, profile: 'fixture' })
  expect(writes(m)).toHaveLength(0)
})

it('省略值也能核实两次并明确续领，复用原会话', async () => {
  const m = sparse()
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('关联超时') })
  await expect(m.claim(await m.preview())).rejects.toThrow()
  const verify = { profile: 'fixture', task: T, verify: true }
  expect(await m.page('claim_status', verify)).toMatchObject({ conversation: 'new-1', resume: false })
  expect(await m.page('claim_status', verify)).toMatchObject({ resume: true })
  const plan = await m.preview()
  await expect(m.claim(plan)).rejects.toThrow()
  expect(await m.claim(plan, { retryBinding: true })).toMatchObject({ conversation: 'new-1' })
  expect(m.plugin.calls.filter(({method}) => method === 'conversations.create')).toHaveLength(1)
  expect(writes(m)).toHaveLength(2)
})

it('省略值时可以核对并放弃未成功的创建', async () => {
  const m = sparse()
  m.reject.createNotSent = true
  await expect(m.claim(await m.preview())).rejects.toThrow()
  const plan = await m.preview()
  await m.page('abandon_claim_creation', { task: T, attempt: plan.attempt, confirm: true })
  m.reject.createNotSent = false
  await m.claim(await m.preview())
  expect(writes(m)).toHaveLength(1)
})

it('无独立清单子项选择清单并确认后才加入并领取，忽略不改飞书', async () => {
  const m = sparse()
  m.fixture().set(CHILD, makeTask({ parent: T, where: [], version: '102' }))
  const args = { task: CHILD }
  expect(await m.page('detail', args)).toMatchObject({ stage: '待领取' })
  await m.page('ignore', args)
  await m.page('restore', { tasks: [CHILD] })
  expect(m.fixture().get(CHILD)?.where).toEqual([])
  expect(await m.preview(args)).toMatchObject({ path: null })
  const plan = await m.preview({ ...args, source: null, target: home })
  expect(m.fixture().get(CHILD)?.where).toEqual([])
  await m.claim(plan, args)
  expect(m.fixture().get(CHILD)?.where).toEqual([home])
  expect(writes(m)).toHaveLength(1)
})

it('多归属省略值时选择原清单，同清单领取保留其他归属', async () => {
  const m = sparse()
  m.fixture().get(T)!.where = [home, second]
  expect(await m.preview()).toMatchObject({ path: null })
  await m.claim(await m.preview({ source: home, target: home }))
  expect(m.fixture().get(T)?.where).toEqual([home, second])
})

it('省略值允许更换清单，目标字段缺失时禁止先移动', async () => {
  const m = sparse()
  const plan = await m.preview({ source: home, target: second })
  m.fields.delete('L2')
  await expect(m.claim(plan)).rejects.toThrow()
  expect(m.fixture().get(T)?.where).toEqual([home])
  m.fields.set('L2', m.fields.get('L1')!)
  await m.claim(plan)
  expect(m.fixture().get(T)?.where).toEqual([second])
})

it('工具超时先核对，明确授权后才在同一会话续领', async () => {
  const m = sparse()
  const args = { task: T, confirmed: true, confirm_field: true }
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('关联超时') })
  await expect(m.call('claim_todo', args)).rejects.toThrow()
  await expect(m.call('claim_todo', args)).rejects.toThrow('retry_binding')
  await expect(m.call('claim_todo', { ...args, retry_binding: true }, 'c2')).rejects.toThrow()
  expect(writes(m)).toHaveLength(1)
  await m.call('claim_todo', { ...args, retry_binding: true })
  await m.call('claim_todo', args)
  expect(writes(m)).toHaveLength(2)
})

it('忽略不使同版本未赋值详情失效，刷新仍强制核对', async () => {
  const m = sparse()
  m.fixture().set(CHILD, makeTask({ version: '202' }))
  await m.page('list')
  await m.page('ignore', { task: T })
  const count = () => m.calls.filter(c => c.cmd === 'task tasks get').length
  const before = count()
  expect(await m.page('list')).toMatchObject({ rows: [{ guid: CHILD, stage: '待领取' }] })
  expect(count()).toBe(before)
  await m.page('list', { refresh: true })
  expect(count()).toBeGreaterThan(before)
})

it.each(['本机', '外部'])('%s旧会话仅在新版任务、人工确认及两次复读后清除', async kind => {
  const m = sparse()
  const task = m.fixture().get(T)!
  if (kind === '本机') await m.claim(await m.preview())
  else task.session = '其他｜c1'
  await m.page('detail', { task: T })
  task.session = ''
  expect(await m.page('detail', { task: T })).not.toHaveProperty('release')
  task.version = '103'
  const row = await m.page<Row>('detail', { task: T })
  expect(row.release).toMatchObject({ version: '103' })
  const args = { task: T, ...row.release }
  await expect(m.page('confirm_released', args)).rejects.toThrow()
  const before = writes(m).length
  await m.page('confirm_released', { ...args, confirm: true })
  expect(writes(m)).toHaveLength(before)
  expect(await m.page('detail', { task: T })).toMatchObject({ stage: '待领取', verified: true })
})

it('确认旧关联时，第二次读取出现其他会话立即停止', async () => {
  const m = sparse()
  const task = m.fixture().get(T)!
  task.session = '其他｜c1'
  await m.page('detail', { task: T })
  task.session = ''
  task.version = '102'
  let n = 0
  m.inspect.detail = raw => {
    if (++n === 1) delete raw.custom_fields
    else raw.custom_fields = [{ guid: FIELD, text_value: '其他｜c2' }]
    return raw
  }
  await expect(m.page('confirm_released', { task: T, holder: 'c1', version: '102', confirm: true })).rejects.toThrow('变化')
  expect(n).toBe(2)
  expect(writes(m)).toHaveLength(0)
})

it('会话读取子项补齐省略的摘要，已领取和可领取与页面一致', async () => {
  const m = sparse()
  m.fixture().set(CHILD, makeTask({ parent: T, version: '101', session: '旧会话｜c1' }))
  expect(await m.call('read_todo', { task: T })).toMatchObject({ family: { tasks: [{ stage: '进行中', conversation: 'c1' }] } })
})

it.each(['换版本', '撤权限', '抢先领取'])('省略值的写入超时恢复仍拦截%s', async kind => {
  const m = sparse()
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('关联超时') })
  await expect(m.claim(await m.preview())).rejects.toThrow()
  const verify = { task: T, verify: true }
  await m.page('claim_status', verify)
  await m.page('claim_status', verify)
  const plan = await m.preview()
  if (kind === '换版本') m.fixture().get(T)!.version = '105'
  if (kind === '撤权限') m.fields.delete('L1')
  if (kind === '抢先领取') m.fixture().get(T)!.session = '其他｜c2'
  await expect(m.claim(plan, { retryBinding: true })).rejects.toThrow()
  expect(writes(m)).toHaveLength(1)
  expect(m.plugin.calls.filter(c => c.method === 'conversations.create')).toHaveLength(1)
})

it('超时编辑后重新累计同版本的核实次数，原预览失效', async () => {
  const m = sparse()
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('关联超时') })
  await expect(m.claim(await m.preview())).rejects.toThrow()
  const verify = { task: T, verify: true }
  await m.page('claim_status', verify)
  await m.page('claim_status', verify)
  const old = await m.preview()
  m.fixture().get(T)!.version = '102'
  await expect(m.claim(old, { retryBinding: true })).rejects.toThrow()
  expect(await m.page('claim_status', verify)).not.toMatchObject({ resume: true })
  m.fixture().get(T)!.version = '103'
  expect(await m.page('claim_status', verify)).not.toMatchObject({ resume: true })
  expect(await m.page('claim_status', verify)).toMatchObject({ resume: true })
  const plan = await m.preview()
  expect(writes(m)).toHaveLength(1)
  await m.claim(plan, { retryBinding: true })
  expect(m.plugin.calls.filter(c => c.method === 'conversations.create')).toHaveLength(1)
  expect(writes(m)).toHaveLength(2)
})

it('创建超时编辑后仍能核对并放弃空记录', async () => {
  const m = sparse()
  m.reject.createNotSent = true
  await expect(m.claim(await m.preview())).rejects.toThrow()
  m.fixture().get(T)!.version = '102'
  const plan = await m.preview()
  await m.page('abandon_claim_creation', { task: T, attempt: plan.attempt, confirm: true })
  expect(writes(m)).toHaveLength(0)
})

it.each(['隐藏', '失效', '拒绝访问'])('其他清单%s时仍可在可读清单领取，不更改其他归属', async kind => {
  const first = account()
  if (kind === '隐藏') first.lists[0]!.hidden = true
  if (kind === '失效') first.lists[0]!.missing = true
  const m = setup({ first, listing: 'section', task: { version: '101', where: [home, second], field: false } })
  if (kind === '拒绝访问') m.limits.push({ cmd: 'task custom_fields list', remaining: 1, error: new Error('403') })
  expect(await m.page('detail', { task: T })).toMatchObject({ stage: '待领取' })
  if (kind === '拒绝访问') m.limits.push({ cmd: 'task custom_fields list', remaining: 1, error: new Error('403') })
  const plan = await m.preview({ source: second, target: second })
  if (kind !== '拒绝访问') expect(plan.original).toEqual([second])
  m.fixture().get(T)!.field = true
  m.inspect.detail = task => { if (!task.custom_fields[0]?.text_value) delete task.custom_fields; return task }
  if (kind === '拒绝访问') {
    m.reply.after = async args => {
      if (args[1] === 'custom_fields' && args.some(arg => arg.includes('L1'))) throw new Error('403')
    }
  }
  await m.claim(plan)
  expect(m.fixture().get(T)?.where).toEqual([home, second])
  expect(writes(m)).toHaveLength(1)
})

it('部分子项补读接近预算时保留正文和已核实状态，标明结果不完整', async () => {
  const m = setup({ listing: 'section', pageSize: 50 })
  for (let i = 0; i < 12; i++) m.fixture().set('77777777-2222-4333-8444-' + String(i).padStart(12, '0'),
    makeTask({ parent: T, version: '102', session: '已有｜c1' }))
  let n = 0
  m.inspect.beforeGet = guid => { if (guid !== T && ++n === 3) m.advance(55_000) }
  const data = await m.call('read_todo', { task: T })
  expect(data).toMatchObject({ description: '第一行\n第二行', stage: '待领取', family: { complete: false, total: 12, warning: expect.any(String) } })
  expect(data.family.tasks).toContainEqual(expect.objectContaining({ conversation: 'c1', stage: '进行中' }))
})

it('忽略后仅保留同一可见范围，隐藏清单后拒绝旧快照', async () => {
  const m = sparse()
  const { visibility } = await m.page<Board>('list')
  expect(visibility).toBeTruthy()
  await m.page('ignore', { task: T })
  const request = { snapshot: true, retainVisibility: visibility }
  expect(await m.page('list', request)).toMatchObject({ rows: [], visibility, syncedAt: expect.any(Number) })
  const updated = account()
  updated.lists[0]!.hidden = true
  updated.revision++
  m.local.set('v4:account:fixture', updated)
  await expect(m.page('list', request)).rejects.toThrow('范围已变化')
})

it('工具续领遇到编辑后的新版本，必须重新核实并确认', async () => {
  const m = sparse()
  const args = { task: T, confirmed: true, confirm_field: true }
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('关联超时') })
  await expect(m.call('claim_todo', args)).rejects.toThrow()
  await expect(m.call('claim_todo', args)).rejects.toThrow('retry_binding')
  m.fixture().get(T)!.version = '103'
  await expect(m.call('claim_todo', { ...args, retry_binding: true })).rejects.toThrow('retry_binding')
  expect(writes(m)).toHaveLength(1)
  await m.call('claim_todo', { ...args, retry_binding: true })
  expect(writes(m)).toHaveLength(2)
})

it.each(['负责人', '清单', '版本回退'])('关联超时后更换%s，不得重用核实记录', async kind => {
  const m = sparse()
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('关联超时') })
  await expect(m.claim(await m.preview())).rejects.toThrow()
  const task = m.fixture().get(T)!
  task.version = kind === '版本回退' ? '100' : '102'
  if (kind === '负责人') task.assignees = ['other']
  if (kind === '清单') task.where = [second]
  for (let i = 0; i < 2; i++) expect(await m.page('claim_status', { task: T, verify: true })).not.toMatchObject({ resume: true })
  await expect(m.preview()).rejects.toThrow()
  expect(writes(m)).toHaveLength(1)
})

it.each(['明确无人', '未返回'])('负责人%s时区分已知空数组和缺失数据', async kind => {
  const m = sparse()
  m.fixture().get(T)!.assignees = []
  if (kind === '未返回') m.inspect.detail = raw => { delete raw.members; delete raw.custom_fields; return raw }
  const detail = await m.page<Row>('detail', { task: T })
  expect(detail.stage).toBe(kind === '明确无人' ? '待领取' : '待核实')
  if (kind === '未返回') await expect(m.preview()).rejects.toThrow()
  expect(writes(m)).toHaveLength(0)
})
