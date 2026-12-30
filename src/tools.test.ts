import { describe, expect, it } from 'vitest'
import { reason, taskCommand } from './lark.js'
import type { Board } from './row.js'
import { account, CHILD, FIELD, home, makeTask, MOVED_NUMBER, NUMBER, OTHER, second, setup, T, third } from './test-setup.js'
import { scope } from './config.js'
import { linkKey } from './work.js'

const selected = { task: T, confirmed: true }
const active = { profile: 'fixture' }

describe('会话与独立验收', () => {
  it('先确认关联字段，追加子项后逐项提交、退回、完成与释放，会话名稳定', async () => {
    const made = setup()
    made.fixture().set(CHILD, makeTask({ where: [], parent: T, title: '子任务' }))
    made.fixture().set(OTHER, makeTask({ where: [], parent: T, title: '另一子任务' }))
    await expect(made.call('claim_todo', selected)).rejects.toThrow('请先确认')
    await made.call('claim_todo', { ...selected, confirm_field: true })
    expect(await made.call('append_todos', { tasks: [CHILD, OTHER], confirmed: true })).toMatchObject([
      { task: CHILD, status: '已处理' }, { task: OTHER, status: '已处理' }
    ])
    await expect(made.call('finish_todo', { ...selected, task: CHILD })).rejects.toThrow('先提交')
    await made.call('submit_todo', { ...selected, task: CHILD, summary: '在会话中验收子项一' })
    await made.call('submit_todo', { ...selected, task: OTHER, summary: '在会话中验收子项二' })
    await made.call('revise_todo', { ...selected, task: OTHER })
    expect(await made.call('read_todo', { task: OTHER })).toMatchObject({ stage: '进行中' })
    await made.call('finish_todo', { ...selected, task: CHILD })
    expect(made.fixture().get(T)?.completedAt).toBeNull()
    expect(made.fixture().get(CHILD)?.completedAt).toBeGreaterThan(0)
    expect(made.fixture().get(CHILD)?.session).toContain('｜c1')
    expect(made.fixture().get(OTHER)?.where).toEqual([])
    expect(made.fixture().get(CHILD)?.comments).toEqual([])
    expect(made.chats.get('c1')?.title).toBe('会话 c1')
    await made.call('release_todo', { ...selected, task: OTHER })
    expect(made.fixture().get(OTHER)?.session).toBe('')
    expect(made.fixture().get(T)?.session).toBe('会话 c1｜c1')
  })
  it('父任务有未完子项时先提示，缺少安全联动能力时保留任务', async () => {
    const made = setup({ task: { session: '[待验收] 旧任务｜c1' } })
    made.fixture().set(CHILD, makeTask({ where: [], parent: T }))
    await expect(made.call('finish_todo', selected)).rejects.toThrow('还有 1 条')
    await expect(made.call('finish_todo', { ...selected, confirm_open_children: true })).rejects.toThrow('无法核实')
    made.fixture().get(CHILD)!.completedAt = Date.now()
    const done = made.fixture().get(CHILD)?.completedAt
    await made.call('finish_todo', selected)
    expect(made.fixture().get(CHILD)?.completedAt).toBe(done)
    expect(made.calls.filter(({ cmd }) => cmd === 'task +complete')).toHaveLength(1)
  })
  it('读写明确限定账号，已关联的会话保持原账号，新会话使用当前账号', async () => {
    const made = setup()
    await made.call('claim_todo', { ...selected, confirm_field: true })
    made.local.set('v4:active', 'other')
    made.local.set('v4:account:other', account('other'))
    await made.call('read_todo', { task: T })
    expect(made.calls.at(-1)?.profile).toBe('fixture')
    await made.call('read_todo', { task: T }, 'c2')
    expect(made.calls.at(-1)?.profile).toBe('other')
  })
  it('双会话竞争时只写一次关联，另一会话得到冲突链接信息', async () => {
    const made = setup()
    const result = await Promise.allSettled([made.call('claim_todo', { ...selected, confirm_field: true }),
      made.call('claim_todo', { ...selected, confirm_field: true }, 'c2')])
    expect(result.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(result.find(({ status }) => status === 'rejected')).toMatchObject({ reason: expect.objectContaining({ message: expect.stringContaining('已被别的会话领取') }) })
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
  })
  it('字段不可用的子任务可读，关联失败时不冒充成功', async () => {
    const made = setup()
    made.fixture().set(CHILD, makeTask({ where: [], parent: T, field: false }))
    expect(await made.call('read_todo', { task: CHILD })).toMatchObject({ stage: '待核实', session: null })
    await expect(made.call('claim_todo', { task: CHILD, confirmed: true, confirm_field: true })).rejects.toThrow('字段')
    expect(made.fixture().get(CHILD)?.session).toBe('')
  })
})

describe('读取、范围与授权', () => {
  it('按组匹配目录，已忽略的子项仅向 Agent 返回数量', async () => {
    const first = account()
    first.lists[0]!.groups[0]!.path = '/work/group'
    first.prefs.extra = ['L2']
    const made = setup({ first, projects: ['/work/a'] })
    made.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
    made.fixture().set(OTHER, makeTask({ where: [second] }))
    await made.page('ignore', { ...active, task: CHILD })
    expect(await made.call('list_todos')).toMatchObject({ tasks: [{ id: OTHER }] })
    const found = await made.call('read_todo', { task: T })
    expect(found).toMatchObject({ description: '第一行\n第二行', family: { total: 1, ignored: 1, tasks: [], complete: true } })
    expect(made.calls.some(({ cmd }) => /patch|\+comment|\+complete/.test(cmd))).toBe(false)
  })
  it('评论需要明确确认，未知发送结果重读而不重发', async () => {
    const made = setup()
    await expect(made.call('comment_todo', { task: T, text: '未授权' })).rejects.toThrow('明确授权')
    made.reject.commentUncertain = true
    const args = { ...selected, text: '已核实成果' }
    await expect(made.call('comment_todo', args)).rejects.toThrow('超时')
    await made.call('comment_todo', args)
    expect(made.fixture().get(T)?.comments).toEqual(['已核实成果'])
    expect(made.calls.filter(({ cmd }) => cmd === 'task +comment')).toHaveLength(1)
  })
  it('批量工具跳过忽略项，其他目标独立执行', async () => {
    const made = setup()
    await made.page('ignore', { ...active, task: T })
    made.fixture().set(CHILD, makeTask())
    const results = await made.call('append_todos', { tasks: [T, CHILD, T], confirmed: true, confirm_field: true })
    expect(results).toMatchObject([{ task: T, status: '已跳过' }, { task: CHILD, status: '已处理' }])
    await expect(made.call('comment_todo', { ...selected, text: '该项已忽略' })).rejects.toThrow('已忽略')
    await expect(made.call('update_todo', { ...selected, title: '该项已忽略' })).rejects.toThrow('已忽略')
    expect(made.fixture().get(T)?.session).toBe('')
  })
  it('更新明确指定字段，移动保留其他清单关系', async () => {
    const made = setup({ task: { where: [home, third], session: '会话｜c1' } })
    await made.call('update_todo', { ...selected, title: '新标题', description: '' })
    expect(made.fixture().get(T)).toMatchObject({ title: '新标题', description: '' })
    await made.call('move_todo', { ...selected, source: home, target: second })
    expect(made.fixture().get(T)?.where).toEqual([third, second])
  })
})

describe('编号与字段', () => {
  it('默认关闭，开启需确认，跳过忽略、完成、无映射和多清单项', async () => {
    const first = account()
    const made = setup({ first })
    await expect(made.page('number_tasks', { ...active, revision: first.revision, confirm: true })).rejects.toThrow('先启用')
    first.prefs.numbering = true
    made.local.set('v4:account:fixture', first)
    made.fixture().set(CHILD, makeTask({ where: [home], custom: { [NUMBER]: '7' }, completedAt: Date.now() }))
    made.fixture().set(OTHER, makeTask({ where: [home] }))
    await made.page('ignore', { ...active, task: OTHER })
    await expect(made.page('number_tasks', active)).rejects.toThrow('先确认')
    expect(await made.page('number_tasks', { ...active, revision: first.revision, confirm: true })).toMatchObject({ written: 1 })
    expect(await made.page('number_tasks', { ...active, revision: first.revision, confirm: true })).toMatchObject({ written: 0 })
    expect(made.fixture().get(T)?.custom[NUMBER]).toBe('8')
    expect(made.fixture().get(OTHER)?.custom[NUMBER]).toBeUndefined()
  })
  it('换组保持编号，跨清单使用独立编号，旧号评论与定时设置独立', async () => {
    const first = account()
    first.prefs.numbering = true
    first.prefs.oldNumberComment = true
    const made = setup({ first, task: { custom: { [NUMBER]: '7' } } })
    await made.page('number_tasks', { ...active, revision: first.revision, confirm: true })
    await made.call('move_todo', { ...selected, source: home, target: { list: 'L1' } })
    expect(made.fixture().get(T)?.custom[NUMBER]).toBe('7')
    await made.call('move_todo', { ...selected, source: { list: 'L1' }, target: second, confirm_old_comment: true })
    expect(made.fixture().get(T)?.custom[MOVED_NUMBER]).toBe('1')
    expect(made.fixture().get(T)?.comments).toEqual(['原编号：清单一 #7'])
    expect(first.prefs.interval).toBe(0)
  })
  it('字段创建只在确认后执行，重复操作找回已创建字段', async () => {
    const made = setup()
    await expect(made.page('setup_field', { ...active, revision: 0, list: 'L3', kind: 'session' })).rejects.toThrow('请先确认')
    await made.page('setup_field', { ...active, revision: 0, list: 'L3', kind: 'session', confirm: true })
    expect(made.fields.get('L3')).toMatchObject([{ guid: FIELD }])
    expect(made.calls.filter(({ cmd }) => cmd === 'task custom_fields add')).toHaveLength(1)
    await made.page('setup_field', { ...active, revision: 0, list: 'L3', kind: 'session', confirm: true })
    expect(made.calls.filter(({ cmd }) => cmd === 'task custom_fields add')).toHaveLength(1)
  })
})

it('CLI 仅允许显式账号的任务接口并提取错误摘要', () => {
  const profile = ['--profile', 'fixture', '--as', 'user']
  expect(taskCommand(['task', 'tasks', 'get', ...profile])).toBe(true)
  expect(taskCommand(['api', 'GET', '/open-apis/task/v2/comments', ...profile])).toBe(true)
  expect(taskCommand(['api', 'GET', '/open-apis/contact/v3/users', ...profile])).toBe(false)
  expect(taskCommand(['task', 'tasks', 'get'])).toBe(false)
  expect(reason('note\n{"ok":false,"error":{"message":"no permission","log_id":"1"}}')).toBe('no permission')
})

describe('工作指引与进度标题', () => {
  it('全局、显式清单和无清单子项使用相同指引解析，跨清单后改用新指引', async () => {
    const first = account()
    first.prefs.guide = '全局指引'
    first.lists[0]!.guide = '清单一的指引'
    first.lists[1]!.guide = '清单二的指引'
    const made = setup({ first })
    made.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
    made.fixture().set(OTHER, makeTask({ where: [third] }))
    expect(await made.call('read_todo', { task: T })).toMatchObject({ guide: '清单一的指引' })
    expect(await made.call('read_todo', { task: CHILD })).toMatchObject({ guide: '清单一的指引' })
    expect(await made.call('read_todo', { task: OTHER })).toMatchObject({ guide: '全局指引' })
    expect(await made.call('claim_todo', { ...selected, confirm_field: true })).toMatchObject({ guide: '清单一的指引' })
    await made.call('move_todo', { ...selected, source: home, target: second })
    expect(await made.call('read_todo', { task: T })).toMatchObject({ guide: '清单二的指引' })
    expect(await made.call('read_todo', { task: CHILD })).toMatchObject({ guide: '清单二的指引' })
    const serialized = JSON.stringify(made.calls.filter(({ cmd }) => /patch|comment/.test(cmd)).map(({ args }) => args))
    expect(serialized).not.toContain('的指引')
  })

  it('单项领取、退回、验收、完成和释放同步标题，编号只在开关启用时进入标题', async () => {
    const first = account()
    first.prefs.prefix = true
    first.prefs.numbering = true
    const made = setup({ first, task: { title: '[进行中] 首项', custom: { [NUMBER]: '12' } } })
    made.chats.get('c1')!.title = '#12 首项'
    made.local.set('v4:conversation:c1', { profile: 'fixture', managed: true, origin: 'page' })
    await made.call('claim_todo', { ...selected, confirm_field: true })
    expect(made.chats.get('c1')?.title).toBe('[进行中] #12 首项')
    await made.call('submit_todo', { ...selected, summary: '验收资料' })
    expect(made.chats.get('c1')?.title).toBe('[待验收] #12 首项')
    await made.call('revise_todo', selected)
    expect(made.chats.get('c1')?.title).toBe('[进行中] #12 首项')
    await made.call('release_todo', selected)
    expect(made.chats.get('c1')?.title).toBe('#12 首项')
    await made.call('claim_todo', selected)
    await made.call('submit_todo', { ...selected, summary: '验收资料' })
    await made.call('finish_todo', selected)
    expect(made.chats.get('c1')?.title).toBe('[已完成] #12 首项')
  })

  it('多项按实际关联及待验收优先计算，增减时切换，忽略和未关联亲属不计数', async () => {
    const first = account()
    first.prefs.prefix = true
    const made = setup({ first, task: { title: '固定主题' } })
    made.chats.get('c1')!.title = '固定主题'
    const pending = '11111111-2222-4333-8444-555555555559'
    const ignored = '11111111-2222-4333-8444-555555555560'
    made.fixture().set(CHILD, makeTask({ title: '子项一' }))
    made.fixture().set(OTHER, makeTask({ title: '子项二' }))
    made.fixture().set(pending, makeTask({ parent: T, where: [] }))
    made.fixture().set(ignored, makeTask())
    made.local.set('v4:conversation:c1', { profile: 'fixture', managed: true, origin: 'page' })
    await made.page('ignore', { ...active, task: ignored })
    const title = () => made.chats.get('c1')?.title
    await made.call('claim_todo', { ...selected, confirm_field: true })
    await made.call('append_todos', { tasks: [CHILD, OTHER, ignored], confirmed: true })
    expect(title()).toBe('[进行中 0/3] 固定主题')
    await made.call('submit_todo', { task: CHILD, confirmed: true, summary: '成果一' })
    await made.call('submit_todo', { task: OTHER, confirmed: true, summary: '成果二' })
    await made.call('finish_todo', { task: CHILD, confirmed: true })
    expect(title()).toBe('[待验收 1/3] 固定主题')
    await made.call('revise_todo', { task: OTHER, confirmed: true })
    expect(title()).toBe('[进行中 1/3] 固定主题')
    await made.call('release_todo', selected)
    expect(title()).toBe('[进行中 1/2] 固定主题')
    await made.call('submit_todo', { task: OTHER, confirmed: true, summary: '成果二' })
    await made.call('finish_todo', { task: OTHER, confirmed: true })
    expect(title()).toBe('[已完成 2/2] 固定主题')
    await made.call('release_todo', { tasks: [CHILD, OTHER], confirmed: true })
    expect(title()).toBe('固定主题')
    expect(made.fixture().get(CHILD)?.completedAt).toBeGreaterThan(0)
    expect(made.fixture().get(pending)?.session).toBe('')

    const open = setup({ first, task: { title: '初始主题' } })
    open.chats.get('c1')!.title = '初始主题'
    open.fixture().set(CHILD, makeTask({ title: '剩余任务' }))
    await open.call('claim_todo', { ...selected, confirm_field: true })
    await open.call('append_todos', { tasks: [CHILD], confirmed: true })
    await open.call('release_todo', selected)
    expect(open.chats.get('c1')?.title).toBe('[进行中] 剩余任务')
    await open.call('release_todo', { task: CHILD, confirmed: true })
    expect(open.chats.get('c1')?.title).toBe('剩余任务')
  }, 15_000)

  it('会话改名失败可重试，飞书领取和完成各只写一次', async () => {
    const first = account()
    first.prefs.prefix = true
    const made = setup({ first })
    made.chats.get('c1')!.title = '测试任务'
    made.local.set('v4:conversation:c1', { profile: 'fixture', managed: true, origin: 'page' })
    made.reject.rename = true
    expect(await made.call('claim_todo', { ...selected, confirm_field: true })).toMatchObject({ titleProblem: expect.stringContaining('会话改名失败') })
    made.reject.rename = false
    await made.call('claim_todo', selected)
    expect(made.chats.get('c1')?.title).toBe('[进行中] 测试任务')
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
    await made.call('submit_todo', { ...selected, summary: '成果' })
    made.reject.rename = true
    expect(await made.call('finish_todo', selected)).toMatchObject({ titleProblem: expect.stringContaining('会话改名失败') })
    made.reject.rename = false
    await made.call('finish_todo', selected)
    expect(made.chats.get('c1')?.title).toBe('[已完成] 测试任务')
    expect(made.calls.filter(({ cmd }) => cmd === 'task +complete')).toHaveLength(1)
  })
})

describe('验收回归 · 关联范围和批量回执', () => {
  it('合并已观察的外部关联，末项完成后全量核实标题并保留既有会话', async () => {
    const first = account()
    first.prefs.prefix = true
    first.prefs.archive = 7
    const made = setup({ first, listing: 'complete' })
    made.chats.get('c1')!.title = '测试任务'
    made.fixture().set(CHILD, makeTask({ session: '已存在的会话｜c1' }))
    await made.page('list', active)
    await made.call('claim_todo', { ...selected, confirm_field: true })
    await made.call('submit_todo', { ...selected, summary: '验收' })
    await made.call('finish_todo', selected)
    expect(made.chats.get('c1')?.title).toBe('[进行中 1/2] 测试任务')
    await made.call('submit_todo', { task: CHILD, confirmed: true, summary: '验收' })
    expect(await made.call('finish_todo', { task: CHILD, confirmed: true })).toMatchObject({ stage: '已完成' })
    expect(made.chats.get('c1')?.title).toBe('[已完成 2/2] 测试任务')
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual([])
  })

  it('工具的部分移动阻止页面领取，原工具重试只补未完成步骤', async () => {
    const made = setup()
    const move = { ...selected, source: home, target: second }
    made.reject.remove = true
    await expect(made.call('move_todo', move)).rejects.toThrow('原清单移除失败')
    const plan = await made.preview({ source: home, target: home })
    await expect(made.claim(plan)).rejects.toThrow('工具归属变更')
    made.reject.remove = false
    await made.call('move_todo', move)
    expect(made.calls.filter(({ cmd }) => cmd === 'task +tasklist-task-add')).toHaveLength(1)
    expect(made.fixture().get(T)?.where).toEqual([second])
  })

  it('旧号评论明确拒绝后复查再确认，保留已经完成的移动与编号', async () => {
    const first = account()
    first.prefs.numbering = true
    first.prefs.oldNumberComment = true
    const made = setup({ first, task: { custom: { [NUMBER]: '6' } } })
    await made.page('number_tasks', { ...active, revision: first.revision, confirm: true })
    made.limits.push({ cmd: 'task +comment', remaining: 1, error: new Error('403 permission denied') })
    const plan = await made.preview({ source: home, target: second })
    await expect(made.claim(plan)).rejects.toThrow('403')
    await made.claim(await made.preview())
    expect(made.fixture().get(T)?.comments).toEqual(['原编号：清单一 #6'])
    expect(made.calls.filter(({ cmd }) => cmd === 'task +tasklist-task-add')).toHaveLength(1)
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(2)
  })

  it('批量关联复用本轮已核实详情、共享相同指引并受 SDK 结果长度约束', async () => {
    const first = account()
    first.prefs.prefix = true
    first.prefs.guide = '甲'.repeat(4000)
    const made = setup({ first })
    made.chats.get('c1')!.title = '测试任务'
    const tasks = Array.from({ length: 14 }, (_, index) => '77777777-2222-4333-8444-' + String(index).padStart(12, '0'))
    for (const task of tasks) made.fixture().set(task, makeTask())
    const result = await made.call('append_todos', { tasks, confirmed: true, confirm_field: true })
    expect(result).toHaveLength(14)
    expect(JSON.stringify(result).length).toBeLessThan(50_000)
    expect(result[1].result.guideRef).toBe(tasks[0])
    expect(result.every((row: { status: string }) => row.status === '已处理')).toBe(true)
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks get')).toHaveLength(42)
    expect(made.chats.get('c1')?.title).toBe('[进行中 0/14] 测试任务')
  })
})

it('50 项在 SDK 时限内返回逐项回执，续办剩余 GUID 且不重复关联', async () => {
  const first = account()
  first.prefs.prefix = true
  const made = setup({ first })
  made.chats.get('c1')!.title = '测试任务'
  const tasks = Array.from({ length: 50 }, (_, i) => '77777777-2222-4333-8444-' + String(i).padStart(12, '0'))
  for (const task of tasks) made.fixture().set(task, makeTask())
  const result = await made.call('append_todos', { tasks, confirmed: true, confirm_field: true })
  expect(result).toHaveLength(50)
  const deferred = result.filter(({ status }: { status: string }) => status === '待继续')
  expect(deferred.length).toBeGreaterThan(0)
  expect(deferred.every(({ reason, next }: { reason: string; next: string }) => reason.includes('时限') && Boolean(next))).toBe(true)
  const previousTitle = made.chats.get('c1')?.title
  const retry = await made.call('append_todos', { tasks: deferred.map(({ task }: { task: string }) => task), confirmed: true })
  expect(retry.filter(({ status }: { status: string }) => status !== '已处理')).toEqual([])
  expect(made.calls.filter(({ cmd }) => cmd === 'task tasks get').length).toBeLessThan(155)
  expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(50)
  expect(made.chats.get('c1')?.title).toBe(previousTitle)
  expect((await made.call('sync_todo_title', { confirmed: true })).titleProblem).toBeNull()
  expect(made.chats.get('c1')?.title).toBe('[进行中 0/50] 测试任务')
})

it('不同的超长指引退化为逐条回执，保留每条状态与取回方式', async () => {
  const { batchReceipt } = await import('./tools.js')
  const outcomes = Array.from({ length: 50 }, (_, i) => ({
    task: '77777777-2222-4333-8444-' + String(i).padStart(12, '0'), status: i === 49 ? '待继续' : '已处理',
    result: { stage: '进行中', guide: String(i) + '甲'.repeat(3998) }
  }))
  const text = batchReceipt(outcomes)
  const out = JSON.parse(text)
  expect(text.length).toBeLessThan(50_000)
  expect(out.map((row: { task: string }) => row.task)).toEqual(outcomes.map(({ task }) => task))
  expect(out.every((row: { next: string }) => row.next.includes('read_todo'))).toBe(true)
})

it('逐条追加前六项显示准确计数，更大的会话仅抽查两项', async () => {
  const first = account()
  first.prefs.prefix = true
  const made = setup({ first })
  made.chats.get('c1')!.title = '测试任务'
  const counts: number[] = []
  for (let index = 0; index < 10; index++) {
    const task = '77777777-2222-4333-8444-' + String(index).padStart(12, '0')
    made.fixture().set(task, makeTask())
    const count = made.calls.length
    await made.call('claim_todo', { task, confirmed: true, confirm_field: true })
    counts.push(made.calls.length - count)
    if (index === 4 || index === 5) {
      expect(made.chats.get('c1')?.title).toBe(`[进行中 0/${index + 1}] 测试任务`)
      expect((await made.page<Board>('list', { refresh: true })).rows.find((row) => row.guid === task)?.titleNotice).toBeUndefined()
    }
  }
  expect(counts).toEqual([4, 5, 6, 7, 8, 9, ...Array<number>(4).fill(6)])
})

it('追加会重查上一条关联，终态与主动同步能发现未读外部关联', async () => {
  const first = account()
  first.prefs.prefix = true
  const made = setup({ first, listing: 'complete' })
  const linked = await made.claim(await made.preview())
  const id = linked.conversation
  made.fixture().set(CHILD, makeTask())
  made.fixture().set(OTHER, makeTask())
  await made.call('claim_todo', { task: CHILD, confirmed: true }, id)
  made.fixture().get(CHILD)!.session = '外部｜c2'
  await made.call('claim_todo', { task: OTHER, confirmed: true }, id)
  expect(made.chats.get(id)?.title).toBe('[进行中 0/2] 测试任务')
  await made.call('release_todo', { task: OTHER, confirmed: true }, id)
  made.fixture().get(CHILD)!.session = '外部｜' + id
  await made.call('submit_todo', { ...selected, summary: '已验收' }, id)
  await made.call('finish_todo', selected, id)
  expect(made.chats.get(id)?.title).toBe('[进行中 1/2] 测试任务')
  expect(await made.call('sync_todo_title', { confirmed: true }, id)).toMatchObject({ titleProblem: null })
})

it('清单目录暂不可用不阻塞唯一关联任务完成', async () => {
  const first = account()
  first.prefs.prefix = true
  const made = setup({ first, listing: 'complete' })
  made.chats.get('c1')!.title = '测试任务'
  await made.call('claim_todo', { ...selected, confirm_field: true })
  await made.call('submit_todo', { ...selected, summary: '已验收' })
  made.catalog.set('fixture', [])
  await made.call('finish_todo', selected)
  expect(made.calls.some(c => c.cmd === 'task tasklists list')).toBe(false)
  expect(made.chats.get('c1')?.title).toBe('[已完成] 测试任务')
})


describe('手动会话标题优先', () => {
  it('单多切换、退回、完成和最后释放只更新插件前缀，保留手改正文', async () => {
    const first = account()
    first.prefs.prefix = true
    first.prefs.numbering = true
    const made = setup({ first, task: { custom: { [NUMBER]: '21' } } })
    const { conversation: id } = await made.claim(await made.preview())
    const chat = made.chats.get(id)!
    expect(chat.title).toBe('[进行中] #21 测试任务')
    chat.title = '回顾 [试行] #自定'
    await made.call('submit_todo', { ...selected, summary: '验收' }, id)
    expect(chat.title).toBe('[待验收] 回顾 [试行] #自定')
    chat.title = '[待验收] 新主题 (#自行编号)'
    made.fixture().set(CHILD, makeTask())
    await made.call('claim_todo', { task: CHILD, confirmed: true }, id)
    expect(chat.title).toBe('[待验收 0/2] 新主题 (#自行编号)')
    await made.call('revise_todo', selected, id)
    expect(chat.title).toBe('[进行中 0/2] 新主题 (#自行编号)')
    await made.call('release_todo', { task: CHILD, confirmed: true }, id)
    expect(chat.title).toBe('[进行中] 新主题 (#自行编号)')
    await made.call('submit_todo', { ...selected, summary: '复核' }, id)
    await made.call('finish_todo', selected, id)
    expect(chat.title).toBe('[已完成] 新主题 (#自行编号)')
    await made.call('release_todo', selected, id)
    expect(chat.title).toBe('新主题 (#自行编号)')
    expect(made.fixture().get(T)?.title).toBe('测试任务')
  })

  it('会话刚建好、首次同步前发生的手动改名也保留', async () => {
    const first = account()
    first.prefs.prefix = true
    const made = setup({ first, task: { title: '任务标题'.repeat(30) } })
    made.reject.titleAfterCreate = '自拟新会话主题'
    const { conversation } = await made.claim(await made.preview())
    expect(made.chats.get(conversation)?.title).toBe('[进行中] 自拟新会话主题')
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
  })

  it('旧会话缺基线时保留不同的现名，改名应答未知可核实且不重复叠前缀', async () => {
    const first = account()
    first.prefs.prefix = true
    const made = setup({ first, task: { session: '旧记录｜c1' } })
    const chat = made.chats.get('c1')!
    chat.title = '旧会话自定义名'
    await made.call('submit_todo', { ...selected, summary: '完成检查' })
    made.reject.renameUncertain = true
    expect(await made.call('finish_todo', selected)).toMatchObject({ titleProblem: expect.stringContaining('改名回执丢失') })
    expect(chat.title).toBe('[已完成] 旧会话自定义名')
    made.reject.renameUncertain = false
    const writes = made.plugin.calls.filter(({ method }) => method === 'conversations.rename').length
    await made.call('sync_todo_title', { confirmed: true })
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.rename')).toHaveLength(writes)
    chat.title = '改名后的主题'
    await made.call('sync_todo_title', { confirmed: true })
    expect(chat.title).toBe('[已完成] 改名后的主题')
    expect(made.calls.filter(({ cmd }) => cmd === 'task +complete')).toHaveLength(1)
  })

  it('手改正文加前缀超上限时原样保留，关闭开关后也不会改名', async () => {
    const first = account()
    first.prefs.prefix = true
    const made = setup({ first })
    const { conversation: id } = await made.claim(await made.preview())
    const chat = made.chats.get(id)!
    chat.title = '长'.repeat(196)
    expect(await made.call('submit_todo', { ...selected, summary: '验收' }, id)).toMatchObject({ titleProblem: expect.stringContaining('200 字符') })
    expect(chat.title).toBe('长'.repeat(196))
    const draft = { ...first, prefs: { ...first.prefs, prefix: false } }
    await made.page('save_settings', { draft })
    chat.title = '手改标题 (保留)'
    await made.call('revise_todo', selected, id)
    await made.call('sync_todo_title', { confirmed: true }, id)
    expect(chat.title).toBe('手改标题 (保留)')
  })
})

it.each(['[已完成] ', '[进行中] [待验收] '])('缺少历史时保留来源不明的标题前缀 %s', async (prefix) => {
  const first = account()
  const made = setup({ first, listing: 'complete' })
  await made.call('claim_todo', { ...selected, confirm_field: true })
  const chat = made.chats.get('c1')!
  chat.title = prefix + '测试任务'
  await made.page('save_settings', { draft: { ...first, prefs: { ...first.prefs, prefix: true } } })
  expect(await made.call('sync_todo_title', { confirmed: true })).toMatchObject({ titleProblem: expect.stringContaining('已保留') })
  await made.call('release_todo', selected)
  expect(chat.title).toBe(prefix + '测试任务')
})

it('非最后追加项已转出，轮换实读和主动同步均收敛到正确计数', async () => {
  const first = account(); first.prefs.prefix = true
  const made = setup({ first, listing: 'complete', pageSize: 50 })
  made.fixture().set(CHILD, makeTask())
  made.fixture().set(OTHER, makeTask())
  const next = '38383838-1234-4234-8234-000000000004'
  made.fixture().set(next, makeTask())
  await made.call('claim_todo', { ...selected, confirm_field: true })
  for(const task of [CHILD, OTHER]) await made.call('append_todos', { tasks: [task], confirmed: true })
  made.fixture().get(CHILD)!.session = '改绑｜c2'
  const before = made.calls.length
  await made.call('append_todos', { tasks: [next], confirmed: true })
  expect(made.calls.length - before).toBeLessThanOrEqual(7)
  expect(made.chats.get('c1')!.title).toMatch(/^\[进行中 0\/3\]/)
  await made.call('sync_todo_title', { confirmed: true })
  expect(made.chats.get('c1')!.title).toMatch(/^\[进行中 0\/3\]/)
})

it('只复用同更新版本且清单范围一致的标题详情', async () => {
  const first = account(); first.prefs.prefix = true
  const made = setup({ first, listing: 'complete', pageSize: 50 })
  const won = await made.claim(await made.preview())
  made.fixture().set(CHILD, makeTask({ version: '1000' }))
  await made.call('sync_todo_title', { confirmed: true }, won.conversation)
  const reads = () => made.calls.filter(({cmd,params})=>cmd==='task tasks get' && params.task_guid===CHILD).length
  expect(reads()).toBe(1)
  await made.call('sync_todo_title', { confirmed: true }, won.conversation)
  expect(reads()).toBe(1)
  made.fixture().get(CHILD)!.version = '2000'
  await made.call('sync_todo_title', { confirmed: true }, won.conversation)
  expect(reads()).toBe(2)
})

it.each([1, 2, 3, 4, 5])('六项关联中的第 %i 个旧成员转出后，追加时保留可信标题，准确核验清除重复提示', async (victim) => {
  const first = account(); first.prefs.prefix = true
  const made = setup({ first, listing: 'complete', pageSize: 50 })
  const tasks = Array.from({length: 7}, (_, index) => '33333333-3333-4333-8333-'+String(index).padStart(12,'0'))
  for (const id of tasks) made.fixture().set(id, makeTask())
  await made.call('append_todos', { tasks: tasks.slice(0, 6), confirmed: true, confirm_field: true })
  made.chats.get('c1')!.title = '[进行中 0/6] 手改正文'
  const transferred = tasks[victim]!
  made.fixture().get(transferred)!.session = '其他｜c2'
  const start = made.calls.length
  await made.call('append_todos', { tasks: tasks.slice(-1), confirmed: true })
  expect(made.calls.length - start).toBeLessThanOrEqual(6)
  expect(made.chats.get('c1')?.title).toBe('[进行中 0/6] 手改正文')
  expect((await made.call('sync_todo_title', { confirmed: true })).titleProblem).toBeNull()
  expect(made.chats.get('c1')?.title).toBe('[进行中 0/6] 手改正文')
  expect(made.local.get(linkKey(first.profile, transferred))).toMatchObject({ id: 'c1' })
  for (const refresh of [true, false, true]) {
    const rows = (await made.page<Board>('list', { refresh })).rows
    expect(rows.find(({ guid }) => guid === transferred)?.conversation?.id).toBe('c2')
    expect(rows.find(({ guid }) => guid === tasks[0])?.titleNotice).toBeUndefined()
  }
})

it('标题同步确认同一转出后清理记录，失败保留重试，转回和完成状态变化再次入队', async () => {
  const first = account(); first.prefs.prefix = true
  const made = setup({ first, listing: 'complete' })
  const id = (await made.claim(await made.preview())).conversation
  made.fixture().set(CHILD, makeTask({ title: '追加任务' }))
  await made.call('claim_todo', { task: CHILD, confirmed: true }, id)
  made.chats.get(id)!.title = '手改的主题（#42）'
  const notice = async (refresh = true) => {
    const board = await made.page<Board>('list', { refresh })
    expect(board.rows.find(({ guid }) => guid === T)!.titleNotice).toBeUndefined()
    return made.local.get(scope('fixture') + 'title-notice:' + id)
  }
  const sync = () => made.page<{ problem: string | null }>('sync_title', { task: T, conversation: id, confirm: true })
  const child = made.fixture().get(CHILD)!
  child.session = '外部｜c2'
  expect(await notice()).toContain('已发现任务关联')
  made.reject.rename = true
  expect((await sync()).problem).toContain('改名失败')
  expect(await notice()).toContain('改名失败')
  made.reject.rename = false
  expect((await sync()).problem).toBeNull()
  expect(made.chats.get(id)?.title).toBe('[进行中] 手改的主题（#42）')
  for (const refresh of [true, false, true]) expect(await notice(refresh)).toBeUndefined()
  child.session = '转回｜' + id
  expect(await notice()).toContain('已发现任务关联')
  expect((await sync()).problem).toBeNull()
  child.completedAt = Date.now()
  await made.page('list', { refresh: true, mode: 'done' })
  expect(await notice(false)).toContain('已发现任务关联')
  expect((await sync()).problem).toBeNull()
  expect(made.chats.get(id)?.title).toBe('[进行中 1/2] 手改的主题（#42）')
  child.completedAt = null
  child.session = '再次转出｜c2'
  expect(await notice()).toContain('已发现任务关联')
  expect((await sync()).problem).toBeNull()
  expect(await notice()).toBeUndefined()
})

it.each([false, true])('工具超时按版本保留进度并由后台核对（版本 %s）', async (versioned) => {
  const first = account(); first.prefs.prefix = true
  const made = setup({ first, listing: 'complete', pageSize: 50 })
  const id = (await made.claim(await made.preview())).conversation
  for (let i = 0; i < 160; i++) made.fixture().set('44444444-4444-4444-8444-' + String(i).padStart(12,'0'), makeTask({ ...(versioned ? { version:'1000' } : {}) }))
  const request = { confirmed: true }
  const firstTry = await made.call('sync_todo_title', request, id)
  expect(firstTry.titleProblem).toContain(versioned ? '已保留本轮可按版本复用' : '本轮未能读完可见清单')
  const next = await made.call('sync_todo_title', request, id)
  if (versioned) expect(next.titleProblem).toBeNull()
  else {
    expect(next.titleProblem).toContain('后台将自动核对已知关联')
    expect(next.titleProblem).not.toContain('用 sync_todo_title')
  }
})
