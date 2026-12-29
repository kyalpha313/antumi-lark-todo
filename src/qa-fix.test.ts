import { expect, it } from 'vitest'
import { DAY, scope, type Context } from './config.js'
import { profileGuard } from './profiles.js'
import { guardedLark, regulatedLark, type Transport } from './rate.js'
import type { Account, ProfileMetadata } from './row.js'
import { account, CHILD, FIELD, legacy, makeTask, NUMBER, setup, T } from './test-setup.js'
import { linkKey, work } from './work.js'

const selected = { task: T, confirmed: true }
const boundAccount = () => ({ ...account(), profileIdentity: 'subject-A' })
const meta = (change: Partial<ProfileMetadata> = {}): ProfileMetadata =>
  ({ profile: 'fixture', identity: 'subject-A', label: '档案甲', active: true, tokenStatus: 'valid', ...change })
const writes = (made: ReturnType<typeof setup>) => made.calls.filter(({ cmd }) => /patch|\+comment|custom_fields (?:create|add)/.test(cmd))
const hostWrites = (made: ReturnType<typeof setup>) =>
  made.plugin.calls.filter(({ method }) => /conversations\.(?:create|send|rename|archive)|notify/.test(method))
const viewChanged = '待办范围已变化，请重新读取'

function holdReply(made: ReturnType<typeof setup>, command: string) {
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>((resolve) => { entered = resolve })
  const waiting = new Promise<void>((resolve) => { release = resolve })
  made.reply.after = async (args) => {
    if (args.slice(0, 3).join(' ') !== command) return
    made.reply.after = async () => {} // Only hold the original request. Initialization is independent.
    entered()
    await waiting
  }
  return { started, release }
}

it.each([false, true])('未绑定会话丢弃切换前的列表（长回执 %s）', async (long) => {
  const made = setup({ listing: 'complete', pageSize: 200 })
  const oldTitle = '原档案标题'
  made.fixture().get(T)!.title = oldTitle
  if (long) for (let i = 0; i < 170; i++) {
    const guid = T.slice(0, -4) + i.toString(16).padStart(4, '0')
    made.fixture().set(guid, makeTask({ title: oldTitle + '一'.repeat(240) }))
  }
  made.local.set('v4:account:other', account('other'))
  made.fixture('other').get(T)!.title = '切换后的标题'
  if (long) expect(await made.call('list_todos', { all: true })).toMatchObject({ omitted: expect.any(Number), note: expect.stringContaining('超出') })
  const { started, release } = holdReply(made, 'task tasklists tasks')
  const rejected = expect(made.call('list_todos', { all: true })).rejects.toThrow(new RegExp('^' + viewChanged + '$'))
  try {
    await started
    await made.page('save_settings', { draft: account('other') })
  } finally { release() }
  await rejected
  expect((await made.call('list_todos', { all: true })).tasks.map(({ title }: { title: string }) => title)).toEqual(['切换后的标题'])
})

it.each(['隐藏清单', '会话项目', '会话绑定'] as const)('列表在途变更%s时要求重新读取', async (change) => {
  const made = setup({ listing: 'complete' })
  const { started, release } = holdReply(made, 'task tasklists tasks')
  const rejected = expect(made.call('list_todos')).rejects.toThrow(new RegExp('^' + viewChanged + '$'))
  try {
    await started
    if (change === '隐藏清单') {
      const draft = account()
      draft.lists[0]!.hidden = true
      await made.page('save_settings', { draft })
    } else if (change === '会话项目') {
      made.chats.get('c1')!.projects = ['/work/b']
    } else {
      made.local.set('v4:account:other', account('other'))
      made.local.set('v4:conversation:c1', { profile: 'other', managed: false })
    }
  } finally { release() }
  await rejected
  if (change !== '会话绑定') expect((await made.call('list_todos')).tasks).toEqual([])
})

it.each([false, true])('切换期间丢弃原正文，已绑定会话仍使用原档案（绑定 %s）', async (bound) => {
  const made = setup({ task: { title: '原任务', description: '原正文'.repeat(23_000) } })
  made.local.set('v4:account:other', account('other'))
  made.fixture('other').get(T)!.title = '新任务'
  if (bound) made.local.set('v4:conversation:c1', { profile: 'fixture', managed: false })
  const { started, release } = holdReply(made, 'task tasks get')
  const pending = made.call('read_todo', { task: T })
  const assertion = bound ? expect(pending).resolves.toMatchObject({ title: '原任务', note: expect.stringContaining('超出') })
    : expect(pending).rejects.toThrow(new RegExp('^' + viewChanged + '$'))
  try {
    await started
    await made.page('save_settings', { draft: account('other') })
  } finally { release() }
  await assertion
  expect((await made.call('read_todo', { task: T })).title).toBe(bound ? '原任务' : '新任务')
})

it('旧配置不变仍可读且有只读提示，旧配置来源在途变化时丢弃详情', async () => {
  let source = legacy
  const made = setup({ first: null, legacyReader: async () => source })
  expect(await made.call('list_todos')).toMatchObject({ tasks: [{ id: T }], writeAccess: { reason: 'legacy_import_required' } })
  expect(await made.call('read_todo', { task: T })).toMatchObject({ id: T, writeAccess: { reason: 'legacy_import_required' } })
  const { started, release } = holdReply(made, 'task tasks get')
  const rejected = expect(made.call('read_todo', { task: T })).rejects.toThrow(viewChanged)
  try {
    await started
    source = { ...legacy, session_field: 'another-field' }
  } finally { release() }
  await rejected
})

it('按 GUID 精确读取仍以飞书权限为准，已知任务无需符合列表或会话项目范围', async () => {
  const first = account()
  first.lists[0]!.hidden = true
  const made = setup({ first, projects: ['/work/b'] })
  expect((await made.call('list_todos', { all: true })).tasks).toEqual([])
  expect(await made.call('read_todo', { task: T })).toMatchObject({ id: T, title: '测试任务' })
})

it.each(['expired', 'replaced', 'unavailable', 'no-provider'] as const)('已绑定档案失效时页面与工具拒绝副作用（%s）', async (scenario) => {
  let invalid = false
  const profileReader = async () => {
    if (invalid && scenario === 'unavailable') throw new Error('合成发现失败')
    return [meta(invalid ? scenario === 'replaced' ? { identity: 'subject-B' } : { tokenStatus: 'expired' } : {})]
  }
  const first = boundAccount()
  const made = scenario === 'no-provider' ? setup() : setup({ first, profileReader })
  const preview = await made.preview()
  if (scenario === 'no-provider') made.local.set('v4:account:fixture', first)
  invalid = true
  made.fixture().set(CHILD, makeTask({ session: '已有会话｜c1' }))
  const denied = /档案|登录/
  await expect(made.claim(preview)).rejects.toThrow(denied)
  await expect(made.call('comment_todo', { ...selected, task: CHILD, text: '不得发送' })).rejects.toThrow(denied)
  await expect(made.call('update_todo', { ...selected, task: CHILD, title: '不得修改' })).rejects.toThrow(denied)
  await expect(made.call('submit_todo', { ...selected, task: CHILD, summary: '不得落库' })).rejects.toThrow(denied)
  await expect(made.call('claim_todo', { ...selected, confirm_field: true })).rejects.toThrow(denied)
  expect(writes(made)).toEqual([])
  expect(hostWrites(made)).toEqual([])
  expect(made.local.get(linkKey(first.profile, CHILD))).toBeUndefined()
})

it('已绑定档案有效时页面和会话工具可操作，切换后会话仍使用绑定档案', async () => {
  const first = boundAccount()
  first.prefs.start = true
  const made = setup({ first, profileReader: async () => [meta()] })
  const { conversation } = await made.claim(await made.preview())
  made.local.set('v4:account:other', account('other'))
  made.local.set('v4:active', 'other')
  await made.call('comment_todo', { ...selected, text: '确认的评论' }, conversation)
  expect(made.fixture().get(T)?.comments).toEqual(['确认的评论'])
  expect(hostWrites(made).map(({ method }) => method)).toEqual(['conversations.create', 'conversations.send'])
})

it.each(['create', 'add'] as const)('准备字段期间更换同名身份时停止%s', async (kind) => {
  const first = boundAccount()
  const made = setup({ first, profileReader: async () => [meta({ identity })] })
  let identity = 'subject-A'
  if (kind === 'create') {
    first.sessionField = ''
    made.local.set('v4:account:fixture', first)
    made.fields.clear()
  } else made.fields.delete('L1')
  const args = { profile: first.profile, revision: first.revision, kind: 'session', list: 'L1', confirm: true }
  made.reply.after = async (cmd) => {
    if (cmd[1] === 'custom_fields' && cmd[2] === 'list') identity = 'subject-B'
  }
  await expect(made.page('setup_field', args)).rejects.toThrow('档案身份')
  expect(writes(made)).toEqual([])
  expect(made.local.get('v4:account:fixture')).toEqual(first)
  identity = 'subject-A'
  made.reply.after = async () => {}
  expect(await made.page('setup_field', args)).toMatchObject({ account: { sessionField: kind === 'create' ? 'created-field' : FIELD } })
  expect(writes(made).map(({ cmd }) => cmd)).toEqual(['task custom_fields ' + kind])
})

it('建字段已发出后身份失效时保留待核实状态，恢复身份后只查找原字段', async () => {
  let identity = 'subject-A'
  const first = { ...boundAccount(), sessionField: '' }
  const made = setup({ first, profileReader: async () => [meta({ identity })] })
  made.fields.clear()
  made.reply.after = async (cmd) => {
    if (cmd.slice(0, 3).join(' ') === 'task custom_fields create') identity = 'subject-B'
  }
  const args = { profile: first.profile, revision: first.revision, kind: 'session', list: 'L1', confirm: true }
  await expect(made.page('setup_field', args)).rejects.toThrow(/结果待核实.*档案身份/)
  expect(made.local.get('v4:account:fixture')).toEqual(first)
  expect(made.local.get(scope(first.profile) + 'field:session:L1')).toBe(true)
  identity = 'subject-A'
  expect(await made.page('setup_field', args)).toMatchObject({ account: { sessionField: 'created-field' } })
  expect(writes(made)).toHaveLength(1)
})

it.each(['create', 'bind', 'verify'] as const)('领取在%s阶段失去身份时保留原尝试且不开工', async (stage) => {
  let identity = 'subject-A'
  const first = boundAccount()
  first.prefs.start = true
  let afterPatch = false
  let checksAfterPatch = 0
  const made = setup({ first, profileReader: async () => {
    if (stage === 'verify' && afterPatch && ++checksAfterPatch >= 2) identity = 'subject-B'
    return [meta({ identity })]
  } })
  if (stage === 'create') made.reply.afterCreate = () => { identity = 'subject-B' }
  else made.reply.after = async (cmd) => {
    if (cmd.slice(0, 3).join(' ') !== 'task tasks patch') return
    afterPatch = true
    if (stage === 'bind') identity = 'subject-B'
  }
  await expect(made.claim(await made.preview())).rejects.toThrow(/结果待核实.*档案身份/)
  expect(hostWrites(made).map(({ method }) => method)).toEqual(['conversations.create'])
  expect(made.local.get(scope(first.profile) + 'pending:' + T)).toMatchObject(stage === 'create' ? { creating: true } : { id: 'new-1' })
  expect(writes(made)).toHaveLength(stage === 'create' ? 0 : 1)
  identity = 'subject-A'
  if (stage !== 'create') {
    afterPatch = false
    await expect(made.preview()).rejects.toThrow(/授权已失效/)
    await made.page('list', { client: true, refresh: true })
    expect(await made.claim(await made.preview())).toMatchObject({ conversation: 'new-1' })
    expect(writes(made)).toHaveLength(1)
    expect(hostWrites(made).map(({ method }) => method)).toEqual(['conversations.create', 'conversations.send'])
  }
})

it('在限流等待中身份更换时没有派发写入', async () => {
  const made = setup()
  const context = { dataDir: made.dataDir, signal: new AbortController().signal } as Context
  let identity = 'subject-A'
  let now = Date.now()
  const transport: Transport = (scoped, profile, run, options) => regulatedLark(scoped, profile, run, {
    ...options, clock: { now: () => now, spacing: 320, duration: 50_000, jitter: () => 0,
      pause: async (ms) => { now += ms; identity = 'subject-B' } }
  })
  const dispatched: string[] = []
  const run = guardedLark(context, 'fixture', async (args) => {
    dispatched.push(args[2]!)
    return {}
  }, transport, profileGuard(context, boundAccount(), async () => [meta({ identity })]))
  await run(['task', 'tasks', 'get'], context.signal)
  await expect(run(['task', 'tasks', 'patch'], context.signal)).rejects.toMatchObject({ notDispatched: true })
  expect(dispatched).toEqual(['get'])
})

it('自动归档和补号跳过失效档案，其余档案继续处理', async () => {
  const first = boundAccount()
  const good = { ...account('other'), profileIdentity: 'subject-B' }
  const made = setup({ first, listing: 'complete', profileReader: async () => [
    meta({ tokenStatus: 'expired' }), meta({ profile: 'other', identity: 'subject-B' })
  ] })
  made.catalog.set('other', made.catalog.get(first.profile)!)
  const aged = Date.now() - 10 * DAY
  for (const [entry, id] of [[first, 'c1'], [good, 'c2']] as const) {
    Object.assign(entry.prefs, { archive: 7, numbering: true, interval: 30 })
    const { profile } = entry
    made.local.set('v4:account:' + profile, entry)
    made.local.set('v4:conversation:' + id, { profile, managed: true, origin: 'page' })
    made.local.set(linkKey(profile, CHILD), { id, stage: '已完成', updated: aged })
    made.local.set(scope(profile) + 'number-consent', { L1: NUMBER })
    made.fixture(profile).set(CHILD, makeTask({ completedAt: aged, session: '会话｜' + id }))
    made.chats.get(id)!.updatedAt = aged
  }
  await made.plugin.schedule('archive')
  await made.plugin.schedule('numbering')
  expect(made.archived).toEqual(['c2'])
  expect(made.fixture('other').get(T)?.custom[NUMBER]).toBe('1')
  expect(made.calls.every(({ profile }) => profile === 'other')).toBe(true)
})

it('重读持有关系后跳过相同标题和正文，混合提交只写变化字段', async () => {
  const task = { session: '会话｜c1', description: '第一行\\n第二行' }
  const made = setup({ task })
  const updates = [
    { title: '测试任务', description: '第一行\r\n第二行', changed: [] },
    { title: '新标题', description: '第一行\n第二行', changed: ['summary'] },
    { title: '新标题', description: '新正文', changed: ['description'] },
    { title: '新标题', description: '新正文', changed: [] }
  ]
  for (const { changed, ...args } of updates) {
    expect(await made.call('update_todo', { ...selected, ...args })).toMatchObject({ updated: changed })
  }
  expect(writes(made).map(({ data }) => data.update_fields)).toEqual([['summary'], ['description']])
  expect(await made.call('read_todo', { task: T })).toMatchObject({ title: '新标题', description: '新正文' })
  await made.call('comment_todo', { ...selected, text: '用户确认的评论' })
  await made.call('comment_todo', { ...selected, text: '用户确认的评论' })
  expect(made.fixture().get(T)?.comments).toEqual(['用户确认的评论'])
  await expect(made.call('update_todo', { task: T, title: '新标题' })).rejects.toThrow('明确授权')
  await expect(made.call('update_todo', { ...selected, title: '新标题' }, 'c2')).rejects.toThrow('已被别的会话领取')
  made.fixture().get(T)!.session = ''
  await expect(made.call('update_todo', { ...selected, title: '新标题' })).rejects.toThrow('没有领取')
  expect(writes(made)).toHaveLength(3)
})

it('已绑定档案同名换人时，拒绝在途详情，恢复原身份后可按 GUID 重读', async () => {
  let identity = 'subject-A'
  const made = setup({ first: boundAccount(), profileReader: async () => [meta({ identity })] })
  const { started, release } = holdReply(made, 'task tasks get')
  const rejected = expect(made.call('read_todo', { task: T })).rejects.toThrow(/^待办范围已变化，请重新读取$/)
  try {
    await started
    identity = 'subject-B'
  } finally { release() }
  await rejected
  identity = 'subject-A'
  expect(await made.call('read_todo', { task: T })).toMatchObject({ id: T, title: '测试任务' })
})

it('编辑字段相同但显式提供评论时，保留评论写入及去重约定', async () => {
  const made = setup({ task: { session: '会话｜c1' } })
  const context = { dataDir: made.dataDir, signal: new AbortController().signal } as Context
  const service = work(context, account(), made.lark, (_context, _profile, run) => run)
  const changes = { summary: '测试任务', comment: '已确认的编辑评论' }
  for (let i = 0; i < 2; i++) expect(await service.edit(T, 'c1', changes)).toEqual({ task: T, updated: [], comment: true })
  expect(writes(made).map(({ cmd }) => cmd)).toEqual(['task +comment'])
})
