import { describe, expect, it } from 'vitest'
import { DAY, scope } from './config.js'
import { sections, when, mergeDraft } from './page/board.js'
import type { Account, Board, Family, Settings } from './row.js'
import { account, CHILD, FIELD, home, legacy, makeTask, MOVED_NUMBER, NUMBER, OTHER, second, setup, T, THIRD, third } from './test-setup.js'
import { linkKey } from './work.js'

const active = { profile: 'fixture' }

describe('忽略与恢复', () => {
  it('父项连同可忽略子项一起忽略，撤销不改飞书或领取任务', async () => {
    const made = setup()
    made.fixture().set(CHILD, makeTask({ where: [], parent: T }))
    const result = await made.page<{ undo: string; tasks: string[] }>('ignore', { ...active, task: T })
    expect(result.tasks).toEqual([T, CHILD])
    expect((await made.page<Board>('list', { ...active, mode: 'ignored' })).rows).toMatchObject([
      { guid: T, ignored: true, ignoreRoot: T }, { guid: CHILD, parent: T, ignoreRoot: T }
    ])
    expect((await made.page<Board>('list', active)).rows).toEqual([])
    await expect(made.call('read_todo', { task: T })).rejects.toThrow('已忽略')
    await made.page('restore', { ...active, tasks: result.tasks, undo: result.undo })
    expect((await made.page<Board>('list', active)).rows.map(({ guid }) => guid)).toEqual([T])
    expect(made.fixture().get(T)?.session).toBe('')
    expect(made.calls.every(({ cmd }) => !/patch|\+comment|\+complete/.test(cmd))).toBe(true)
  })
  it('兼容旧页面传入的重复子项，新子项与其他 profile 不受影响', async () => {
    const made = setup()
    made.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
    await made.page('ignore', { ...active, task: T, children: [CHILD, CHILD] })
    made.fixture().set(OTHER, makeTask({ parent: T, where: [] }))
    const children = await made.page<Family>('family', { ...active, task: T })
    expect(children.rows.map(({ guid }) => guid)).toEqual([OTHER])
    made.local.set('v4:active', 'other')
    expect((await made.page<Board>('list', { profile: 'other', mode: 'ignored' })).rows).toEqual([])
    await expect(made.page('restore', { ...active, tasks: [T] })).rejects.toThrow('账号已切换')
    made.local.set('v4:active', 'fixture')
    expect((await made.page<Board>('list', { ...active, mode: 'ignored' })).rows).toHaveLength(2)
  })
  it('已有会话的子项保留并独立显示，飞书状态不变', async () => {
    const made = setup()
    made.fixture().set(CHILD, makeTask({ parent: T, session: '已领取｜c1' }))
    expect(await made.page('ignore', { ...active, task: T, children: [CHILD] })).toMatchObject({ tasks: [T], kept: { 进行中: 1 } })
    expect((await made.page<Board>('list', active)).rows).toMatchObject([{ guid: CHILD, parentIgnored: true }])
    expect((await made.page<Board>('list', { ...active, mode: 'ignored' })).rows).toMatchObject([{ guid: T }])
    expect(made.fixture().get(CHILD)?.session).toBe('已领取｜c1')
  })
})

describe('刷新清单', () => {
  it('行按 ID 合并，保留已保存的覆盖及未提交更改，标出消失和新增行', async () => {
    const first = account()
    first.lists[0]!.hidden = true
    first.lists[0]!.groups[0]!.path = '/work/alternate'
    first.lists[0]!.groups.push({ id: 'G9', name: '旧分组', path: '/work/old', missing: false })
    const made = setup({ first })
    const draft = structuredClone(first)
    draft.lists[0]!.hidden = false
    draft.lists[0]!.path = '/work/alternate'
    delete draft.lists[0]!.groups[0]!.path
    made.catalog.set('fixture', [{ guid: 'L1', name: '改名后的清单', groups: [{ guid: 'G1', name: '新分组名' }, { guid: 'G0', name: '新增分组' }] },
      { guid: 'L4', name: '新增清单', groups: [] }])
    const catalog = await made.page<Account>('refresh_lists', active)
    expect(catalog.lists[0]!.groups).toEqual(first.lists[0]!.groups)
    const fresh = await made.page<Account>('refresh_lists', { ...active, groupOf: 'L1' })
    expect(fresh.lists).toMatchObject([
      { id: 'L1', name: '改名后的清单', hidden: true, path: '/work/a', groups: [
        { id: 'G1', name: '新分组名', path: '/work/alternate' }, { id: 'G9', missing: true, path: '/work/old' }, { id: 'G0', missing: false }
      ] }, { id: 'L2', missing: true }, { id: 'L3', missing: true }, { id: 'L4', missing: false, path: null }
    ])
    const merged = mergeDraft(draft, fresh)
    expect(merged.lists[0]).toMatchObject({ name: '改名后的清单', hidden: false, path: '/work/alternate' })
    expect(merged.lists[0]?.groups[0]).not.toHaveProperty('path')
    expect(mergeDraft(account('other'), fresh)).toBe(fresh)
  })
  it('同时请求只加载一次，失败保留之前数据并可重试', async () => {
    const made = setup()
    made.reject.sections = 'L1'
    await expect(made.page('refresh_lists', { ...active, groupOf: 'L1' })).rejects.toThrow('分组权限不足')
    expect(made.local.get('v4:account:fixture')).toEqual(account())
    made.reject.sections = ''
    made.calls.length = 0
    const result = await Promise.all([made.page('refresh_lists', active), made.page('refresh_lists', active)])
    expect(result[0]).toEqual(result[1])
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasklists list')).toHaveLength(2)
    expect(made.calls.filter(({ cmd }) => cmd === 'task sections list')).toHaveLength(0)
  })
  it('分页异常时不会误把全部清单标为消失', async () => {
    const made = setup()
    made.reject.badPagination = true
    await expect(made.page('refresh_lists', active)).rejects.toThrow('分页未完成')
    expect(made.local.get('v4:account:fixture')).toEqual(account())
  })
  it('切换到不同账号后，原账号刷新结果只对应原账号', async () => {
    const made = setup()
    made.catalog.set('another', [{ guid: 'L1', name: '另一个账号的同 ID', groups: [] }])
    const oldRefresh = made.page<Account>('refresh_lists', active)
    const newRefresh = made.page<Account>('refresh_lists', { profile: 'another' })
    const [old, next] = await Promise.all([oldRefresh, newRefresh])
    expect(old.lists[0]?.name).toBe('清单一')
    expect(next.lists).toMatchObject([{ name: '另一个账号的同 ID', path: null, hidden: false }])
    expect(made.local.get('v4:active')).toBe('fixture')
  })
  it('0.3 配置可预览、刷新和显式导入，旧文件读取器只被用于读取', async () => {
    const made = setup({ first: null, legacy })
    const view = await made.page<Settings>('settings')
    expect(view.legacy).toMatchObject({ profile: 'fixture', sessionField: FIELD, prefs: { start: true, archive: 7, extra: [] } })
    expect(view.account.lists[0]?.path).toBe('/work/a')
    expect(made.local.keys().length).toBe(0)
    await made.page('refresh_lists', active)
    expect(Boolean(made.local.get('v4:account:fixture'))).toBe(false)
    const draft = (await made.page<Settings>('settings')).account
    await made.page('save_settings', { draft, confirmLegacyImport: true })
    expect(made.local.get('v4:account:fixture')).toMatchObject({ legacy: true, profile: 'fixture', revision: 1 })
  })
})

describe('领取预览与重试', () => {
  it('默认保留原归属，首次确认文本字段，默认不开工、不通知', async () => {
    const made = setup()
    const plan = await made.preview()
    expect(plan).toMatchObject({ source: home, target: home, path: '/work/a', firstWrite: true, start: false })
    await expect(made.claim(plan, { confirm: false })).rejects.toThrow('请确认')
    expect(await made.claim(plan)).toMatchObject({ conversation: 'new-1', title: '测试任务', problem: null, feedback: { kind: 'linked' } })
    expect(made.fixture().get(T)?.where).toEqual([home])
    expect(made.plugin.calls.filter(({ method }) => /create|archive|send|notify|rename/.test(method)).map(({ method }) => method)).toEqual(['conversations.create'])
  })
  it('任务负责人或归属变化后使旧预览失效', async () => {
    const made = setup()
    const plan = await made.preview()
    made.fixture().get(T)!.assignees.push('changed')
    await expect(made.claim(plan)).rejects.toThrow(/已经变化|已变化/)
    expect(made.calls.some(({ cmd }) => cmd === 'task tasks patch')).toBe(false)
  })
  it('追加目标后原清单移除失败可重试，保留无关清单且只创建一次会话', async () => {
    const made = setup({ task: { where: [home, third] } })
    expect((await made.preview()).path).toBeNull()
    made.reject.remove = true
    await expect(made.claim(await made.preview({ source: home, target: second }))).rejects.toThrow('移除失败')
    expect(made.fixture().get(T)?.where).toEqual([home, third, second])
    made.reject.remove = false
    made.reject.create = true
    await expect(made.claim(await made.preview())).rejects.toThrow('没能新建会话')
    made.reject.create = false
    const plan = await made.preview()
    expect(plan).toMatchObject({ path: '/work/b', pending: true })
    await made.claim(plan)
    expect(made.fixture().get(T)?.where).toEqual([third, second])
    expect(made.calls.filter(({ cmd }) => cmd === 'task +tasklist-task-add')).toHaveLength(1)
    expect(made.chats.has('new-2')).toBe(false)
  })
  it('关联失败复用新会话，创建结果不确定时阻止重复创建', async () => {
    const made = setup()
    made.reject.patch = true
    await expect(made.claim(await made.preview())).rejects.toThrow('无写入权限')
    made.reject.patch = false
    expect(await made.claim(await made.preview())).toMatchObject({ conversation: 'new-1' })
    expect(made.chats.has('new-2')).toBe(false)
    const uncertain = setup()
    uncertain.reject.createUncertain = true
    await expect(uncertain.claim(await uncertain.preview())).rejects.toThrow('未收到创建响应')
    uncertain.reject.createUncertain = false
    await expect(uncertain.claim(await uncertain.preview())).rejects.toThrow('创建会话的结果待核实')
    expect(uncertain.chats.has('new-2')).toBe(false)
  })
  it('无清单子任务沿用上级目录，单独关联并保留独立归属', async () => {
    const made = setup()
    made.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
    const plan = await made.preview({ task: CHILD })
    expect(plan).toMatchObject({ original: [], path: '/work/a' })
    await made.claim(plan, { task: CHILD })
    expect(made.fixture().get(CHILD)?.where).toEqual([])
    expect(made.fixture().get(T)?.session).toBe('')
  })
  it('同一个确认被并发使用时只建立一个会话', async () => {
    const made = setup()
    const plan = await made.preview()
    const result = await Promise.allSettled([made.claim(plan), made.claim(plan)])
    expect(result).toMatchObject([
      { status: 'fulfilled', value: { conversation: 'new-1' } }, { status: 'fulfilled', value: { conversation: 'new-1' } }
    ])
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.create')).toHaveLength(1)
    expect(made.chats.has('new-2')).toBe(false)
  })
})

it('使用指定时区渲染日期，按清单和分组排列', async () => {
  const made = setup()
  const board = await made.page<Board>('list', active)
  expect(sections(board)).toMatchObject([{ id: 'L1', groups: [{ id: 'G1' }] }])
  const row = { ...board.rows[0]!, due: '2026-12-26' }
  const now = Date.parse('2026-12-25T17:00:00Z')
  expect(when(row, now, 'Pacific/Auckland').text).toContain('今天')
  expect(when(row, now, 'UTC').text).not.toContain('今天')
})

it('会话归档基于各任务最新状态与最后活动，与会话名无关', async () => {
  const first = account()
  first.prefs.archive = 7
  const made = setup({ first })
  const over = Date.now() - 8 * DAY
  made.fixture().get(T)!.completedAt = over
  made.fixture().get(T)!.session = '会话｜c1'
  made.fixture().set(CHILD, makeTask({ parent: T, where: [], session: '会话｜c1' }))
  made.local.set('v4:conversation:c1', { profile: 'fixture', managed: true, origin: 'page' })
  made.local.set(linkKey('fixture', T), { id: 'c1', stage: '已完成', updated: over })
  made.local.set(linkKey('fixture', CHILD), { id: 'c1', stage: '进行中', updated: over })
  await made.plugin.schedule('archive')
  expect(made.archived).toEqual([])
  made.fixture().get(CHILD)!.completedAt = over
  await made.plugin.schedule('archive')
  expect(made.archived).toEqual(['c1'])
})

it.each([7, 14, 30] as const)('稳定库自动选项严格生效并按账号隔离（归档 %s 天）', async (days) => {
  const first = account()
  const invalid = { ...first, prefs: { ...first.prefs, archive: '0', start: 'false', notify: 'false', prefix: 'false', numbering: 'true', interval: 30, oldNumberComment: 'true' } }
  const made = setup({ first, listing: 'complete' })
  made.local.set('v4:account:fixture', invalid)
  const good = account('other')
  good.prefs.archive = days
  made.local.set('v4:account:other', good)
  made.catalog.set('other', made.catalog.get(first.profile)!)
  const aged = Date.now() - (days + 1) * DAY
  for (const [profile, id] of [[first.profile, 'c1'], [good.profile, 'c2']] as const) {
    made.fixture(profile).set(CHILD, makeTask({ completedAt: aged, session: '会话｜' + id }))
    made.local.set('v4:conversation:' + id, { profile, managed: true, origin: 'page' })
    made.local.set(linkKey(profile, CHILD), { id, stage: '已完成', updated: aged })
  }
  const view = await made.page<Settings>('settings')
  expect(view.preferencesProblem).toContain('已关闭')
  expect(view.account.prefs).toMatchObject({ archive: 0, start: false, notify: false, prefix: false, numbering: false, oldNumberComment: false })
  expect((await made.page<Settings>('settings', { profile: good.profile })).preferencesProblem).toBe('')
  await made.page('refresh_lists', active)
  expect(made.local.get('v4:account:fixture')).toMatchObject({ prefs: invalid.prefs })
  await made.plugin.schedule('archive')
  await made.plugin.schedule('numbering')
  expect(made.archived).toEqual(['c2'])
  expect(made.calls.filter(({ cmd }) => /patch|\+comment/.test(cmd))).toEqual([])
  const plan = await made.preview({ source: home, target: second })
  expect(plan).toMatchObject({ start: false, numberWrite: false, oldNumberComment: null })
  await made.claim(plan)
  expect(made.plugin.calls.filter(({ method }) => ['conversations.send', 'conversations.rename', 'notify'].includes(method))).toEqual([])
  expect(made.calls.filter(({ cmd }) => /patch|\+comment/.test(cmd)).map(({ cmd }) => cmd)).toEqual(['task tasks patch'])
  const repair = (await made.page<Settings>('settings')).account
  expect((await made.page('save_settings', { draft: repair }))).toMatchObject({ prefs: repair.prefs })
  expect((await made.page<Settings>('settings')).preferencesProblem).toBe('')
  expect((await made.page<Settings>('settings', { profile: good.profile })).account).toEqual(good)
})

it.each(['pending', 'prefs'] as const)('续办时拒绝来自 %s 的异常自动标志，保留已确认关联', async (source) => {
  const first = account()
  Object.assign(first.prefs, { start: true, notify: true, numbering: true, oldNumberComment: true })
  const made = setup({ first, task: { custom: { [NUMBER]: '123' } } })
  const key = scope(first.profile) + 'pending:' + T
  made.local.set(scope(first.profile) + 'number-consent', { L1: NUMBER, L2: MOVED_NUMBER })
  made.reject.remove = true
  await expect(made.claim(await made.preview({ source: home, target: second }))).rejects.toThrow('原清单移除失败')
  expect(made.local.get(key)).toMatchObject({ start: true, notify: true, number: true, note: true })
  if (source === 'pending') {
    made.local.set(key, { ...(made.local.get(key) as object), start: 'false', notify: 1, number: 'true', note: {} })
  } else {
    made.local.set('v4:account:fixture', { ...first, prefs: { ...first.prefs, start: 'false', notify: 'false', numbering: 'true', oldNumberComment: 'true' } })
  }
  made.reject.remove = false
  const resume = await made.preview()
  expect(resume).toMatchObject({ start: false, numberWrite: false, oldNumberComment: null, pending: true })
  const linked = await made.claim(resume)
  expect(await made.claim(resume)).toMatchObject({ conversation: linked.conversation })
  expect(made.fixture().get(T)?.where).toEqual([second])
  expect(made.fixture().get(T)?.comments).toEqual([])
  expect(made.fixture().get(T)?.custom[MOVED_NUMBER]).toBeUndefined()
  expect(made.plugin.calls.filter(({ method }) => ['conversations.send', 'notify'].includes(method))).toEqual([])
  expect(made.plugin.calls.filter(({ method }) => method === 'conversations.create')).toHaveLength(1)
})

it.each([0, '30', -30, 60, 30, 120, 1440])('稳定库定时补号仅接受允许的数字间隔 %s', async (interval) => {
  const first = account()
  const made = setup({ first, listing: 'complete' })
  made.local.set('v4:account:fixture', { ...first, prefs: { ...first.prefs, numbering: true, interval } })
  made.local.set(scope(first.profile) + 'number-consent', { L1: NUMBER })
  await made.plugin.schedule('numbering')
  const enabled = interval === 30 || interval === 120 || interval === 1440
  expect(made.fixture().get(T)?.custom[NUMBER]).toBe(enabled ? '1' : undefined)
  expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(enabled ? 1 : 0)
})

it('旧候选生成的列表缓存使用当前合法的范围和编号显示', async () => {
  const first = account()
  Object.assign(first.prefs, { recent: 90, numbering: true })
  const made = setup({ first, task: { custom: { [NUMBER]: '41' } } })
  expect((await made.page<Board>('list')).rows[0]?.number).toBe(41)
  made.local.set('v4:account:fixture', { ...first, prefs: { ...first.prefs, recent: '90', numbering: 'true', zone: 'invalid' } })
  const board = await made.page<Board>('list')
  expect(board).toMatchObject({ recent: 30, zone: '', rows: [{ number: null }] })
})

describe('字段初始化与页面开工', () => {
  it('发现唯一文本字段并自动保存，写入前仍需要明确确认', async () => {
    const first = account()
    first.sessionField = ''
    const made = setup({ first })
    const discovered = await made.page<Account>('discover_session', { ...active, revision: first.revision })
    expect(discovered.sessionField).toBe(FIELD)
    expect(made.local.get('v4:account:fixture')).toMatchObject({ sessionField: FIELD })
    expect(made.calls.every(({ cmd }) => cmd === 'task custom_fields list')).toBe(true)
    await expect(made.claim(await made.preview(), { confirm: false })).rejects.toThrow('确认')
  })
  it('重名异型时保留原配置，创建后内部保存字段 ID', async () => {
    const first = account()
    first.sessionField = ''
    const made = setup({ first })
    made.fields.set('L3', [{ guid: 'wrong', name: 'Antumi 会话', type: 'number' }])
    await expect(made.page('discover_session', { ...active, revision: first.revision })).rejects.toThrow('同名')
    expect(made.local.get('v4:account:fixture')).toMatchObject({ sessionField: '' })
    made.fields.clear()
    const result = await made.page<{ account: Account }>('setup_field', { ...active, revision: first.revision, confirm: true, list: 'L1' })
    expect(result.account.sessionField).toBe('created-field')
    expect(made.local.get('v4:account:fixture')).toMatchObject({ sessionField: 'created-field' })
  })
  it('移动后用目标清单指引开工，领取时标题和任务字段不写入指引', async () => {
    const first = account()
    first.prefs.start = true
    first.prefs.prefix = true
    first.lists[1]!.guide = '目标清单工作指引'
    const made = setup({ first })
    await made.claim(await made.preview({ source: home, target: second }))
    const sent = made.plugin.calls.find(({ method }) => method === 'conversations.send')
    expect(sent?.params).toMatchObject({ text: expect.stringContaining('本会话已领取飞书待办') })
    expect(sent?.params).toMatchObject({ text: expect.stringContaining('目标清单工作指引') })
    expect(made.chats.get('new-1')?.title).toBe('[进行中] 测试任务')
    expect(made.fixture().get(T)?.session).not.toContain('目标清单工作指引')
  })
})

it('未知会话创建结果可以明确选中已有会话继续，且不重复创建', async () => {
  const made = setup()
  made.reject.createUncertain = true
  await expect(made.claim(await made.preview())).rejects.toThrow('未收到创建响应')
  made.reject.createUncertain = false
  const plan = await made.preview()
  expect(plan.recovery).toMatchObject([{ id: 'new-1' }])
  expect(await made.claim(plan, { existing: 'new-1' })).toMatchObject({ conversation: 'new-1' })
  expect(made.chats.has('new-2')).toBe(false)
  expect(made.fixture().get(T)?.session).toContain('｜new-1')
})

it('账号保存时只接受 Antumi 已用的目录并保留已定的工作指引和继承', async () => {
  const made = setup({ projects: ['/work/shared'] })
  const view = await made.page<Settings>('settings')
  view.account.prefs.guide = '自定义全局指引'
  view.account.lists[0]!.guide = ''
  view.account.lists[0]!.path = '/work/unsupported'
  await expect(made.page('save_settings', { draft: view.account })).rejects.toThrow('Antumi 已使用的项目')
  view.account.lists[0]!.path = '/work/shared'
  const saved = await made.page<Account>('save_settings', { draft: view.account })
  expect(saved.prefs.guide).toBe('自定义全局指引')
  expect(saved.lists[0]).toMatchObject({ guide: '', path: '/work/shared' })
  delete saved.lists[0]!.guide
  const inherited = await made.page<Account>('save_settings', { draft: saved })
  expect(inherited.lists[0]).not.toHaveProperty('guide')
})

describe('验收回归 · 归档和领取行', () => {
  it('活跃、未知和读任务期间复活的会话永远不请求归档，复核空闲通过后才归档', async () => {
    const first = account()
    first.prefs.archive = 7
    const made = setup({ first })
    const old = Date.now() - 8 * DAY
    const chat = made.chats.get('c1')!
    made.local.set('v4:conversation:c1', { profile: 'fixture', managed: true, origin: 'page' })
    made.local.set(linkKey('fixture', T), { id: 'c1', stage: '已完成', updated: old })
    Object.assign(made.fixture().get(T)!, { session: '原会话｜c1', completedAt: old })
    for (const state of ['running', 'starting', 'waiting', 'stopped'] as const) {
      chat.state = state
      await made.plugin.schedule('archive')
    }
    chat.state = 'idle'
    made.reject.activityDuringRead = 'c1'
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual([])
    expect(chat.state).toBe('waiting')
    chat.state = 'idle'
    chat.updatedAt = old
    made.reject.activityDuringRead = ''
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual(['c1'])
  })

  it('创建标题包含前缀且在 100 个 UTF-16 单元内，无截断的 Unicode 字素', async () => {
    const first = account()
    first.prefs.prefix = true
    const made = setup({ first, task: { title: '家族👩‍👩‍👧‍👧'.repeat(50) } })
    await made.claim(await made.preview())
    const created = made.plugin.calls.find(({ method }) => method === 'conversations.create')?.params as { title: string }
    expect(created.title.length).toBeLessThanOrEqual(100)
    expect(created.title).toMatch(/^\[进行中\] (?:家族👩‍👩‍👧‍👧)+家?族?$/u)
  })

  it('明确字段权限拒绝后可再次确认创建', async () => {
    const first = account()
    first.sessionField = ''
    const made = setup({ first })
    made.fields.clear()
    made.limits.push({ cmd: 'task custom_fields create', remaining: 1, error: new Error('403 permission denied') })
    const args = { ...active, revision: first.revision, list: 'L1', kind: 'session', confirm: true }
    await expect(made.page('setup_field', args)).rejects.toThrow('403')
    await expect(made.page('setup_field', args)).resolves.toMatchObject({ account: { sessionField: 'created-field' } })
    expect(made.calls.filter(({ cmd }) => cmd === 'task custom_fields create')).toHaveLength(2)
  })

  it('领取本身被拒，正常刷新仍显示阶段和原因，重试关联只创建一个成功会话', async () => {
    const made = setup()
    made.reject.create = true
    await expect(made.claim(await made.preview())).rejects.toThrow('项目不可用')
    expect((await made.page<Board>('list', active)).rows[0]).toMatchObject({ claimFeedback: { kind: 'failed', stage: '创建会话', message: expect.stringContaining('项目不可用') } })
    made.reject.create = false
    expect(await made.claim(await made.preview())).toMatchObject({ feedback: { kind: 'linked', conversation: 'new-1' } })
    expect(made.chats.has('new-2')).toBe(false)
  })

  it('领取成功但列表停在未领取快照时仍带原会话回执，重复确认无副作用', async () => {
    const made = setup({ listing: 'complete' })
    await made.page('list', active)
    const plan = await made.preview()
    await made.claim(plan)
    made.limits.push({ cmd: 'task tasklists tasks', remaining: 5, error: new Error('request trigger frequency limit') })
    expect(await made.page<Board>('list', active)).toMatchObject({ stale: {}, rows: [{ stage: '进行中', claimFeedback: { kind: 'linked', conversation: 'new-1' } }] })
    await made.claim(plan)
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.create')).toHaveLength(1)
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
  })

  it('预览失败不产生副作用，创建后回执丢失先核实原会话，外部抢占时提示归属', async () => {
    const made = setup()
    made.limits.push({ cmd: 'task tasks get', remaining: 1, error: new Error('请求超时') })
    await expect(made.preview()).rejects.toThrow('请求超时')
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.create')).toHaveLength(0)
    made.reject.createUncertain = true
    await expect(made.claim(await made.preview())).rejects.toThrow('未收到创建响应')
    expect(await made.page('claim_status', { task: T, verify: true })).toMatchObject({ kind: 'unknown', resume: true })
    made.fixture().get(T)!.session = '外部会话｜c2'
    expect(await made.page('claim_status', { task: T, verify: true })).toMatchObject({ kind: 'conflict', conversation: 'c2' })
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.create')).toHaveLength(1)
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(0)
  })

  it('只补发明确失败的自动开工，未知发送结果不会被重放', async () => {
    const first = account()
    first.prefs.start = true
    const made = setup({ first })
    made.reject.send = true
    expect(await made.claim(await made.preview())).toMatchObject({ feedback: { kind: 'linked', startRetry: true } })
    const changed = (await made.page<Settings>('settings')).account
    changed.prefs.start = false
    await made.page('save_settings', { draft: changed })
    made.reject.send = false
    await expect(made.page('retry_start', { task: T, confirm: false })).rejects.toThrow('确认')
    expect(await made.page('retry_start', { task: T, confirm: true })).toMatchObject({ feedback: { message: '已发送开工消息' } })
    await expect(made.page('retry_start', { task: T, confirm: true })).rejects.toThrow('没有可补发')
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.send')).toHaveLength(2)
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.create')).toHaveLength(1)
    const uncertain = setup({ first })
    uncertain.reject.sendUncertain = true
    expect(await uncertain.claim(await uncertain.preview())).toMatchObject({ feedback: { message: expect.stringContaining('待核实') } })
    await expect(uncertain.page('retry_start', { task: T, confirm: true })).rejects.toThrow('没有可补发')
    expect(uncertain.plugin.calls.filter(({ method }) => method === 'conversations.send')).toHaveLength(1)
  })

  it('已保存的异常开工状态无法补发，也不继续显示补发操作', async () => {
    const first = account()
    first.prefs.start = true
    const made = setup({ first })
    made.reject.send = true
    const result = await made.claim(await made.preview())
    expect(result.feedback?.startRetry).toBe(true)
    const key = scope(first.profile) + 'start:' + T
    made.local.set(key, { ...(made.local.get(key) as object), state: ['rejected'] })
    made.reject.send = false
    const row = (await made.page<Board>('list', { refresh: true })).rows[0]
    expect(row?.claimFeedback).toMatchObject({ conversation: result.conversation, startRetry: false })
    await expect(made.page('retry_start', { task: T, confirm: true })).rejects.toThrow('没有可补发')
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.send')).toHaveLength(1)
  })
})

it('行请求版本防止旧详情和旧子项结果覆盖刷新，并降级 SDK 不支持的链接', async () => {
  const { openableTaskUrl, requestVersions, rowFeedback } = await import('./page/board.js')
  const requests = requestVersions()
  const initial = requests.begin('family')
  const oldDetail = requests.begin('detail')
  requests.invalidate()
  const newFamily = requests.begin('family')
  expect([initial(), oldDetail(), newFamily()]).toEqual([false, false, true])
  expect(openableTaskUrl('feishu://task/detail')).toBeNull()
  expect(openableTaskUrl('https://example.test/task')).toBe('https://example.test/task')
  const made = setup()
  const row = (await made.page<Board>('list', active)).rows[0]!
  const local = { kind: 'linked' as const, stage: '已关联', conversation: 'new-1', message: '原会话' }
  expect(rowFeedback({ ...row, claimOwner: undefined }, local)).toEqual(local)
  expect(rowFeedback({ ...row, ignored: true }, local)).toBeUndefined()
})

describe('第二轮归档复验', () => {
  const mature = (made: ReturnType<typeof setup>, id = 'c1', task = T, completed = true) => {
    const time = Date.now() - 9 * DAY
    made.local.set('v4:conversation:' + id, { profile: 'fixture', origin: 'page' })
    made.local.set(linkKey('fixture', task), { id, stage: completed ? '已完成' : '已释放', updated: time })
    Object.assign(made.fixture().get(task)!, { completedAt: completed ? time : null, session: completed ? '会话｜' + id : '' })
    made.chats.get(id)!.updatedAt = time
  }
  it.each(['complete', 'partial', 'empty-fields'] as const)('无需打开列表也核验隐藏清单和未观察的关联（%s）', async (listing) => {
    const first = account()
    first.prefs.archive = 7
    first.lists[1]!.hidden = true
    const made = setup({ first, listing })
    mature(made)
    made.fixture().set(CHILD, makeTask({ where: [second], session: '外部｜c1' }))
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual([])
    expect(made.calls.some(({ cmd, params }) => cmd === 'task tasklists tasks' && params.tasklist_guid === 'L2')).toBe(true)
    if (listing !== 'complete') expect(made.calls.some(({ cmd, params }) => cmd === 'task tasks get' && params.task_guid === CHILD)).toBe(true)
  })

  it('未配置的可见清单与无清单子项也进入证据范围', async () => {
    const first = account()
    first.prefs.archive = 7
    const made = setup({ first, listing: 'complete' })
    mature(made)
    made.catalog.get('fixture')!.push({ guid: 'L4', name: '后来新增清单', groups: [] })
    made.fixture().set(CHILD, makeTask({ where: [{ list: 'L4', group: null }] }))
    made.fixture().set(OTHER, makeTask({ where: [], parent: CHILD, session: '外部｜c1' }))
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual([])
    expect(made.calls.some(({ cmd, params }) => cmd === 'task subtasks list' && params.task_guid === CHILD)).toBe(true)
  })

  it.each(['released', 'negative', 'missing', 'omitted-detail', 'paging'] as const)('关联无法验证时保留会话（%s）', async (scenario) => {
    const first = account()
    first.prefs.archive = 7
    const made = setup({ first, listing: scenario === 'omitted-detail' ? 'empty-fields' : 'complete' })
    mature(made, 'c1', T, scenario !== 'released')
    if (scenario === 'negative') made.fixture().get(T)!.completedAt = -1
    if (scenario === 'omitted-detail') made.detailFieldsOmitted.add(T)
    if (scenario === 'paging') made.reject.badPagination = true
    if (scenario === 'missing') made.catalog.set('fixture', made.catalog.get('fixture')!.slice(0, 2))
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual([])
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks get').length).toBeLessThanOrEqual(20)
  })

  it('两个到期会话共享一次账号清单核验，复核通过后归档', async () => {
    const first = account()
    first.prefs.archive = 7
    const made = setup({ first, listing: 'complete' })
    made.fixture().set(CHILD, makeTask())
    mature(made)
    mature(made, 'c2', CHILD)
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual(['c1', 'c2'])
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasklists list')).toHaveLength(4) // two scope confirmations; fixture splits all three lists into two pages
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.get')).toHaveLength(4)
  })
})

describe('第二轮领取复验', () => {
  const verify = { ...active, task: T, verify: true }

  it.each(['写入超时', 'HTTP 429 Too Many Requests\nRetry-After: 32'])('两次确认空关联后允许复用原会话（%s）', async (message) => {
    const made = setup()
    made.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error(message) })
    await expect(made.claim(await made.preview())).rejects.toThrow(/写入超时|429/)
    if (message.includes('429')) {
      await expect(made.page('claim_status', verify)).rejects.toThrow(/429.*|后可重试/)
      made.advance(33_000)
    }
    expect(await made.page('claim_status', verify)).not.toHaveProperty('resume', true)
    // A permission failure is not an empty observation.
    made.limits.push({ cmd: 'task tasks get', remaining: 1, error: new Error('403 无读取权限') })
    await expect(made.page('claim_status', verify)).rejects.toThrow('读取权限')
    expect(await made.page('claim_status', verify)).not.toHaveProperty('resume', true)
    expect(await made.page('claim_status', verify)).toMatchObject({ resume: true })
    const plan = await made.preview()
    expect(plan.retryBinding).toBe(true)
    await expect(made.claim(plan)).rejects.toThrow('待核实')
    expect(await made.claim(plan, { retryBinding: true })).toMatchObject({ conversation: 'new-1' })
    await made.claim(plan, { retryBinding: true })
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.create')).toHaveLength(1)
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(2)
  })

  it('写入延迟可见时仅续办余步，关联与发送各成功一次', async () => {
    const first = account()
    first.prefs.start = true
    const made = setup({ first })
    made.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('写入超时') })
    await expect(made.claim(await made.preview())).rejects.toThrow('写入超时')
    await made.page('claim_status', verify)
    await made.page('claim_status', verify)
    const old = await made.preview()
    made.fixture().get(T)!.session = '会话｜new-1'
    await expect(made.claim(old, { retryBinding: true })).rejects.toThrow('变化')
    expect(await made.page('claim_status', verify)).toMatchObject({ kind: 'linked', resume: true })
    await made.claim(await made.preview())
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.send')).toHaveLength(1)
  })

  it('创建结果未知时先查候选，放弃旧记录不创建或撤销已完成的移动', async () => {
    const made = setup()
    made.reject.createNotSent = true
    const start = await made.preview({ source: home, target: second })
    await expect(made.claim(start)).rejects.toThrow('创建响应超时')
    const pending = await made.preview()
    expect(pending.recovery).toEqual([])
    await expect(made.page('abandon_claim_creation', { task: T, attempt: 'old', confirm: true })).rejects.toThrow('记录已变')
    await made.page('abandon_claim_creation', { task: T, attempt: pending.attempt, confirm: true })
    expect(made.plugin.calls.filter(({ method }) => method === 'conversations.create')).toHaveLength(1)
    expect(made.fixture().get(T)?.where).toEqual([second])
    made.reject.createNotSent = false
    await made.claim(await made.preview())
    expect(made.calls.filter(({ cmd }) => cmd === 'task +tasklist-task-add')).toHaveLength(1)
  })

  it('确认放弃前出现候选时停止，验证后选择原会话', async () => {
    const made = setup()
    made.reject.createNotSent = true
    await expect(made.claim(await made.preview())).rejects.toThrow('创建响应超时')
    const plan = await made.preview()
    made.chats.set('late', { ...made.chats.get('c1')!, id: 'late', title: '测试任务', createdAt: Date.now() })
    await expect(made.page('abandon_claim_creation', { task: T, attempt: plan.attempt, confirm: true })).rejects.toThrow('发现匹配')
    const fresh = await made.preview()
    expect(fresh.recovery).toMatchObject([{ id: 'late' }])
    expect(await made.claim(fresh, { existing: 'late' })).toMatchObject({ conversation: 'late' })
  })

  it('清理前核实账号、尝试和持有者，实际持有者随后可提交及释放', async () => {
    const made = setup({ listing: 'complete' })
    made.reject.otherClaim = true
    await expect(made.claim(await made.preview())).rejects.toThrow('已被别的会话领取')
    const status = await made.page<import('./row.js').ClaimFeedback>('claim_status', verify)
    expect(status).toMatchObject({ kind: 'conflict', cleanup: true, conversation: 'c2' })
    await expect(made.page('clear_claim_conflict', { ...verify, profile: 'different', attempt: status.attempt, holder: 'c2', confirm: true })).rejects.toThrow('账号已切换')
    await expect(made.page('clear_claim_conflict', { ...verify, attempt: status.attempt, holder: 'c1', confirm: true })).rejects.toThrow('持有会话已变')
    await expect(made.page('clear_claim_conflict', { ...verify, attempt: status.attempt, holder: 'c2', confirm: true })).resolves.toEqual({ cleared: true })
    const args = { task: T, confirmed: true }
    expect(await made.call('submit_todo', { ...args, summary: '检查' }, 'c2')).toMatchObject({ stage: '待验收' })
    await made.call('release_todo', args, 'c2')
    expect((await made.page<Board>('list', active)).rows[0]).toMatchObject({ stage: '待领取', conversation: null })
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
    expect(made.archived).toEqual([])
  })

  it('最新外部归属和释放版本挡住过期的开工反馈', async () => {
    const { rowFeedback } = await import('./page/board.js')
    const made = setup({ listing: 'complete' })
    const won = await made.claim(await made.preview())
    made.fixture().get(T)!.session = '其他会话｜c2'
    const changed = (await made.page<Board>('list', { ...active, refresh: true })).rows[0]!
    expect(changed.conversation?.id).toBe('c2')
    expect(rowFeedback(changed, won.feedback)).toBeUndefined()
    await made.call('release_todo', { task: T, confirmed: true }, 'c2')
    made.limits.push({ cmd: 'task tasklists tasks', remaining: 5, error: new Error('网络暂时不可用') })
    const stale = (await made.page<Board>('list', { ...active, refresh: true })).rows[0]!
    expect(stale).toMatchObject({ stage: '待领取', conversation: null })
    expect(rowFeedback(stale, won.feedback)).toBeUndefined()
  })
})


it('手动刷新越过成功快照并发现新关联，后台自动同步标题且浏览不写飞书', async () => {
  const first = account()
  first.prefs.prefix = true
  const made = setup({ first, listing: 'complete' })
  const won = await made.claim(await made.preview())
  await made.page<Board>('list', active)
  const calls = made.calls.length
  made.fixture().set(OTHER, makeTask({ session: '外部｜' + won.conversation }))
  expect((await made.page<Board>('list', active)).rows.map(({ guid }) => guid)).toEqual([T])
  expect(made.calls).toHaveLength(calls)
  const [fresh, shared] = await Promise.all([
    made.page<Board>('list', { ...active, refresh: true }),
    made.page<Board>('list', { ...active, refresh: true })
  ])
  expect(shared.rows).toEqual(fresh.rows)
  expect(fresh.rows).toHaveLength(2)
  expect(fresh.rows.every(({ titleNotice }) => titleNotice === undefined)).toBe(true)
  expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
  await made.plugin.schedule('sync')
  expect(made.chats.get(won.conversation)?.title).toBe('[进行中 0/2] 测试任务')
  expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
})


describe('本账号的新会话智能体设置', () => {
  const creates = (made: ReturnType<typeof setup>) => made.plugin.calls.flatMap((call) =>
    call.method === 'conversations.create' ? [(call.params as { agent: string }).agent] : [])
  async function setAgent(made: ReturnType<typeof setup>, agent: 'claude' | 'codex') {
    const { account } = await made.page<Settings>('settings')
    account.prefs.agent = agent
    await made.page('save_settings', { draft: account })
  }

  it.each(['claude', 'codex'] as const)('旧档案须显式保存 %s 后才能创建新会话', async (agent) => {
    const made = setup({ first: null, legacy })
    const preview = await made.page<Settings>('settings')
    expect(preview.legacy?.prefs.agent).toBe('')
    await made.page('save_settings', { draft: preview.account, confirmLegacyImport: true })
    expect((await made.page<Settings>('settings', { profile: 'new-account' })).account.prefs.agent).toBe('')
    expect((await made.preview()).agentError).toContain('请选择并保存')
    await setAgent(made, agent)
    await made.claim(await made.preview())
    expect(creates(made)).toEqual([agent])
  })

  it('已保存的账号保留各自的智能体设置', async () => {
    const made = setup()
    const other = account('other-account')
    other.prefs.agent = 'claude'
    made.local.set('v4:account:other-account', JSON.parse(JSON.stringify(other)))
    await made.claim(await made.preview())
    const draft = (await made.page<Settings>('settings', { profile: other.profile })).account
    await made.page('save_settings', { draft })
    await made.claim(await made.preview())
    expect(creates(made)).toEqual(['codex', 'claude'])
    expect((await made.page<Settings>('settings', active)).account.prefs.agent).toBe('codex')
  })

  it('明确创建失败后切到 Codex，确认后复用移动、编号和评论回执', async () => {
    const first = account()
    first.prefs.agent = 'claude'
    first.prefs.numbering = true
    first.prefs.oldNumberComment = true
    const made = setup({ first, task: { custom: { [NUMBER]: '123' } } })
    made.local.set(scope(first.profile) + 'number-consent', { L1: NUMBER, L2: MOVED_NUMBER })
    made.reject.createError = 'catalog claude: failed: chat-catalog-spawn-failed'
    await expect(made.claim(await made.preview({ source: home, target: second }))).rejects.toThrow('chat-catalog-spawn-failed')
    const row = (await made.page<Board>('list', active)).rows[0]
    expect(row?.claimFeedback).toMatchObject({ kind: 'failed', chooseAgent: true, message: expect.stringMatching(/Claude Code.*设置.*新会话使用/) })
    const before = await made.preview()
    expect(before.agent).toBe('claude')
    await setAgent(made, 'codex')
    made.reject.createError = ''
    await expect(made.claim(before)).rejects.toThrow('设置已变化')
    const after = await made.preview()
    expect(after.agent).toBe('codex')
    const result = await made.claim(after)
    expect((await made.claim(after)).conversation).toBe(result.conversation)
    expect(creates(made)).toEqual(['claude', 'codex'])
    expect(made.fixture().get(T)?.comments).toEqual(['原编号：清单一 #123'])
    expect(made.calls.filter(({ cmd, data }) => cmd === 'task tasks patch' && data.task?.custom_fields?.some(({ guid }: { guid: string }) => guid === MOVED_NUMBER))).toHaveLength(1)
    expect(made.calls.filter(({ cmd }) => cmd === 'task +tasklist-task-add')).toHaveLength(1)
  })

  it.each([true, false])('未知或已建会话保留旧智能体并只续办（回执未知 %s）', async (unknown) => {
    const first = account()
    first.prefs.agent = 'claude'
    const made = setup({ first })
    if (unknown) made.reject.createUncertain = true
    else made.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('403 无写入权限') })
    await expect(made.claim(await made.preview())).rejects.toThrow(/创建响应|写入权限/)
    await setAgent(made, 'codex')
    const after = await made.preview()
    expect(after.agent).toBe('claude')
    if (unknown) {
      expect(after.recovery).toMatchObject([{ id: 'new-1' }])
      await expect(made.claim(after)).rejects.toThrow('选择核对过的已有会话')
    }
    expect(await made.claim(after, unknown ? { existing: 'new-1' } : {})).toMatchObject({ conversation: 'new-1' })
    expect(creates(made)).toEqual(['claude'])
  })
})


it('预览失败的本地提示不会盖住之后的工具领取，也不会跨账号使用', async () => {
  const { rowFeedback } = await import('./page/board.js')
  const made = setup({ listing: 'complete' })
  const before = (await made.page<Board>('list', active)).rows[0]!
  made.limits.push({ cmd: 'task tasks get', remaining: 1, error: new Error('403 无读取权限') })
  await expect(made.preview()).rejects.toThrow('读取权限')
  const old = { kind: 'failed' as const, stage: '预览领取', message: '403 无读取权限', version: before.claimVersion }
  expect(rowFeedback(before, old)).toEqual(old)
  await made.call('claim_todo', { task: T, confirmed: true, confirm_field: true }, 'c2')
  const next = (await made.page<Board>('list', { ...active, refresh: true })).rows[0]!
  expect(next.conversation?.id).toBe('c2')
  expect(rowFeedback(next, old)).toBeUndefined()
  await expect(made.page('claim_status', { task: T, profile: 'other', verify: true })).rejects.toThrow('账号已切换')
})


describe('Antumi 智能体清单', () => {
  const dsh = { kind: 'dsh', label: 'DeepSeek Harness', ready: true, disabled: false }
  const profileId = '00000000-0000-4000-8000-000000000004'
  const saved = { id: profileId, name: '审查配置', agent: 'dsh', model: 'model-test', capability: 'readOnly' as const }
  const hostCreates = (made: ReturnType<typeof setup>) => made.plugin.calls.filter(({ method }) => method === 'conversations.create')

  it('只有 DSH 可用时预选其真实名称，创建只传 dsh', async () => {
    const first = account()
    first.prefs.agent = ''
    const made = setup({ first, agentList: { agents: [dsh], saved: [], teams: [{ id: 'fixture-team', name: '测试团队' }] } })
    const catalog = await made.page<import('./row.js').AgentCatalog>('list_agents')
    expect(catalog.choices).toMatchObject([{ kind: 'dsh', label: 'DeepSeek Harness' }])
    const unset = await made.preview()
    expect(unset.agentError).toMatch(/保存/)
    await expect(made.claim(unset)).rejects.toThrow('保存')
    await made.page('save_settings', { draft: { ...first, prefs: { ...first.prefs, agent: 'dsh' } } })
    const plan = await made.preview()
    expect(plan).toMatchObject({ agent: 'dsh', agentLabel: 'DeepSeek Harness', agentError: '' })
    await made.claim(plan)
    expect(hostCreates(made)).toHaveLength(1)
    expect(hostCreates(made)[0]?.params).toMatchObject({ agent: 'dsh' })
    expect(hostCreates(made)[0]?.params).not.toHaveProperty('profileId')
  })

  it('多个选项需要选择；已保存的智能体只把 profileId 交给宿主，刷新不写设置', async () => {
    const first = account()
    first.prefs.agent = ''
    const made = setup({ first, agentList: { agents: [dsh], saved: [saved], teams: [] } })
    const unselected = await made.preview({ source: home, target: second })
    await expect(made.claim(unselected)).rejects.toThrow('请选择并保存')
    expect(made.calls.filter(({ cmd }) => cmd === 'task +tasklist-task-add')).toHaveLength(0)
    const draft = structuredClone(first)
    draft.prefs.agent = `profile:${profileId}`
    await made.page('list_agents')
    expect(draft.prefs.agent).toBe(`profile:${profileId}`)
    expect((await made.page<Settings>('settings')).account.prefs.agent).toBe('')
    await made.page('save_settings', { draft })
    expect(await made.preview()).toMatchObject({ agent: `profile:${profileId}`, agentLabel: saved.name })
    await made.claim(await made.preview())
    expect(hostCreates(made)[0]?.params).toMatchObject({ profileId })
    expect(hostCreates(made)[0]?.params).not.toHaveProperty('agent')
    expect(hostCreates(made)[0]?.params).not.toHaveProperty('model')
  })

  it.each(['disabled', 'deleted', 'denied'] as const)('不可用时在移动和会话创建前停止并允许查看设置（%s）', async (scenario) => {
    const first = account()
    first.prefs.agent = scenario === 'deleted' ? `profile:${profileId}` : 'dsh'
    const made = setup({ first, agentList: { agents: [{ ...dsh, disabled: scenario === 'disabled' }], saved: [], teams: [] } })
    made.reject.agents = scenario === 'denied'
    const plan = await made.preview({ source: home, target: second })
    expect(plan.agentError).toMatch(/停用|删除|不可用/)
    await expect(made.claim(plan)).rejects.toThrow('新会话使用')
    expect(hostCreates(made)).toHaveLength(0)
    expect(made.fixture().get(T)?.where).toEqual([home])
    expect((await made.page<Board>('list', active)).rows).toHaveLength(1)
    const draft = (await made.page<Settings>('settings')).account
    expect(await made.page('save_settings', { draft })).toMatchObject({ profile: 'fixture' })
  })

  it('同引擎同名配置使未知会话回执无法区分，禁止关联或放弃后盲建', async () => {
    const first = account()
    first.prefs.agent = `profile:${profileId}`
    const made = setup({ first, agentList: { agents: [dsh], saved: [saved, { ...saved, id: '00000000-0000-4000-8000-000000000005' }], teams: [] } })
    made.reject.createUncertain = true
    await expect(made.claim(await made.preview())).rejects.toThrow('未收到创建响应')
    const plan = await made.preview()
    expect(plan).toMatchObject({ recovery: [], recoveryBlocked: true })
    await expect(made.claim(plan, { existing: 'new-1' })).rejects.toThrow('无法区分')
    await expect(made.page('abandon_claim_creation', { task: T, attempt: plan.attempt, confirm: true })).rejects.toThrow('发现匹配')
    expect(hostCreates(made)).toHaveLength(1)
  })
})

describe('第三轮归档范围核验', () => {
  const epoch = Date.now() - 8 * DAY
  const guid = (index: number) => '22222222-2222-4222-8222-' + String(index).padStart(12, '0')
  function candidate(made: ReturnType<typeof setup>, id: string, task: string) {
    made.local.set('v4:conversation:' + id, { profile: 'fixture', origin: 'page' })
    made.local.set(linkKey('fixture', task), { id, stage: '已完成', updated: epoch })
    made.fixture().set(task, makeTask({ completedAt: epoch, session: '归档对象｜' + id }))
    made.chats.get(id)!.updatedAt = epoch
  }
  it.each(['new-binding', 'empty-summary'] as const)('发现扫描间改绑或空摘要矛盾时保留会话（%s）', async (scenario) => {
    const first = account(); first.prefs.archive = 7
    const made = setup({ first, listing: scenario === 'empty-summary' ? 'null-fields' : 'complete', pageSize: 50 })
    candidate(made, 'c1', T)
    made.fixture().set(CHILD, makeTask({ session: scenario === 'empty-summary' ? '已有关系｜c1' : '' }))
    if (scenario === 'new-binding') made.inspect.beforeGet = (task) => {
      if (task === T) made.fixture().get(CHILD)!.session = '新关系｜c1'
    }
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual([])
    expect(made.local.get(scope('fixture') + 'archive-progress')).toMatch(/变化|不一致/)
  })
  it.each(['child', 'root-without-proof', 'root-versioned', 'old-summary-conflict'] as const)
  ('末次核验发现读取之间的关联变化或历史矛盾（%s）', async (scenario) => {
    const first = account(); first.prefs.archive = 7
    const omitted = scenario === 'root-without-proof' || scenario === 'old-summary-conflict'
    const made = setup({ first, listing: omitted ? 'empty-fields' : 'complete', pageSize: 50 })
    candidate(made, 'c1', T)
    if (scenario === 'old-summary-conflict') {
      made.fixture().set(CHILD, makeTask({ completedAt: epoch }))
      made.inspect.detail = (row) => row.guid === CHILD ? { ...row, completed_at: 0, custom_fields: [{ guid: FIELD, text_value: '恢复关联｜c1' }] } : row
    } else {
      if (scenario === 'child') made.fixture().set(CHILD, makeTask())
      const where = scenario === 'child' ? { parent: CHILD, where: [] } : {}
      made.fixture().set(OTHER, makeTask({ ...where, ...(scenario === 'root-versioned' ? { version: '1000' } : {}) }))
      made.fixture().set(THIRD, makeTask(where))
      const reads: string[] = []
      made.inspect.beforeGet = (task) => {
        reads.push(task)
        if (task === THIRD && reads.includes(OTHER)) {
          made.fixture().get(OTHER)!.session = '末次挂入｜c1'
          if (scenario === 'root-versioned') made.fixture().get(OTHER)!.version = '2000'
        }
      }
    }
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual([])
    expect((await made.page<Settings>('settings')).archiveProblem).toMatch(/变化|不一致/)
    if (scenario === 'root-without-proof') expect(made.calls.filter(({ cmd, params }) => cmd === 'task tasks get' && params.task_guid === OTHER)).toHaveLength(2)
    if (scenario === 'child') expect(made.calls.filter(({ cmd }) => cmd === 'task subtasks list')).toHaveLength(2)
  })
  it('21 条关联和稍后的单项会话均能归档', async () => {
    const first = account(); first.prefs.archive = 7
    const made = setup({ first, listing: 'complete', pageSize: 50 })
    candidate(made, 'c1', T); candidate(made, 'c2', CHILD)
    for (let i = 0; i < 20; i++) made.fixture().set(guid(i), makeTask({ completedAt: epoch, session: '历史｜c1' }))
    await made.plugin.schedule('archive')
    expect(made.archived.slice().sort()).toEqual(['c1', 'c2'])
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks get')).toHaveLength(44)
  })
  it('大到无法在本轮安全复查的会话保留，后面的单项候选仍完成', async () => {
    const first = account(); first.prefs.archive = 7
    const made = setup({ first, listing: 'complete', pageSize: 50 })
    candidate(made, 'c1', T); candidate(made, 'c2', CHILD)
    for (let i = 0; i < 140; i++) made.fixture().set(guid(i), makeTask({ completedAt: epoch, session: '历史｜c1' }))
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual(['c2'])
    expect((await made.page<Settings>('settings')).archiveProblem).toContain('已保留并轮转')
    await made.plugin.schedule('archive')
    expect(made.archived).toEqual(['c2'])
  })
  it.each([
    [21, 'empty-fields'], [50, 'empty-fields'], [100, 'empty-fields'], [24, 'complete'], [2200, 'complete'], [50, 'no-children'], [100, 'complete']
  ] as const)('有界核验推进 %i 条/张（%s）', async (size, listing) => {
    const first = account(); first.prefs.archive = 7; first.prefs.prefix = true
    const made = setup({ first, listing, pageSize: 50 })
    candidate(made, 'c1', T)
    if (size === 24) for (let i = 3; i < size; i++) made.catalog.get('fixture')!.push({ guid: 'list-' + i, name: '清单', groups: [] })
    else for (let i = 0; i < size; i++) made.fixture().set(guid(i), makeTask({ ...(size > 100 ? { completedAt: epoch } : {}),
      ...(size === 100 && listing === 'complete' ? { version: '1000' } : {}) }))
    const title = await made.call('sync_todo_title', { confirmed: true })
    expect(title.titleProblem).toBeNull()
    expect(made.chats.get('c1')!.title).toMatch(/^\[已完成\]/)
    const before = made.calls.length
    const start = performance.now()
    await made.plugin.schedule('archive')
    const duration = Math.round(performance.now() - start)
    const deferred = size === 100 && listing === 'empty-fields'
    expect(made.archived).toEqual(deferred ? [] : ['c1'])
    const end = made.calls.length
    const virtual = made.timeline.at(-1)!.at - made.timeline[before]!.at
    await made.plugin.schedule('archive')
    if (deferred) {
      expect(made.archived).toEqual([])
      expect((await made.page<Settings>('settings')).archiveProblem).toContain('人工核对')
    } else expect(made.calls).toHaveLength(end)
    console.info(JSON.stringify({ size, listing, titleRequests: before, archiveRequests: end - before, virtualMs: virtual, wallMs: duration, repeatRequests: made.calls.length - end }))
  })
})

it('持续省略关联字段提供具体恢复步骤，预览与确认不会重复写入', async () => {
  const made = setup({ listing: 'complete' })
  made.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('关联超时') })
  await expect(made.claim(await made.preview())).rejects.toThrow('关联超时')
  made.fixture().get(T)!.field = false
  const reply = await made.page<import('./row.js').ClaimFeedback>('claim_status', { task: T, verify: true })
  expect(reply).toMatchObject({ kind: 'unknown', stage: '写入会话关联', attempt: expect.any(String),
    version: expect.any(Number), sequence: expect.any(Number), message: expect.stringContaining('字段、清单挂载及访问权限') })
  expect(reply.resume).toBeFalsy()
  expect(await made.page('claim_status', { task: T })).toEqual(reply)
  expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
})

it('重复核实时拒绝旧尝试版本，外部已完成返回可持久展示的终态', async () => {
  const made = setup({ listing: 'complete' })
  made.reject.createNotSent = true
  await expect(made.claim(await made.preview())).rejects.toThrow('创建响应超时')
  const info = await made.page<import('./row.js').ClaimFeedback>('claim_status', { task: T, verify: true })
  expect(info).toMatchObject({ resume: true, version: expect.any(Number), sequence: expect.any(Number), attempt: expect.any(String) })
  const before = made.calls.length
  expect(await made.page('claim_status', { task: T, verify: true, version: (info.version ?? 1) - 1 })).toEqual(info)
  expect(made.calls).toHaveLength(before)
  made.fixture().get(T)!.completedAt = Date.now()
  const terminal = await made.page('claim_status', { task: T, verify: true, version: info.version, attempt: info.attempt })
  expect(terminal).toMatchObject({ terminal: true, message: '任务已完成', version: info.version, sequence: (info.sequence ?? 0) + 1 })
})

describe('会话链接', () => {
  const id = '27d16c27-d9f4-4078-925f-8598ffcc1234'
  it('仅核对本机会话，拒绝非法、已删除及其他档案的目标', async () => {
    const m = setup({ chats: [id] })
    const open = (conversation: string, profile = 'fixture') => m.page('open', { conversation, profile })
    expect(await open(id)).toEqual({ id })
    await expect(open(id, 'another')).rejects.toThrow('账号已切换')
    await expect(open(id + '/redirect')).rejects.toThrow('会话标识')
    await expect(m.page('open', { conversation: id, visibility: 'expired' })).rejects.toThrow('范围已变化')
    m.chats.delete(id)
    expect(await open(id)).toEqual({ unavailable: true })
    expect(m.plugin.calls.some(c => c.method === 'notify')).toBe(false)
    expect(m.calls).toHaveLength(0)
  })

  it.each([true, false])('领取成功通知仍遵循设置 %s', async notify => {
    const first = account()
    first.prefs.notify = notify
    const m = setup({ first })
    const won = await m.claim(await m.preview())
    const sent = m.plugin.calls.filter(c => c.method === 'notify')
    expect(sent).toHaveLength(notify ? 1 : 0)
    if (notify) expect(sent[0]!.params).toMatchObject({ open: { kind: 'conversation', id: won.conversation } })
  })
})
