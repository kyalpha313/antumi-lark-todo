import type { PluginPageContext } from '@antumi/plugin-sdk'
import { afterEach, expect, it, vi } from 'vitest'
import manifest from '../manifest.json' with { type: 'json' }
import { createSchedules } from './archive.js'
import { createPages } from './pages.js'
import { createTools } from './tools.js'
import { pushPageBadge } from './page-badge.js'
import { account, CHILD, home, makeTask, OTHER, second, setup, T, THIRD } from './test-setup.js'
import type { Board, ProfileMetadata } from './row.js'

afterEach(() => vi.restoreAllMocks())

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

// SDK 0.22's testing host only accepts methods it knows. Exercise the actual
// handlers with a narrow synthetic host, retaining the same local transport.
function fixture(options: Parameters<typeof setup>[0] = {}) {
  const m = setup({ listing: 'complete', pageSize: 50, ...options })
  const badges: Array<number | 'error' | null> = []
  const port = {
    has: (method: string): boolean => method === 'ui.setPageBadge',
    send: async (value: typeof badges[number]) => { badges.push(value) },
    async call(method: string, params: { id: string; page: string; value: typeof badges[number] }) {
      if (method === 'ui.setPageBadge' && params.page === 'todos') return port.send(params.value)
      if (method === 'conversations.list') return { conversations: [...m.chats.values()], total: m.chats.size }
      if (method === 'conversations.get') return { conversation: m.chats.get(params.id) }
      if (method === 'conversations.rename') return { ok: true }
      throw new Error('unexpected host call ' + method)
    }
  }
  const context = { dataDir: m.dataDir, host: port, signal: new AbortController().signal,
    settings: {}, secrets: {}, locale: 'zh-CN' } as unknown as PluginPageContext
  const schedules = createSchedules(m.lark, m.transport, options.profileReader)
  const pages = createPages(m.lark, async () => null, m.transport, options.profileReader).todos!
  const tools = createTools(m.lark, async () => null, m.transport, options.profileReader)
  const page = async (method: string, args = {}) => await pages[method]!(args, context)
  const snapshot = async () => await page('list', { client: true, snapshot: true }) as Board
  const schedule = async (name = 'sync') => await schedules[name]!(context)
  const tool = async (name: 'claim_todo' | 'submit_todo' | 'finish_todo') =>
    tools[name]({ task: T, confirmed: true, confirm_field: true, summary: '合成验收' }, { ...context, conversationId: 'c1' })
  return { ...m, port, context, badges, page, schedule, snapshot, tool }
}

it('只订阅页面事件，旧宿主没有角标能力时不调用新方法，失败也不阻断写入、编号或归档', async () => {
  expect(manifest.contributes.events).toEqual(['request.waiting', 'turn.ended'])
  expect(manifest.contributes.pages[0]).not.toHaveProperty('sidebarPosition')
  const m = fixture()
  m.port.has = () => false
  await m.schedule()
  await m.snapshot()
  expect(m.badges).toEqual([])
  m.port.has = method => method === 'ui.setPageBadge'
  let attempts = 0
  m.port.send = async () => { attempts++; throw new Error('拒绝推送') }
  await m.schedule()
  await m.page('ignore', { task: T })
  expect((await m.snapshot()).rows).toHaveLength(0)
  expect(attempts).toBeGreaterThan(0)
  const before = attempts
  await m.schedule('archive')
  await m.schedule('numbering')
  expect(attempts).toBe(before)
})

it('角标复用顶层投影，多清单、已领取只算一次，忽略后子项独立计数，恢复后合并', async () => {
  const m = fixture({ task: { where: [home, second] } })
  m.fixture().set(CHILD, makeTask({ parent: T, where: [home, second], session: '已领｜c1' }))
  m.fixture().set(OTHER, makeTask({ parent: T, where: [], session: '已领｜c2' }))
  m.fixture().set(THIRD, makeTask({ parent: T, where: [] }))
  await m.schedule()
  expect(m.badges).toEqual([1])
  const n = m.calls.length
  const batch = await m.page('ignore', { task: T }) as { tasks: string[]; undo: string }
  expect(batch.tasks).toEqual([T, THIRD])
  expect(m.badges.at(-1)).toBe(2)
  expect((await m.snapshot()).rows).toHaveLength(2)
  await m.page('restore', batch)
  expect(m.badges.at(-1)).toBe(1)
  expect(m.calls.slice(n).filter(c => c.cmd === 'task tasklists tasks')).toHaveLength(0)
})

it('会话工具在页面关闭时也直接推送，已领取计入，清零用 null', async () => {
  const m = fixture()
  await m.schedule()
  await m.tool('claim_todo')
  await m.tool('submit_todo')
  await m.tool('finish_todo')
  expect(m.badges).toEqual([1, 1, 1, null])
})

it('首批不报假数，完整后续批沿用旧数，切换可见范围和档案先清空', async () => {
  const m = fixture({ pageSize: 1 })
  const add = (from: number) => {
    for (let i = from; i < from + 22; i++) m.fixture().set('77777777-2222-4333-8444-' + String(i).padStart(12, '0'), makeTask())
  }
  add(1)
  await m.schedule()
  expect(m.badges).toEqual([null])
  await m.schedule()
  expect(m.badges.at(-1)).toBe(23)
  add(23)
  await m.page('list', { client: true, refresh: true })
  expect(m.badges.at(-1)).toBe(23)
  const draft = account()
  draft.lists[0]!.hidden = true
  await m.page('save_settings', { draft })
  expect(m.badges.slice(-2)).toEqual([null, null])
  const next = account('other')
  m.local.set('v4:account:other', next)
  await m.page('save_settings', { draft: next })
  expect(m.badges.slice(-2)).toEqual([null, 1])
})

it('单条异常仍计数，短期限流保留旧数，连续三次无进度显示错误，恢复后更新', async () => {
  const m = fixture({ listing: 'section' })
  m.inspect.beforeGet = () => { throw new Error('403') }
  await m.schedule()
  expect(m.badges).toEqual([1])
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  m.limits.push({ cmd: 'task tasklists tasks', remaining: 3, error: new Error('429 Too Many Requests\nRetry-After: 600') })
  for (let i = 0; i < 4; i++) {
    now += 900_000
    m.advance(900_000)
    await m.schedule()
  }
  expect(m.badges).toEqual([1, 1, 1, 'error', 1])
})

it('身份过期立即报错，同名身份不复用旧值，重新授权后恢复', async () => {
  let identity = 'local'
  let tokenStatus: ProfileMetadata['tokenStatus'] = 'valid'
  const m = fixture({ first: { ...account(), profileIdentity: identity }, profileReader: async () => [
    { identity, profile: 'fixture', active: true, label: '合成', tokenStatus }
  ] })
  await m.schedule()
  tokenStatus = 'expired'
  await expect(m.snapshot()).rejects.toThrow('登录状态')
  expect(m.badges.at(-1)).toBe('error')
  tokenStatus = 'valid'
  identity = 'other'
  await m.schedule()
  expect(m.badges.at(-1)).toBe('error')
  identity = 'local'
  await m.schedule()
  expect(m.badges.at(-1)).toBe(1)
})

it('旧请求在途切换档案，后续推送在锁内使用当前档案，迟到的快照不覆盖新数', async () => {
  const m = fixture()
  await m.schedule()
  const start = gate()
  const release = gate()
  m.port.send = async value => { start.resolve(); await release.promise; m.badges.push(value) }
  const old = pushPageBadge(m.context)
  await start.promise
  m.local.setMany([['v4:active', 'other'], ['v4:account:other', account('other')]])
  const latest = pushPageBadge(m.context)
  release.resolve()
  await Promise.all([old, latest])
  expect(m.badges.at(-1)).toBeNull()
  await expect(m.page('list', { profile: 'fixture', client: true, snapshot: true })).rejects.toThrow('账号已切换')
  expect(m.badges.at(-1)).toBeNull()
})

it('写前核实发现 401 时立即停用旧角标，后续快照不再暴露旧数据', async () => {
  const m = fixture()
  await m.schedule()
  m.limits.push({ cmd: 'task tasks get', remaining: 1, error: new Error('HTTP 401 unauthorized') })
  await expect(m.page('ignore', { task: T })).rejects.toThrow(/401/)
  expect(m.badges.at(-1)).toBe('error')
  expect(await m.snapshot()).toMatchObject({ rows: [], sync: { paused: true } })
})

it('宿主迟迟不返回时让出锁，迟到回执按最新范围修正一次', async () => {
  const m = fixture()
  await m.schedule()
  const release = gate()
  const repaired = gate()
  m.port.send = async value => {
    if (value === 1) await release.promise
    m.badges.push(value)
    if (m.badges.length >= 4) repaired.resolve()
  }
  await pushPageBadge(m.context)
  await m.page('ignore', { task: T })
  expect(m.badges.at(-1)).toBeNull()
  release.resolve()
  await repaired.promise
  expect(m.badges).toEqual([1, null, 1, null])
})

it.each(['detail', 'family', 'preview'])('%s 收到 401 立即撤下快照，暂停时不能读旧缓存，主动刷新可以恢复', async method => {
  const m = fixture()
  m.fixture().set(CHILD, makeTask({ parent: T }))
  await m.schedule()
  const before = await m.snapshot()
  m.limits.push({ cmd: method === 'family' ? 'task subtasks list' : 'task tasks get', remaining: 1, error: new Error('HTTP 401 unauthorized') })
  await expect(m.page(method, { task: T, refresh: true, visibility: before.visibility })).rejects.toThrow(/401/)
  expect(m.badges.at(-1)).toBe('error')
  const n = m.calls.length
  for (const mode of ['open', 'done', 'ignored'])
    expect(await m.page('list', { client: true, snapshot: true, mode })).toMatchObject({ rows: [], sync: { paused: true } })
  await expect(m.page('family', { task: T, snapshot: true })).rejects.toThrow('授权')
  await m.schedule()
  expect(m.calls).toHaveLength(n)
  const after = await m.page('list', { client: true, refresh: true }) as Board
  expect(after.visibility).not.toBe(before.visibility)
  expect(after.rows).toHaveLength(1)
  expect(after.sync?.pending).toBe(true)
  expect(m.badges.at(-1)).toBeNull()
  await m.schedule()
  expect(m.badges.at(-1)).toBe(1)
})

it('单条 403 不暂停档案，其他任务、角标和同步时间保持不变', async () => {
  const m = fixture()
  m.fixture().set(OTHER, makeTask())
  await m.schedule()
  const before = await m.snapshot()
  m.limits.push({ cmd: 'task tasks get', remaining: 1, error: new Error('HTTP 403 unauthorized for this task') })
  await expect(m.page('detail', { task: T })).rejects.toThrow(/403/)
  expect(await m.snapshot()).toMatchObject({ syncedAt: before.syncedAt, visibility: before.visibility, sync: { error: false } })
  expect(m.badges.at(-1)).toBe(2)
})

it.each([false, true])('在途读取迟到 401 不暂停新范围，切换档案 %s', async switched => {
  const m = fixture()
  await m.schedule()
  const start = gate()
  const resume = gate()
  m.reply.after = async args => {
    if (args.slice(0, 3).join(' ') !== 'task tasks get') return
    start.resolve()
    await resume.promise
    throw new Error('HTTP 401 unauthorized')
  }
  const old = m.page('detail', { task: T })
  await start.promise
  const draft = account(switched ? 'other' : 'fixture')
  if (switched) m.local.set('v4:account:other', draft)
  else draft.lists[1]!.hidden = true
  try { await m.page('save_settings', { draft }) } finally { resume.resolve() }
  await expect(old).rejects.toThrow()
  expect((await m.snapshot()).sync?.paused).toBeFalsy()
  expect(m.badges.at(-1)).toBe(1)
})

it('忽略期间变为已完成或外部会话持有，批量撤销使用新摘要，未完成与最近完成各自正确', async () => {
  const m = fixture()
  m.fixture().set(OTHER, makeTask())
  await m.schedule()
  for (const task of [T, OTHER]) await m.page('ignore', { task })
  m.fixture().get(T)!.completedAt = Date.now() - 1000
  m.fixture().get(OTHER)!.session = '外部会话｜c2'
  await m.page('list', { client: true, refresh: true })
  await m.schedule()
  const n = m.calls.length
  await m.page('restore', { tasks: [T, OTHER, OTHER] })
  expect(m.badges.at(-1)).toBe(1)
  expect((await m.snapshot()).rows).toMatchObject([{ guid: OTHER, stage: '进行中', conversation: { id: 'c2' } }])
  expect(await m.page('list', { client: true, snapshot: true, mode: 'done' })).toMatchObject({ rows: [{ guid: T, stage: '已完成' }] })
  expect(m.calls).toHaveLength(n)
})

it('移出可见清单后撤销不泄露旧行或新标题，保留脱敏恢复入口', async () => {
  const first = account()
  first.lists[1]!.hidden = true
  const m = fixture({ first })
  await m.schedule()
  const { undo } = await m.page('ignore', { task: T }) as { undo: string }
  m.fixture().get(T)!.where = [second]
  m.fixture().get(T)!.title = '隐藏标题'
  await m.page('list', { client: true, refresh: true })
  const n = m.calls.length
  expect(await m.page('restore', { tasks: [T], undo })).toEqual({ restored: [], skipped: 1 })
  expect(m.badges.at(-1)).toBeNull()
  expect((await m.snapshot()).rows).toHaveLength(0)
  const masked = await m.page('list', { client: true, snapshot: true, mode: 'ignored' }) as Board
  expect(masked.rows).toMatchObject([{ guid: T, url: null }])
  expect(JSON.stringify(masked)).not.toMatch(/测试任务|隐藏标题/)
  expect(m.calls.slice(n).map(c => c.cmd)).toEqual(['task tasks get'])
})

it('旧标记无变更日志，完整摘要可直接恢复，过期撤销不能覆盖新标记', async () => {
  const m = fixture()
  m.local.set('v4:profile:fixture:ignored', { [T]: { undo: 'previous', title: '旧标题', url: null } })
  await m.schedule()
  const n = m.calls.length
  await m.page('restore', { tasks: [T], undo: 'obsolete' })
  expect((await m.snapshot()).rows).toHaveLength(0)
  await m.page('restore', { tasks: [T] })
  expect(m.badges.at(-1)).toBe(1)
  expect((await m.snapshot()).rows).toMatchObject([{ guid: T, title: '测试任务' }])
  expect(m.calls).toHaveLength(n)
})

it('批量恢复遇到未知归属或详情 403 时保留全部标记，后续仅补读指定任务', async () => {
  const m = fixture({ listing: 'partial' })
  m.fixture().set(OTHER, makeTask())
  await m.schedule()
  for (const task of [T, OTHER]) await m.page('ignore', { task })
  await m.page('list', { client: true, refresh: true })
  const n = m.calls.length
  m.inspect.beforeGet = guid => { if (guid === T) throw new Error('HTTP 403 forbidden') }
  await expect(m.page('restore', { tasks: [T, OTHER] })).rejects.toThrow(/403/)
  expect(m.badges.at(-1)).toBeNull()
  expect((await m.snapshot()).rows).toHaveLength(0)
  m.inspect.beforeGet = () => {}
  m.inspect.detail = row => ({ ...row, tasklists: undefined })
  await expect(m.page('restore', { tasks: [T] })).rejects.toThrow('归属不明')
  m.inspect.detail = row => row
  await m.page('restore', { tasks: [T] })
  expect((await m.snapshot()).rows).toMatchObject([{ guid: T }])
  expect(m.calls.slice(n).every(c => c.cmd === 'task tasks get')).toBe(true)
})

it('子项摘要缺失后补读遭遇 401 时不能降级成单行异常', async () => {
  const m = fixture()
  m.fixture().set(CHILD, makeTask({ parent: T }))
  await m.schedule()
  m.inspect.childSummary = row => ({ ...row, custom_fields: undefined })
  m.inspect.beforeGet = id => { if (id === CHILD) throw new Error('HTTP 401 unauthorized') }
  await expect(m.page('family', { task: T, refresh: true })).rejects.toThrow(/401/)
  expect(m.badges.at(-1)).toBe('error')
  expect((await m.snapshot()).rows).toHaveLength(0)
})

it('同名档案已通过主动刷新恢复时，早于失效的迟到请求不能再次停用', async () => {
  const m = fixture()
  await m.schedule()
  const sent = gate()
  const release = gate()
  m.reply.after = async args => {
    if (args.slice(0, 3).join(' ') !== 'task tasks get') return
    sent.resolve()
    await release.promise
    throw new Error('HTTP 401 unauthorized')
  }
  const old = m.page('detail', { task: T })
  await sent.promise
  try {
    m.limits.push({ cmd: 'task tasks get', remaining: 1, error: new Error('HTTP 401 unauthorized') })
    await expect(m.page('preview', { task: T })).rejects.toThrow(/401/)
    expect(m.badges.at(-1)).toBe('error')
    await m.page('list', { client: true, refresh: true })
  } finally { release.resolve() }
  await expect(old).rejects.toThrow()
  expect((await m.snapshot()).sync?.paused).toBeFalsy()
  await m.schedule()
  expect(m.badges.at(-1)).toBe(1)
  expect((await m.snapshot()).rows).toHaveLength(1)
})

it('忽略后超过短时复用窗口，恢复只核实本项及无独立归属的上级', async () => {
  const m = fixture()
  m.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
  await m.schedule()
  await m.page('ignore', { task: T, children: [CHILD] })
  const n = m.calls.length
  const later = Date.now() + 30_000
  vi.spyOn(Date, 'now').mockReturnValue(later)
  m.advance(30_000)
  m.fixture().get(CHILD)!.session = '合成外部｜c2'
  await m.page('restore', { tasks: [CHILD] })
  expect((await m.snapshot()).rows).toMatchObject([{ guid: CHILD, location: home, stage: '进行中', conversation: { id: 'c2' } }])
  expect(m.badges.at(-1)).toBe(1)
  expect(m.calls.slice(n).map(c => c.cmd)).toEqual(['task tasks get', 'task tasks get'])
})

it.each([
  ['inbox_detail', 'task tasks get'],
  ['inbox_detail', 'task subtasks list'],
  ['inbox_comments', 'api GET /open-apis/task/v2/comments'],
  ['ignore', 'task subtasks list']
] as const)('%s 中 %s 返回 401 时撤下全部旧行和数字，不写忽略标记', async (method, cmd) => {
  const m = fixture()
  m.fixture().set(CHILD, makeTask({ parent: T }))
  await m.schedule()
  expect(m.badges.at(-1)).toBe(1)
  m.limits.push({ cmd, remaining: 1, error: new Error('HTTP 401 unauthorized') })
  await expect(m.page(method, { task: T, family: true, refresh: true })).rejects.toThrow(/401/)
  const board = await m.snapshot()
  expect(board.sync?.paused).toBe(true)
  expect(board.rows).toEqual([])
  expect(m.badges.at(-1)).toBe('error')
  expect(m.local.get('v4:profile:fixture:ignored')).toBeUndefined()
})

it('旧范围的单条预览迟到，不能清掉新范围内已经确认的行变更', async () => {
  const m = fixture()
  m.fixture().set(OTHER, makeTask({ title: '新范围保留的任务' }))
  await m.schedule()
  const start = gate(), resume = gate()
  m.reply.after = async args => {
    if (args.slice(0, 3).join(' ') !== 'task tasks get') return
    m.reply.after = async () => {}
    start.resolve()
    await resume.promise
  }
  const old = m.page('inbox_detail', { task: T })
  await start.promise
  const key = 'v4:profile:fixture:board-changes'
  const draft = account()
  draft.lists[1]!.hidden = true
  try {
    await m.page('save_settings', { draft })
    await m.page('ignore', { task: OTHER })
  } finally { resume.resolve() }
  const current = m.local.get(key)
  expect(current).toHaveProperty(['entries', OTHER])
  await expect(old).rejects.toThrow(/范围已变化|设置已在其他窗口更新/)
  expect(m.local.get(key)).toEqual(current)
})
