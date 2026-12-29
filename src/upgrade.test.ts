import { setImmediate } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { scope } from './config.js'
import type { Account, Board, Settings } from './row.js'
import { serial } from './storage.js'
import { account, CHILD, legacy, makeTask, setup, T } from './test-setup.js'

it.each(['HTTP 429 Too Many Requests\nRetry-After: 40', '模拟读取超时'])('首次读取失败保留旧版导入入口（%s）', async (error) => {
  const made = setup({ first: null, legacy })
  made.limits.push({ cmd: 'task tasklists tasks', remaining: 1, error: new Error(error) })
  expect(await made.page('list')).toMatchObject({ loadError: expect.stringContaining(error.split('\n')[0]!), writeAccess: { reason: 'legacy_import_required' } })
  expect(made.calls.filter(({ cmd }) => cmd === 'task tasklists tasks')).toHaveLength(error.startsWith('HTTP 429') ? 1 : 2)
  const { account: draft } = await made.page<Settings>('settings')
  await made.page('save_settings', { draft, confirmLegacyImport: true })
  made.limits.push({ cmd: 'task tasklists tasks', remaining: 1, error: new Error('导入后读取超时') })
  if (error.startsWith('HTTP')) await expect(made.page('list', { refresh: true })).rejects.toThrow(/429/)
  else expect(await made.page('list', { refresh: true })).toMatchObject({ stale: { message: expect.stringContaining('超时') }, rows: [{ guid: T }] })
  expect((await made.page<Settings>('settings')).legacy).toBeNull()
})

it('大列表回执显示省略条数，详情按实际转义后长度裁剪', async () => {
  const text = '"\\\u0001\n'.repeat(21000)
  const made = setup({ first: null, legacy, listing: 'complete', pageSize: 50, task: { description: text } })
  for (let i = 0; i < 180; i++) made.fixture().set(`77777777-2222-4333-8444-${String(i).padStart(12, '0')}`, makeTask({ title: text.slice(0, 500) }))
  const list = await made.call('list_todos', { all: true })
  expect(list.total).toBe(181)
  expect(list.tasks.length + list.omitted).toBe(181)
  expect(list.omitted).toBeGreaterThan(0)
  for (const response of [list, await made.call('read_todo', { task: T })]) {
    expect(JSON.stringify(response).length).toBeLessThanOrEqual(50_000)
    expect(response).toMatchObject({ note: expect.stringContaining('超出'), next: expect.any(String), writeAccess: { reason: 'legacy_import_required' } })
  }
})

it('旧版预览在空任务列表、刷新和已缓存响应中均说明只读原因', async () => {
  const made = setup({ first: null, legacy })
  made.fixture().clear()
  const access = { reason: 'legacy_import_required', next: expect.stringContaining('确认导入并保存') }
  for (const refresh of [false, false, true]) expect(await made.page<Board>('list', { refresh })).toMatchObject({ rows: [], writeAccess: access })
  made.limits.push({ cmd: 'task tasklists tasks', remaining: 1, error: new Error('HTTP 429 Too Many Requests\nRetry-After: 40') })
  expect(await made.page<Board>('list', { refresh: true })).toMatchObject({ rows: [], stale: expect.any(Object), writeAccess: access })
  made.advance(41_000)
  expect(await made.call('list_todos', { all: true })).toMatchObject({ tasks: [], ignored: 0, writeAccess: access })
  expect(made.local.get('v4:active')).toBeUndefined()
})

it('工具详情保留结构化只读原因，包括长正文回执', async () => {
  const made = setup({ first: null, legacy, task: { description: '长内容'.repeat(20_000) } })
  expect(await made.call('read_todo', { task: T })).toMatchObject({ id: T, note: expect.stringContaining('超出'),
    writeAccess: { reason: 'legacy_import_required', next: expect.stringContaining('设置 → 连接') } })
  made.fixture().get(T)!.description = '简短正文'
  expect(await made.call('read_todo', { task: T })).toMatchObject({ description: '简短正文', writeAccess: { reason: 'legacy_import_required' } })
})

it('导入确认绑定预览来源，智能体目录权限不足仍可保存及使用已有会话', async () => {
  const made = setup({ first: null, legacy, task: { session: '原会话｜c1' } })
  made.reject.agents = true
  const { account: draft } = await made.page<Settings>('settings')
  const { legacySource, ...unbound } = draft
  expect(legacySource).toBeTruthy()
  await expect(made.page('save_settings', { draft: unbound, confirmLegacyImport: true })).rejects.toThrow('已变化或不可读取')
  expect(made.local.get('v4:active')).toBeUndefined()
  await made.page('save_settings', { draft, confirmLegacyImport: true })
  await made.call('comment_todo', { task: T, text: '原会话写入', confirmed: true })
  expect(made.fixture().get(T)?.comments).toEqual(['原会话写入'])
  expect(made.plugin.calls.every(({ method }) => method !== 'agents.list' && method !== 'conversations.create')).toBe(true)
})

it('读取和写入途中设置更新时报告版本冲突，并保留其他窗口的新值', async () => {
  const first = account()
  const made = setup({ first, task: { session: '原会话｜c1' } })
  const key = 'v4:account:' + first.profile
  const current = { ...first, revision: 1, prefs: { ...first.prefs, guide: '新值' } }
  made.inspect.beforeGet = () => made.local.set(key, current)
  await expect(made.call('read_todo', { task: T })).rejects.toThrow(/^待办范围已变化，请重新读取$/)
  made.inspect.beforeGet = () => {}
  expect(await made.call('read_todo', { task: T })).toMatchObject({ id: T, guide: expect.stringContaining('新值') })
  let entered!: () => void
  let release!: () => void
  const ready = new Promise<void>((resolve) => { entered = resolve })
  const done = new Promise<void>((resolve) => { release = resolve })
  const lock = serial({ dataDir: made.dataDir, signal: new AbortController().signal }, scope(first.profile), async () => {
    entered()
    await done
  })
  await ready
  const command = made.call('update_todo', { task: T, title: '不能重放', confirmed: true })
  const validation = expect(command).rejects.toThrow('其他窗口更新')
  try {
    await setImmediate()
    made.local.set(key, { ...current, revision: 2 })
  } finally { release(); await lock }
  await validation
  await expect(made.page('save_settings', { draft: current })).rejects.toThrow('其他窗口更新')
  expect(made.local.get(key)).toMatchObject({ revision: 2, prefs: { guide: '新值' } })
  expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toEqual([])
})

it('确认导入一次后原会话可以继续写入，新建会话仍等待明确选择智能体', async () => {
  const made = setup({ first: null, legacy, listing: 'complete', task: { session: '原会话｜c1' } })
  const command = { task: T, confirmed: true }
  made.fixture().set(CHILD, makeTask())
  const before = await made.page<Settings>('settings')
  expect(before.account).toMatchObject({ revision: 0, prefs: { start: true, archive: 7, agent: '' } })
  await expect(made.call('comment_todo', { ...command, text: '已核对' })).rejects.toThrow('确认导入并保存')
  expect(made.fixture().get(T)?.comments).toEqual([])
  await expect(made.page('save_settings', { draft: before.account })).rejects.toThrow('确认导入并保存')
  expect(made.local.get('v4:active')).toBeUndefined()

  before.account.prefs.start = false
  before.account.prefs.archive = 0
  before.account.prefs.prefix = false
  const saved = await made.page<Account>('save_settings', { draft: before.account, confirmLegacyImport: true })
  expect(saved).toMatchObject({ profile: legacy.profile, revision: 1, sessionField: legacy.session_field, prefs: { start: false, archive: 0, agent: '' } })
  expect(made.calls.filter(({ cmd }) => /patch|comment/.test(cmd))).toEqual([])
  expect(made.plugin.calls.filter(({ method }) => /create|send|archive|notify/.test(method))).toEqual([])
  expect((await made.page<Board>('list')).writeAccess).toBeUndefined()
  expect((await made.page<Settings>('settings')).legacy).toBeNull()
  expect((await made.preview({ task: CHILD })).agentError).toContain('请选择并保存')

  await expect(made.call('update_todo', { task: T, title: '不允许' })).rejects.toThrow('明确授权')
  await expect(made.call('update_todo', { ...command, title: '不允许' }, 'c2')).rejects.toThrow('别的会话')
  await expect(made.call('claim_todo', { ...command, task: CHILD })).rejects.toThrow('先确认')
  await made.call('comment_todo', { ...command, text: '已核对' })
  await made.call('comment_todo', { ...command, text: '已核对' })
  await made.call('update_todo', { ...command, title: '核对结果' })
  for (let i = 0; i < 2; i++) await made.call('claim_todo', { ...command, task: CHILD, confirm_field: true })
  await made.call('submit_todo', { ...command, summary: '请验收' })
  expect(made.fixture().get(T)).toMatchObject({ title: '核对结果', comments: ['已核对'] })
  expect(made.fixture().get(CHILD)?.session).toMatch(/｜c1$/)
  expect(await made.call('read_todo', { task: T })).toMatchObject({ stage: '待验收', review: '请验收' })
  expect(made.calls.filter(({ cmd }) => cmd === 'task tasks patch')).toHaveLength(2)
  expect(made.plugin.calls.filter(({ method }) => method === 'conversations.create')).toEqual([])
})
