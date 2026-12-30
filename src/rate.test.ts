import { describe, expect, it, vi } from 'vitest'
import { rateLimit } from './rate.js'
import type { Account, Board, Family, Settings } from './row.js'
import { account, CHILD, makeTask, setup, T } from './test-setup.js'

const active = { profile: 'fixture' }
const raw = '飞书操作失败：request trigger frequency limit'

describe('飞书读取节流与恢复', () => {
  it('原始限流文字触发有限退避，随后恢复，且同账号请求按启用间隔发送', async () => {
    const made = setup({ listing: 'complete' })
    made.limits.push({ cmd: 'task tasklists tasks', remaining: 1, error: new Error(raw) })
    expect((await made.page<Board>('list', active)).rows).toMatchObject([{ guid: T }])
    expect(made.timeline[1]!.at - made.timeline[0]!.at).toBeGreaterThanOrEqual(1200)
    expect(made.timeline.every(({ at }, index, entries) => !index || at - entries[index - 1]!.at >= 320)).toBe(true)
  })

  it('持续限流全批停止，已有成功列表保留并标明冷却，可在后续重试恢复', async () => {
    const made = setup({ listing: 'complete' })
    const old = await made.page<Board>('list', active)
    const cacheKey = 'v4:profile:fixture:read-board:open'
    made.local.set(cacheKey, { ...(made.local.get(cacheKey) as object), at: 0 })
    const count = made.calls.length
    made.limits.push({ cmd: 'task tasklists tasks', remaining: 100, error: new Error(raw) })
    const failed = await made.page<Board>('list', active)
    expect(made.calls.length - count).toBe(3)
    expect(failed).toMatchObject({ rows: old.rows.map(({ claimOwner: _, ...row }) => row), stale: { message: expect.stringContaining(raw), retryAt: expect.any(Number) } })
    made.limits.length = 0
    const recovered = await made.page<Board>('list', active)
    expect(recovered.rows).toMatchObject(old.rows.map(({ observed: _, ...row }) => row))
    expect(recovered.stale).toBeUndefined()
    expect(made.timeline[count + 3]!.at).toBeGreaterThanOrEqual(failed.stale!.retryAt!)
  })

  it('并发同视图合并、短时刷新复用，缺失会话和分组时按需核实', async () => {
    const made = setup({ listing: 'partial' })
    for (let i = 0; i < 12; i++) made.fixture().set(`11111111-2222-4333-8444-${String(i).padStart(12, '0')}`, makeTask())
    const boards = await Promise.all(Array.from({ length: 4 }, () => made.page<Board>('list', active)))
    expect(boards.map(({ rows }) => rows.length)).toEqual([13, 13, 13, 13])
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasklists tasks')).toHaveLength(4)
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks get')).toHaveLength(13)
    expect(boards[0]?.rows.find(({ guid }) => guid === T)).toMatchObject({ verified: true })
    await made.page('list', active)
    expect(made.calls).toHaveLength(17)
    await made.page('detail', { ...active, task: T })
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks get')).toHaveLength(14)
    const before = made.calls.length
    await made.claim(await made.preview())
    expect(made.calls.slice(before).filter(({ cmd }) => cmd === 'task tasks get').length).toBeGreaterThanOrEqual(4)
  })

  it('子任务并发读取合并并复用完整列表行；家族字段完整时不逐条补读', async () => {
    const made = setup({ listing: 'complete' })
    made.fixture().set(CHILD, makeTask({ parent: T, where: [] }))
    const [a, b] = await Promise.all([made.page<Family>('family', { ...active, task: T }), made.page<Family>('family', { ...active, task: T })])
    expect(a).toEqual(b)
    expect(a.rows).toMatchObject([{ guid: CHILD }])
    expect(made.calls.filter(({ cmd, params }) => cmd === 'task tasks get' && params.task_guid === CHILD)).toHaveLength(0)
    expect(made.calls.filter(({ cmd }) => cmd === 'task subtasks list')).toHaveLength(1)
  })

  it('遵守长 Retry-After，冷却只限当前账号，首次失败不会冒充空清单', async () => {
    const made = setup({ listing: 'complete' })
    made.limits.push({ cmd: 'task tasklists tasks', profile: 'fixture', remaining: 100,
      error: { error: { code: 429, message: '请求过密', headers: { 'Retry-After': '120' } } } })
    await expect(made.page('list', active)).rejects.toThrow('请求过密')
    expect(made.calls.filter(({ profile }) => profile === 'fixture')).toHaveLength(1)
    made.local.set('v4:account:other', account('other'))
    made.local.set('v4:active', 'other')
    expect((await made.page<Board>('list', { profile: 'other' })).rows).toHaveLength(1)
    await expect(made.page('list', active)).rejects.toThrow('账号已切换')
  })

  it('清单和分组持续失败不替换前次目录或草稿，可核对后重新刷新', async () => {
    const made = setup()
    const before = (await made.page<Settings>('settings')).account
    made.catalog.set('fixture', [{ guid: 'new', name: '新清单', groups: [] }])
    made.limits.push({ cmd: 'task tasklists list', remaining: 20, error: new Error(raw) })
    await expect(made.page('refresh_lists', active)).resolves.toMatchObject({ discovering: true })
    expect(made.calls.length).toBeLessThanOrEqual(2)
    expect((await made.page<Settings>('settings')).account.lists).toEqual(before.lists)
    made.limits.length = 0
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_000)
    try {
      made.advance(300_000)
      await made.plugin.schedule('sync')
    } finally { now.mockRestore() }
    expect((await made.page<Account>('refresh_lists', { ...active, poll: true, revision: before.revision })).lists).toMatchObject([{ missing: true }, { missing: true }, { missing: true }, { id: 'new', missing: false }])
  })

  it('写请求限流后不会自动重放，用户确认重试前先读取已成功的关联', async () => {
    const made = setup()
    made.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error(raw), afterWrite: true })
    await expect(made.call('claim_todo', { task: T, confirmed: true, confirm_field: true })).rejects.toThrow('frequency limit')
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
    await made.call('claim_todo', { task: T, confirmed: true })
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(1)
  })
})

it('识别 HTTP 与飞书结构化限流以及服务端建议等待时间', () => {
  expect(rateLimit('request trigger frequency limit')?.source).toBe('request trigger frequency limit')
  expect(rateLimit({ error: { code: 99991400, msg: 'QPS', retry_after_ms: 1250 } })?.waitMs).toBe(1250)
  expect(rateLimit({ status: 429, headers: { 'Retry-After': '2' } })?.waitMs).toBe(2000)
  expect(rateLimit('permission denied')).toBeNull()
})

it('冷却等待可中止，取消后不会继续发送排队的读取', async () => {
  const { regulatedLark } = await import('./rate.js')
  const made = setup()
  const controller = new AbortController()
  const { signal } = controller
  const adapter = { dataDir: made.dataDir, signal } as Parameters<typeof regulatedLark>[0]
  let calls = 0
  const gated = regulatedLark(adapter, 'cancel-test', async () => { calls++; throw new Error(raw) }, { clock: {
    now: Date.now, jitter: () => 0, spacing: 320, duration: 43_000, async pause(_ms, waitSignal) {
      controller.abort()
      waitSignal.throwIfAborted()
    }
  } })
  await expect(gated(['task', 'tasks', 'get'], signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(calls).toBe(1)
})

describe('验收回归 · 预算、并发与精简列表', () => {
  it('并发同视图连续限流只启一轮，原文与重试时刻相同', async () => {
    const made = setup({ listing: 'complete' })
    made.limits.push({ cmd: 'task tasklists tasks', remaining: 99, error: new Error(raw) })
    const results = await Promise.allSettled(Array.from({ length: 3 }, () => made.page('list', active)))
    expect(results.every(({ status }) => status === 'rejected')).toBe(true)
    expect(made.calls.filter(({ cmd }) => cmd === 'task tasklists tasks')).toHaveLength(3)
    expect(new Set(results.map((item) => item.status === 'rejected' ? item.reason.message : ''))).toHaveProperty('size', 1)
  })

  it('识别文本 Retry-After，超过页面剩余预算立即原样返回且不等待重放', async () => {
    const made = setup()
    made.limits.push({ cmd: 'task tasklists tasks', remaining: 1, error: new Error('HTTP 429 Too Many Requests\nRetry-After: 32\n' + raw) })
    await expect(made.page('list', active)).rejects.toThrow(/request trigger frequency limit[\s\S]*可重试/)
    expect(made.calls).toHaveLength(1)
    expect(made.local.get('v4:rate:fixture')).toMatchObject({ retryAt: made.timeline[0]!.at + 32_000 })
    expect(rateLimit('HTTP 429 Too Many Requests\nRetry-After: 20\n' + raw)?.waitMs).toBe(20_000)
  })

  it('精简分页保留全部 GUID；完整摘要无需逐条回查', async () => {
    const first = account()
    first.lists[0]!.groups.push({ id: 'remote-group', name: '远端组', missing: false, path: '/remote' })
    const makeMany = (fixture: ReturnType<typeof setup>) => {
      for (let index = 0; index < 60; index++) fixture.fixture().set('77777777-2222-4333-8444-' + String(index).padStart(12, '0'), makeTask())
    }
    const summary = setup({ first, listing: 'complete' })
    makeMany(summary)
    expect((await summary.call('list_todos')).tasks).toHaveLength(61)
    expect(summary.calls.filter(({ cmd }) => cmd === 'task tasks get')).toHaveLength(0)
    const sparse = setup({ first })
    makeMany(sparse)
    let board = await sparse.page<Board>('list', active)
    expect(board.rows).toHaveLength(61)
    expect(board.nextBatch).toBeTruthy()
    for (let i = 0; board.nextBatch && i < 10; i++)
      board = await sparse.page<Board>('list', { ...active, nextBatch: board.nextBatch })
    expect(board.partial).toBeFalsy()
    expect(board.rows).toHaveLength(61)
    expect(board.rows.every(row => row.verified)).toBe(true)
    expect(sparse.calls.filter(({ cmd }) => cmd === 'task tasklists tasks')).toHaveLength(4)
    expect(sparse.calls.filter(({ cmd }) => cmd === 'task tasks get')).toHaveLength(61)
  })

  it('两页的 60 条无清单子项复用同一个父项，权限失败作为错误返回', async () => {
    const made = setup({ listing: 'complete' })
    for (let index = 0; index < 60; index++) made.fixture().set('77777777-2222-4333-8444-' + String(index).padStart(12, '0'), makeTask({ parent: T, where: [] }))
    const family = await made.page<Family>('family', { task: T })
    expect(family).toMatchObject({ total: 60, complete: true })
    expect(family.rows.every((row) => row.location?.list === 'L1')).toBe(true)
    expect(made.calls.filter(({ cmd, params }) => cmd === 'task tasks get' && params.task_guid === T)).toHaveLength(1)
    made.limits.push({ cmd: 'task subtasks list', remaining: 1, error: new Error('403 权限不足') })
    await expect(made.page('family', { task: T, refresh: true })).rejects.toThrow('权限不足')
    expect(await made.page('family', { task: T, refresh: true })).toMatchObject({
      ...family, rows: family.rows.map(({ observed: _, ...row }) => row)
    })
  })

  it('旧快照按最新隐藏、分组位置和忽略范围过滤', async () => {
    const made = setup({ listing: 'complete' })
    made.fixture().set(CHILD, makeTask({ where: [{ list: 'L2', group: 'G2' }] }))
    await made.page('list', active)
    const data = await made.page<Settings>('settings')
    data.account.lists[0]!.hidden = true
    await made.page('save_settings', { draft: data.account })
    made.limits.push({ cmd: 'task tasklists tasks', remaining: 99, error: new Error(raw) })
    const board = await made.page<Board>('list', { ...active, refresh: true })
    expect(board).toMatchObject({ stale: {}, lists: [{ hidden: true }, {}, {}] })
    expect(board.rows.map(({ guid }) => guid)).toEqual([CHILD])
  })
})
