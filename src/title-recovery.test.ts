import { expect, it, vi } from 'vitest'
import { account, setup, T, OTHER, makeTask } from './test-setup.js'
import { scope } from './config.js'
import { conversationKey } from './work.js'
import type { Board } from './row.js'

const selected = { task: T, confirmed: true }
const prefix = scope('fixture')
async function claimed() {
  const first = account()
  first.prefs.prefix = true
  const m = setup({ first, listing: 'complete', task: { version: '100' } })
  m.chats.get('c1')!.title = '测试任务'
  await m.call('claim_todo', { ...selected, confirm_field: true })
  return m
}
type Fixture = Awaited<ReturnType<typeof claimed>>
const writes = (m: Fixture) => m.calls.filter(c => c.cmd === 'task tasks patch').length
const finishOutside = (m: Fixture) => Object.assign(m.fixture().get(T)!, { completedAt: Date.now() - 5_000, version: '101' })
const sync = (m: Fixture) => m.plugin.schedule('sync')

it('完成成功但清单读取失败，后台只补标题，重复唤醒不重复写', async () => {
  const m = await claimed()
  await m.call('submit_todo', { ...selected, summary: '已交付' })
  m.limits.push({ cmd: 'task tasklists list', remaining: 1, error: new Error('Failed to list tasklist') })
  const result = await m.call('finish_todo', selected)
  expect(result.titleProblem).toBeUndefined()
  expect(m.calls.filter(c => c.cmd === 'task tasklists list')).toHaveLength(0)
  const count = writes(m)
  expect(m.chats.get('c1')!.title).toBe('[已完成] 测试任务')
  await sync(m)
  expect(m.chats.get('c1')!.title).toBe('[已完成] 测试任务')
  const reads = m.calls.length
  await sync(m)
  expect(m.calls.length).toBe(reads)
  expect(writes(m)).toBe(count)
  expect(m.local.get(prefix + 'title-notice:c1')).toBeUndefined()
})

it('页面领取后临时改名失败不影响领取回执，后台恢复时不重复关联', async () => {
  const first = account()
  first.prefs.prefix = true
  const m = setup({ first, listing: 'complete' })
  m.reject.titleAfterCreate = '自拟主题'
  m.reject.rename = true
  const won = await m.claim(await m.preview())
  expect(won.problem).toBeNull()
  expect(won.feedback?.message).not.toContain('改名')
  expect(m.local.get(prefix + 'title-notice:' + won.conversation)).toContain('改名失败')
  m.reject.rename = false
  await sync(m)
  expect(m.chats.get(won.conversation)?.title).toBe('[进行中] 自拟主题')
  expect(writes(m)).toBe(1)
})

it('外部完成后保留手改标题，后台重试宿主拒绝，不依赖打开页面', async () => {
  const m = await claimed()
  m.chats.get('c1')!.title = '[进行中] 手改正文'
  finishOutside(m)
  m.reject.rename = true
  await sync(m)
  const done = await m.page<Board>('list', { mode: 'done', client: true, snapshot: true })
  expect(done.rows[0]!.titleNotice).toBeUndefined()
  expect(m.local.get(prefix + 'title-notice:c1')).toContain('改名失败')
  m.reject.rename = false
  const before = scans(m)
  await sync(m)
  expect(scans(m)).toBe(before)
  await later(m, 910_000)
  expect(m.chats.get('c1')!.title).toBe('[已完成] 手改正文')
  const after = await m.page<Board>('list', { mode: 'done', client: true, snapshot: true, ifVersion: done.dataVersion })
  expect(after.rows[0]!.titleNotice).toBeUndefined()
})

it('外部完成后核实同会话的其他任务，避免部分完成误标', async () => {
  const m = await claimed()
  finishOutside(m)
  m.fixture().set(OTHER, makeTask({ session: '额外关联｜c1' }))
  await sync(m)
  expect(m.chats.get('c1')!.title).toBe('[进行中 1/2] 测试任务')
})

async function continued() {
  const m = await claimed()
  m.chats.get('c1')!.archived = true
  m.chats.get('c2')!.title = m.chats.get('c1')!.title
  finishOutside(m)
  return m
}
const preview = (m: Fixture) => m.call('resume_todo', { task: T }, 'c2')
const accept = (m: Fixture, token: string, id = 'c2') => m.call('resume_todo', { ...selected, token }, id)

it('归档原会话，续接会话明确确认后接手，保留已完成状态', async () => {
  const m = await continued()
  await sync(m)
  const before = writes(m)
  const plan = await preview(m)
  expect(plan).toMatchObject({ from: { id: 'c1' }, to: { id: 'c2' }, token: expect.any(String) })
  expect(m.chats.get('c2')!.title).toBe('[进行中] 测试任务')
  expect(writes(m)).toBe(before)
  await expect(m.call('resume_todo', { task: T, token: plan.token }, 'c2')).rejects.toThrow()
  expect(await accept(m, plan.token)).toMatchObject({ conversation: 'c2', stage: '已完成' })
  expect(m.chats.get('c2')!.title).toBe('[已完成] 测试任务')
  expect(m.fixture().get(T)!.session).toContain('｜c2')
  expect(m.local.get(prefix + 'link:' + T)).toMatchObject({ id: 'c2', stage: '已完成' })
  await expect(accept(m, plan.token)).rejects.toThrow()
  expect(writes(m)).toBe(before + 1)
})

it.each(['任务版本','负责人','会话','原会话恢复','目标标题','档案'])('确认后发现%s变化，不换绑', async kind => {
  const m = await continued()
  const plan = await preview(m)
  const before = writes(m)
  const task = m.fixture().get(T)!
  if (kind === '任务版本') task.version = '102'
  if (kind === '负责人') task.assignees = ['other']
  if (kind === '会话') task.session = '其他｜other'
  if (kind === '原会话恢复') m.chats.get('c1')!.archived = false
  if (kind === '目标标题') m.chats.get('c2')!.title = '新标题'
  if (kind === '档案') m.local.set(conversationKey('c2'), { profile: 'other' })
  const expected = kind === '档案' ? /账号|档案|设置/ : kind === '会话' ? /项目归属/ :
    kind === '原会话恢复' ? /已归档/ : /预览已变化/
  await expect(accept(m, plan.token)).rejects.toThrow(expected)
  expect(writes(m)).toBe(before)
})

it('原会话仍活跃，禁止预览换绑', async () => {
  const m = await claimed()
  await expect(preview(m)).rejects.toThrow('已归档')
})

it('首次写入已成功但回执丢失，核实后只补本地记录', async () => {
  const m = await continued()
  const plan = await preview(m)
  const before = writes(m)
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, afterWrite: true, error: new Error('timeout') })
  await expect(accept(m, plan.token)).rejects.toThrow('timeout')
  expect(m.fixture().get(T)?.session).toContain('｜c2')
  expect(await accept(m, plan.token)).toMatchObject({ conversation: 'c2', stage: '已完成' })
  expect(m.chats.get('c2')!.title).toBe('[已完成] 测试任务')
  expect(writes(m)).toBe(before + 1)
})

it('续接超时未落库时旧确认不可重复提交，两次复核后才有新预览', async () => {
  const m = await continued()
  const plan = await preview(m)
  const before = writes(m)
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('timeout') })
  await expect(accept(m, plan.token)).rejects.toThrow('timeout')
  await expect(accept(m, plan.token)).rejects.toThrow('未重复写入')
  await expect(preview(m)).rejects.toThrow('5 秒')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
  try {
    const next = await preview(m)
    expect(next.token).not.toBe(plan.token)
    expect(writes(m)).toBe(before + 1)
    await accept(m, next.token)
    expect(writes(m)).toBe(before + 2)
  } finally { clock.mockRestore() }
})

it('后台标题核验限流后保留提示，不占用冷却期，不重复完成', async () => {
  const m = await claimed()
  await sync(m)
  finishOutside(m)
  m.local.set(prefix + 'title-notice:c1', '后台核对')
  const before = writes(m)
  m.limits.push({ cmd: 'task tasks get', remaining: 1, error: new Error('HTTP 429 Too Many Requests\nRetry-After: 600') })
  await sync(m)
  expect(m.local.get(prefix + 'title-notice:c1')).toBeTruthy()
  const count = m.calls.length
  await sync(m)
  expect(m.calls.length).toBe(count)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 620_000)
  try {
    m.advance(620_000)
    await sync(m)
    expect(m.chats.get('c1')!.title).toBe('[已完成] 测试任务')
    expect(writes(m)).toBe(before)
  } finally { clock.mockRestore() }
})

it('关闭进度前缀后，即使有旧提示也不补改', async () => {
  const m = await claimed()
  const first = account()
  first.prefs.prefix = false
  m.local.set('v4:account:fixture', first)
  m.local.set(prefix + 'title-notice:c1', '尚未确认')
  finishOutside(m)
  await sync(m)
  expect(m.chats.get('c1')!.title).toBe('[进行中] 测试任务')
  expect(m.calls.some(c => c.cmd === 'task tasklists list')).toBe(false)
})

it('后台核验途中切换档案，不回写旧会话', async () => {
  const m = await claimed()
  finishOutside(m)
  m.reply.after = async args => {
    if (args.slice(0, 3).join(' ') === 'task tasks get') m.local.set('v4:active', 'other')
  }
  await sync(m)
  expect(m.local.get('v4:active')).toBe('other')
  expect(m.chats.get('c1')!.title).toBe('[进行中] 测试任务')
})

it('续接保留待验收记录，不改变同一原会话中的其他任务', async () => {
  const m = await claimed()
  m.fixture().set(OTHER, makeTask({ title: '第二条' }))
  await m.call('claim_todo', { ...selected, task: OTHER })
  await m.call('submit_todo', { ...selected, summary: '交付记录' })
  m.chats.get('c1')!.archived = true
  m.chats.get('c2')!.title = '自定义续接主题'
  const original = m.fixture().get(OTHER)!.session
  const plan = await preview(m)
  await accept(m, plan.token)
  expect(m.fixture().get(OTHER)!.session).toBe(original)
  expect(m.local.get(prefix + 'link:' + T)).toMatchObject({ id: 'c2', stage: '待验收', summary: '交付记录' })
  expect(m.chats.get('c2')!.title).toBe('[待验收] 自定义续接主题')
})

it('过期预览和非原项目会话不能接续', async () => {
  const m = await continued()
  const plan = await preview(m)
  const before = writes(m)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000)
  try { await expect(accept(m, plan.token)).rejects.toThrow('过期') } finally { clock.mockRestore() }
  m.chats.get('c2')!.projects = ['/other']
  await expect(preview(m)).rejects.toThrow('项目归属')
  expect(writes(m)).toBe(before)
})

it('同一档案多个会话在一轮中共享关联核验', async () => {
  const m = await claimed()
  m.fixture().set(OTHER, makeTask({ title: '另一个任务' }))
  await m.call('claim_todo', { ...selected, task: OTHER }, 'c2')
  await sync(m)
  finishOutside(m)
  m.fixture().get(OTHER)!.completedAt = Date.now() - 1000
  // Isolate title recovery from the detail requests of the periodic board sync.
  m.local.set(prefix + 'title-notice:c1', '待核对')
  m.local.set(prefix + 'title-notice:c2', '待核对')
  const before = m.calls.length
  await sync(m)
  expect(m.chats.get('c1')!.title).toMatch(/^\[已完成\]/)
  expect(m.chats.get('c2')!.title).toMatch(/^\[已完成\]/)
  expect(m.calls.slice(before).filter(c => c.cmd === 'task tasklists list')).toHaveLength(0)
  expect(m.calls.slice(before).filter(c => c.cmd === 'task tasks get')).toHaveLength(2)
})

const scans = (m: Fixture) => m.calls.filter(c => c.cmd === 'task tasks get').length
async function later(m: Fixture, ms: number) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ms)
  try { m.advance(ms); await sync(m) } finally { clock.mockRestore() }
}

it('手改前缀需要用户处理时跳过关联扫描，修改标题后自动恢复', async () => {
  const m = await claimed()
  m.chats.get('c1')!.title = '[已完成] 手改'
  finishOutside(m)
  await sync(m)
  const before = scans(m)
  const done = () => m.page<Board>('list', { mode: 'done', client: true, snapshot: true })
  expect((await done()).rows[0]!.titleNotice).toContain('请去掉')
  await sync(m)
  expect(scans(m)).toBe(before)
  m.chats.get('c1')!.title = '手改'
  await sync(m)
  expect(m.chats.get('c1')!.title).toBe('[已完成] 手改')
  expect(scans(m)).toBe(before + 1)
  expect((await done()).rows[0]!.titleNotice).toBeUndefined()
})

it('关联详情持续失败时按十五分钟、三十分钟退避，成功后清除', async () => {
  const m = await claimed()
  finishOutside(m)
  m.limits.push({ cmd: 'task tasks get', remaining: 2, error: new Error('清单不可读') })
  await sync(m)
  const before = scans(m)
  await later(m, 301_000)
  expect(scans(m)).toBe(before)
  await later(m, 910_000)
  expect(scans(m)).toBe(before + 1)
  await later(m, 1820_000)
  expect(scans(m)).toBe(before + 1)
  await later(m, 2730_000)
  expect(m.chats.get('c1')!.title).toBe('[已完成] 测试任务')
  expect(m.local.get(prefix + 'title-retry:c1')).toBeUndefined()
})

it('写入丢回执后由新会话直接完成，继承验收记录并能再续接', async () => {
  const m = await claimed()
  await m.call('submit_todo', { ...selected, summary: '交付记录' })
  m.chats.get('c1')!.archived = true
  const plan = await preview(m)
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, afterWrite: true, error: new Error('timeout') })
  await expect(accept(m, plan.token)).rejects.toThrow('timeout')
  expect(await m.call('finish_todo', selected, 'c2')).toMatchObject({ stage: '已完成' })
  expect(m.local.get(prefix + 'link:' + T)).toMatchObject({ id: 'c2', summary: '交付记录' })
  expect(m.local.get(prefix + 'resume:' + T)).toBeUndefined()
  m.chats.get('c2')!.archived = true
  m.chats.set('c3', { ...m.chats.get('c2')!, id: 'c3', archived: false })
  const next = await m.call('resume_todo', { task: T }, 'c3')
  expect(next.from.id).toBe('c2')
  await accept(m, next.token, 'c3')
  expect(m.fixture().get(T)!.session).toContain('｜c3')
})

it('续接写入未生效且原目标消失，换目标须独立核实两次并确认', async () => {
  const m = await continued()
  const plan = await preview(m)
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('timeout') })
  await expect(accept(m, plan.token)).rejects.toThrow('timeout')
  await expect(preview(m)).rejects.toThrow('5 秒')
  m.chats.set('c3', { ...m.chats.get('c2')!, id: 'c3' })
  m.chats.delete('c2')
  const next = () => m.call('resume_todo', { task: T }, 'c3')
  const before = writes(m)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
  try {
    await expect(next()).rejects.toThrow('5 秒')
    clock.mockReturnValue(Date.now() + 6000)
    const fresh = await next()
    expect(writes(m)).toBe(before)
    await expect(accept(m, plan.token, 'c3')).rejects.toThrow('预览')
    await accept(m, fresh.token, 'c3')
    expect(writes(m)).toBe(before + 1)
  } finally { clock.mockRestore() }
})

it('归档原会话的开工回执仅在续接成功后清理，不补发', async () => {
  const m = await continued()
  const key = prefix + 'start:' + T
  m.local.set(key, { id: 'c1', state: 'unknown', text: '旧消息' })
  const plan = await preview(m)
  expect(m.local.get(key)).toBeTruthy()
  await accept(m, plan.token)
  expect(m.local.get(key)).toBeUndefined()
  expect(m.local.get(prefix + 'title-notice:c1')).toBeUndefined()
})

it('无清单子项按父任务确认目录，预览后父项移出项目时拒绝', async () => {
  const m = await continued()
  const child = m.fixture().get(T)!
  child.parent = OTHER
  child.where = []
  m.fixture().set(OTHER, makeTask())
  const plan = await preview(m)
  const before = writes(m)
  m.fixture().get(OTHER)!.where = []
  await expect(accept(m, plan.token)).rejects.toThrow('项目归属')
  expect(writes(m)).toBe(before)
  m.fixture().set(OTHER, makeTask())
  await accept(m, (await preview(m)).token)
  expect(writes(m)).toBe(before + 1)
})

it('目标项目在预览后改变则拒绝', async () => {
  const m = await continued()
  const plan = await preview(m)
  m.chats.get('c2')!.projects = ['/other']
  await expect(accept(m, plan.token)).rejects.toThrow('项目归属')
})

it('归档提示不占用八个活跃会话名额', async () => {
  const m = await claimed()
  for (let n = 0; n < 8; n++) {
    const id = 'archived' + n
    m.chats.set(id, { ...m.chats.get('c1')!, id, archived: true })
    m.local.set(conversationKey(id), { profile: 'fixture' })
    m.local.set(prefix + 'title-notice:' + id, '待同步')
  }
  finishOutside(m)
  await sync(m)
  expect(m.chats.get('c1')!.title).toBe('[已完成] 测试任务')
  const before = scans(m)
  await sync(m)
  expect(scans(m)).toBe(before)
})

it('回执丢失后改用领取工具只读回原验收记录，不重复换绑', async () => {
  const m = await claimed()
  await m.call('submit_todo', { ...selected, summary: '验收证据' })
  m.chats.get('c1')!.archived = true
  const plan = await preview(m)
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, afterWrite: true, error: new Error('timeout') })
  await expect(accept(m, plan.token)).rejects.toThrow('timeout')
  const before = writes(m)
  expect(await m.call('claim_todo', selected, 'c2')).toMatchObject({ stage: '待验收' })
  expect(m.local.get(prefix + 'link:' + T)).toMatchObject({ id: 'c2', stage: '待验收', summary: '验收证据' })
  expect(m.local.get(prefix + 'resume:' + T)).toBeUndefined()
  expect(writes(m)).toBe(before)
})

it.each([false, true])('续接丢回执后改用完成工具，继承已知前缀并保护后续手改（改名 %s）', async changed => {
  const m = await claimed()
  await m.call('submit_todo', { ...selected, summary: '已交付' })
  const source = m.chats.get('c1')!
  const target = m.chats.get('c2')!
  source.archived = true
  expect(source.title).toBe('[待验收] 测试任务')
  target.title = source.title
  const plan = await preview(m)
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, afterWrite: true, error: new Error('timeout') })
  await expect(accept(m, plan.token)).rejects.toThrow('timeout')
  const before = writes(m)
  if (changed) target.title = '[待验收] 手改正文'
  await m.call('finish_todo', selected, 'c2')
  expect(target.title).toBe(changed ? '[待验收] 手改正文' : '[已完成] 测试任务')
  expect(source.title).toBe('[待验收] 测试任务')
  expect(writes(m)).toBe(before)
  if (!changed) expect(m.local.get(prefix + 'title-notice:c2')).toBeUndefined()
})

it('主同步占用多数时间导致补查时限不足，下一次调度即补查', async () => {
  const m = await claimed()
  finishOutside(m)
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  let reached = false
  try {
    m.reply.after = async args => {
      const cmd = args.slice(0, 3).join(' ')
      if (cmd === 'task tasklists tasks') clock.mockReturnValue(start + 32_000)
      if (cmd === 'task tasks get') {
        reached = true
        clock.mockReturnValue(start + 44_000)
      }
    }
    await sync(m)
    expect(reached).toBe(true)
    expect(m.local.get(prefix + 'title-notice:c1')).toBeTruthy()
    expect(m.local.get(prefix + 'title-retry:c1')).toBeUndefined()
    m.reply.after = async () => {}
    clock.mockReturnValue(start + 300_000)
    m.advance(300_000)
    await sync(m)
    expect(m.chats.get('c1')!.title).toBe('[已完成] 测试任务')
  } finally { clock.mockRestore() }
})

it('完成后重新打开的任务不显示上一次验收摘要', async () => {
  const m = await claimed()
  await m.call('submit_todo', { ...selected, summary: '上次验收' })
  await m.call('finish_todo', selected)
  expect((await m.call('read_todo', { task: T })).review).toBe('上次验收')
  m.fixture().get(T)!.completedAt = null
  const opened = await m.call('read_todo', { task: T })
  expect(opened.stage).toBe('进行中')
  expect(opened.review).toBeUndefined()
})

it('上次续接已写入其他会话但未确认时给出明确提示，不改绑', async () => {
  const m = await continued()
  const plan = await preview(m)
  m.limits.push({ cmd: 'task tasks patch', remaining: 1, afterWrite: true, error: new Error('timeout') })
  await expect(accept(m, plan.token)).rejects.toThrow('timeout')
  const before = writes(m)
  m.chats.set('c3', { ...m.chats.get('c2')!, id: 'c3' })
  m.chats.delete('c2')
  await expect(m.call('resume_todo', { task: T }, 'c3')).rejects.toThrow('上次续接的目标会话')
  expect(writes(m)).toBe(before)
})

it('独占调度仍用尽补查时限时退避，避免每次唤醒都扫描', async () => {
  const m = await claimed()
  await sync(m)
  finishOutside(m)
  m.local.set(prefix + 'title-notice:c1', '待同步')
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  try {
    m.reply.after = async args => {
      if (args.slice(0, 3).join(' ') === 'task tasks get') clock.mockReturnValue(start + 44_000)
    }
    await sync(m)
    expect(m.local.get(prefix + 'title-retry:c1')).toMatchObject({ failures: 1 })
    const before = scans(m)
    clock.mockReturnValue(start + 300_000)
    m.advance(300_000)
    await sync(m)
    expect(scans(m)).toBe(before)
  } finally { clock.mockRestore() }
})

it.each([false, true])('已完成任务重开后续接不沿用旧验收摘要（丢失回执 %s）', async lost => {
  const m = await claimed()
  await m.call('submit_todo', { ...selected, summary: '旧验收' })
  await m.call('finish_todo', selected)
  m.chats.get('c1')!.archived = true
  Object.assign(m.fixture().get(T)!, { completedAt: null, version: '102' })
  const plan = await preview(m)
  if (lost) {
    m.limits.push({ cmd: 'task tasks patch', remaining: 1, afterWrite: true, error: new Error('timeout') })
    await expect(accept(m, plan.token)).rejects.toThrow('timeout')
    await m.call('claim_todo', selected, 'c2')
  } else await accept(m, plan.token)
  const reopened = await m.call('read_todo', { task: T }, 'c2')
  expect(reopened.stage).toBe('进行中')
  expect(reopened.review).toBeUndefined()
  expect(m.local.get(prefix + 'link:' + T)).not.toHaveProperty('summary')
  await m.call('submit_todo', { ...selected, summary: '本次验收' }, 'c2')
  expect((await m.call('read_todo', { task: T }, 'c2')).review).toBe('本次验收')
})
