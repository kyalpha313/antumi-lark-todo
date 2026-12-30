import { expect, it, vi } from 'vitest'
import { blank, scope } from './config.js'
import type { Account, Board, ProfileCatalog, ProfileMetadata, Settings } from './row.js'
import { acceptsFieldResult, allowsProfileByName, profileSelectionProblem } from './page/settings-state.js'
import { account, legacy, setup, NUMBER, T } from './test-setup.js'

const live = (profile: string, change: Partial<ProfileMetadata> = {}): ProfileMetadata =>
  ({ profile, identity: profile + '-subject', label: profile, active: true, tokenStatus: 'valid', ...change })

async function replacedCatalog() {
  let identity = 'subject-A'
  const made = setup({ first: null, profileReader: async () => [live('fixture', { identity })] })
  made.catalog.set('fixture', [
    { guid: 'LA', name: '身份 A 的清单', groups: [] },
    { guid: 'shared', name: '身份 A 的同 ID 清单', groups: [{ guid: 'group', name: '身份 A 的分组' }] }
  ])
  const a = { profile: 'fixture', profileIdentity: 'subject-A' }
  await made.page('refresh_lists', a)
  const draftA = await made.page<Account>('refresh_lists', { ...a, groupOf: 'shared' })
  expect(draftA.lists.map(({ id }) => id)).toEqual(['LA', 'shared'])
  // Simulate stored preview metadata and separate, unsaved edits in window A.
  const key = 'v4:catalog:fixture'
  const cache = made.local.get(key) as { lists: Account['lists'] }
  const shared = cache.lists[1]!
  shared.path = '/work/a'
  shared.numberField = 'field-A'
  shared.groups[0]!.path = '/work/a'
  made.local.set(key, cache)
  draftA.lists[1] = structuredClone(shared)
  expect(made.local.get('v4:account:fixture')).toBeUndefined()
  identity = 'subject-B'
  made.catalog.set('fixture', [
    { guid: 'LB', name: '身份 B 的清单', groups: [] },
    { guid: 'shared', name: '身份 B 的同 ID 清单', groups: [{ guid: 'group', name: '身份 B 的分组' }] }
  ])
  return { made, a, b: { profile: 'fixture', profileIdentity: 'subject-B' }, draftA }
}

it('同名身份更换后重新预览或不刷新直接保存，均不采用旧清单', async () => {
  const { made, a, b, draftA } = await replacedCatalog()
  const requests = made.calls.length
  const preview = (await made.page<Settings>('settings', b)).account
  expect(preview).toMatchObject({ profileIdentity: b.profileIdentity, lists: [] })
  expect((await made.page<Settings>('settings', { profile: b.profile })).account.lists).toEqual([])
  await expect(made.page('settings', a)).rejects.toThrow(/档案身份/)
  await expect(made.page('save_settings', { draft: draftA, profileIdentity: a.profileIdentity })).rejects.toThrow(/档案身份/)
  await expect(made.page('save_settings', { draft: draftA, profileIdentity: b.profileIdentity })).rejects.toThrow(/档案身份/)
  const saved = await made.page<Account>('save_settings', { draft: preview, profileIdentity: b.profileIdentity })
  expect(saved).toMatchObject({ profileIdentity: b.profileIdentity, lists: [] })
  expect(made.calls).toHaveLength(requests)
})

it('同名身份更换后收到空草稿直接保存，服务端不会从旧缓存补入清单', async () => {
  const { made, b } = await replacedCatalog()
  const saved = await made.page<Account>('save_settings', { draft: blank(b.profile), profileIdentity: b.profileIdentity })
  expect(saved).toMatchObject({ profileIdentity: b.profileIdentity, lists: [] })
})

it.each([0, 3000])('同名身份更换后刷新不会命中旧缓存或继承同 ID 的映射（%sms）', async (elapsed) => {
  const clock = vi.spyOn(Date, 'now')
  const start = Date.now()
  clock.mockReturnValue(start)
  try {
    const { made, b } = await replacedCatalog()
    clock.mockReturnValue(start + elapsed)
    const catalogReads = () => made.calls.filter(({ cmd }) => cmd === 'task tasklists list').length
    const previousReads = catalogReads()
    const fresh = await made.page<Account>('refresh_lists', b)
    expect(fresh.lists[1]!.groups).toEqual([])
    const refreshed = await made.page<Account>('refresh_lists', { ...b, groupOf: 'shared' })
    expect(catalogReads()).toBeGreaterThan(previousReads)
    expect(refreshed.lists).toMatchObject([
      { id: 'LB', path: null, numberField: '' },
      { id: 'shared', name: '身份 B 的同 ID 清单', path: null, numberField: '', groups: [{ id: 'group', name: '身份 B 的分组' }] }
    ])
    expect(refreshed.lists[1]?.groups[0]?.path).toBeUndefined()
    const reads = catalogReads()
    const repeated = await made.page<Account>('refresh_lists', b)
    expect(repeated.lists).toEqual(refreshed.lists)
    expect(catalogReads()).toBe(reads)
    const reopened = (await made.page<Settings>('settings', b)).account
    expect(reopened.lists).toEqual(refreshed.lists)
    reopened.lists[1]!.path = '/work/a'
    const saved = await made.page<Account>('save_settings', { draft: reopened, profileIdentity: b.profileIdentity })
    expect(saved.lists.map(({ id, path }) => [id, path])).toEqual([['LB', null], ['shared', '/work/a']])
  } finally { clock.mockRestore() }
})

it('无档案发现时不读取带身份的预览，按名称刷新与保存仍可用', async () => {
  const { made: source } = await replacedCatalog()
  const made = setup({ first: null })
  const key = 'v4:catalog:fixture'
  const checked = scope('fixture') + 'catalog-checked'
  made.local.set(key, source.local.get(key)!)
  made.local.set(checked, source.local.get(checked)!)
  const args = { profile: 'fixture' }
  expect((await made.page<Settings>('settings', { ...args, byName: true })).account.lists).toEqual([])
  const refreshed = await made.page<Account>('refresh_lists', args)
  expect(made.calls.some(({ cmd }) => cmd === 'task tasklists list')).toBe(true)
  expect(refreshed.lists.map(({ id }) => id)).toEqual(['L1', 'L2', 'L3'])
  const reopened = (await made.page<Settings>('settings', { ...args, byName: true })).account
  expect(reopened).toEqual(refreshed)
  reopened.lists[0]!.path = '/work/a'
  const saved = await made.page<Account>('save_settings', { draft: reopened })
  expect(saved.lists[0]?.path).toBe('/work/a')
  expect(saved.profileIdentity).toBeUndefined()
})

it('有档案发现时不把未标记身份的历史缓存视作已核实', async () => {
  const made = setup({ first: null, profileReader: async () => [live('fixture')] })
  made.local.set('v4:catalog:fixture', { lists: account().lists })
  made.local.set(scope('fixture') + 'catalog-checked', { at: Date.now(), revision: 0 })
  const args = { profile: 'fixture', profileIdentity: 'fixture-subject' }
  expect((await made.page<Settings>('settings', args)).account.lists).toEqual([])
  const refreshed = await made.page<Account>('refresh_lists', args)
  expect(made.calls.some(({ cmd }) => cmd === 'task tasklists list')).toBe(true)
  expect(refreshed.lists[0]).toMatchObject({ path: null, numberField: '' })
})

it.each([false, true])('旧配置来源更换后短期刷新标记不会沿用（档案发现 %s）', async (discovered) => {
  const legacySource = (id: string) => ({
    ...legacy, lists: { [id]: { guid: id, folder: null, path: '/work/a', sections: {} } }
  })
  let source = legacySource('LA')
  const made = setup({ first: null, legacyReader: async () => source, ...(discovered ? { profileReader: async () => [live('fixture')] } : {}) })
  const args = { profile: 'fixture', ...(discovered ? { profileIdentity: 'fixture-subject' } : {}) }
  made.catalog.set('fixture', [{ guid: 'LA', name: '旧配置来源 A', groups: [] }])
  const first = (await made.page<Settings>('settings', args)).account
  await made.page('refresh_lists', { ...args, legacySource: first.legacySource })
  const reads = made.calls.length
  source = legacySource('LB')
  made.catalog.set('fixture', [{ guid: 'LB', name: '旧配置来源 B', groups: [] }])
  const reopened = (await made.page<Settings>('settings', args)).account
  const second = await made.page<Account>('refresh_lists', { ...args, legacySource: reopened.legacySource })
  expect(made.calls.length).toBeGreaterThan(reads)
  expect(second.lists).toMatchObject([{ id: 'LB', name: '旧配置来源 B', path: '/work/a' }])
  const saved = await made.page<Account>('save_settings', { ...args, draft: second, confirmLegacyImport: true })
  expect(saved.lists).toEqual(second.lists)
})

it('宿主未提供档案元数据时保留已保存和待导入档案，不发任务请求', async () => {
  const made = setup({ legacy })
  expect(await made.page('list_profiles')).toMatchObject({ available: false, reason: 'unsupported', entries: [] })
  expect((await made.page<Settings>('settings')).profiles).toEqual(['fixture'])
  const old = setup({ first: null, legacy })
  expect((await old.page<Settings>('settings')).legacy?.profile).toBe(legacy.profile)
  expect(made.calls).toEqual([])
  expect(old.calls).toEqual([])
})

it('活动状态和登录状态独立；确认保存复核档案身份与登录状态', async () => {
  let entries = [live('alpha', { tokenStatus: 'expired' }), live('beta', { active: false })]
  const made = setup({ first: null, profileReader: async () => entries })
  expect(await made.page<ProfileCatalog>('list_profiles')).toMatchObject({ available: true, entries })
  const alpha = (await made.page<Settings>('settings', { profile: 'alpha' })).account
  const beta = (await made.page<Settings>('settings', { profile: 'beta' })).account
  await expect(made.page('save_settings', { draft: alpha, profileIdentity: 'alpha-subject' })).rejects.toThrow('登录状态不可用')
  await expect(made.page('save_settings', { draft: beta })).rejects.toThrow('核对并选择')
  expect(made.local.get('v4:active')).toBeUndefined()
  const saved = await made.page<Account>('save_settings', { draft: beta, profileIdentity: 'beta-subject' })
  expect(saved).toMatchObject({ profileIdentity: 'beta-subject', revision: 1 })
  entries = [live('beta', { identity: 'different-subject' })]
  await expect(made.page('save_settings', { draft: saved, profileIdentity: 'different-subject' })).rejects.toThrow('与已保存档案不一致')
  await expect(made.page('refresh_lists', { profile: 'beta', profileIdentity: 'beta-subject' })).rejects.toThrow('档案身份')
  expect(made.local.get('v4:account:beta')).toEqual(saved)
  expect(made.calls).toEqual([])
})

it('字段查找仅返回正确类型，保存前复核变化，保留隐藏清单原归属', async () => {
  const first = account()
  const made = setup({ first })
  made.fields.set('L1', [
    { guid: 'text', name: '文本', type: 'text' },
    { guid: 'num', name: '队列号', type: 'number' }
  ])
  expect(await made.page('number_fields', { profile: first.profile, revision: first.revision, list: 'L1' })).toEqual([{ id: 'num', name: '队列号' }])
  const { account: draft } = await made.page<Settings>('settings')
  draft.lists[0]!.numberField = 'text'
  await expect(made.page('save_settings', { draft })).rejects.toThrow('数字字段已不可用')
  draft.lists[0]!.numberField = 'num'
  draft.lists[0]!.hidden = true
  const next = await made.page<Account>('save_settings', { draft })
  expect(next.lists[0]).toMatchObject({ id: 'L1', path: first.lists[0]!.path, hidden: true, numberField: 'num' })
  expect(made.calls.every(({ cmd, params }) => cmd === 'task custom_fields list' ||
    cmd === 'task tasklists tasks' && params.tasklist_guid !== 'L1')).toBe(true)
  await expect(made.page('refresh_lists', { profile: first.profile, revision: draft.revision })).rejects.toThrow('其他窗口更新')
})

it.each([false, true])('无档案发现时可按名称首次配置，预览或取消不激活（旧配置损坏 %s）', async (broken) => {
  const made = setup({ first: null, ...(broken ? { legacyReader: async () => { throw new Error('测试旧配置损坏') } } : {}) })
  const status = await made.page<ProfileCatalog>('list_profiles')
  expect(status).toMatchObject({ available: false, reason: 'unsupported' })
  expect(allowsProfileByName(status)).toBe(true)
  const { account: draft, legacyProblem } = await made.page<Settings>('settings', { profile: ' fixture ', byName: true })
  expect(draft).toMatchObject({ profile: 'fixture', revision: 0 })
  expect(Boolean(legacyProblem)).toBe(broken)
  expect(profileSelectionProblem(draft, status)).toBe('')
  expect(made.calls).toEqual([])
  await made.page('refresh_lists', { profile: draft.profile, revision: draft.revision })
  expect(made.local.get('v4:active')).toBeUndefined()
  expect(made.local.get('v4:account:fixture')).toBeUndefined()
  const reopened = await made.page<Settings>('settings')
  expect(reopened.account.profile).toBe('')
  expect(reopened.profiles).toEqual([])
  const preview = await made.page<Settings>('settings', { profile: draft.profile, byName: true })
  expect(preview.account.lists.map(({ id }) => id)).toEqual(['L1', 'L2', 'L3'])
  preview.account.lists[0]!.path = '/work/a'
  const saved = await made.page<Account>('save_settings', { draft: preview.account })
  expect(saved).toMatchObject({ profile: 'fixture', revision: 1, lists: [{ id: 'L1', path: '/work/a' }, { id: 'L2' }, { id: 'L3' }] })
  expect(saved.profileIdentity).toBeUndefined()
  expect((await made.page<Settings>('settings')).account).toEqual(saved)
  expect(made.local.get('v4:migration:todo-flow-imported')).toBeUndefined()
})

it('按名称增加第二档案，已有同名档案复用原配置，非法名称不读取飞书', async () => {
  const first = account()
  const made = setup({ first })
  for (const profile of ['', ' -help ', 'one\nsecond', 'https://example.test/a', '/tmp/profile', 'x'.repeat(129)]) {
    await expect(made.page('settings', { profile, byName: true })).rejects.toThrow(/档案名称|profile 名称/)
  }
  const existing = await made.page<Settings>('settings', { profile: first.profile, byName: true })
  expect(existing.account).toEqual(first)
  const { account: draft } = await made.page<Settings>('settings', { profile: 'another', byName: true })
  expect(made.local.get('v4:active')).toBe(first.profile)
  expect(made.calls).toEqual([])
  await made.page('save_settings', { draft })
  const reopened = await made.page<Settings>('settings')
  expect(reopened.account.profile).toBe('another')
  expect(reopened.profiles).toEqual(['another', 'fixture'])
  expect(made.local.get('v4:account:fixture')).toEqual(first)
})

it.each(['失败', '空目录', '过期'])('宿主具备发现能力时，%s 不会启用按名称入口', async (scenario) => {
  const made = setup({ first: null, profileReader: async () => {
    if (scenario === '失败') throw new Error('测试来源未响应')
    return scenario === '空目录' ? [] : [live('fixture', { tokenStatus: 'expired' })]
  } })
  const status = await made.page<ProfileCatalog>('list_profiles')
  expect(allowsProfileByName(status)).toBe(false)
  if (scenario === '失败') expect(status).toMatchObject({ available: false, reason: 'failed' })
  else expect(status.available).toBe(true)
  await expect(made.page('settings', { profile: 'fixture', byName: true })).rejects.toThrow('刷新并选择已有档案')
  expect(made.calls).toEqual([])
})

it('档案已绑定且同名身份变化时，省略身份不能读取清单、字段或保存', async () => {
  const first = { ...account(), profileIdentity: 'original-subject' }
  const made = setup({ first, profileReader: async () => [live(first.profile)] })
  const draft = structuredClone(first)
  draft.lists[0]!.numberField = 'cannot-read'
  await expect(made.page('refresh_lists', { profile: first.profile, revision: first.revision })).rejects.toThrow(/档案身份/)
  await expect(made.page('save_settings', { draft })).rejects.toThrow(/档案身份/)
  expect(made.calls).toEqual([])
  expect(made.local.get('v4:account:fixture')).toEqual(first)
})

it('其他窗口保存后，旧版本的字段查找与创建在读取前被拒绝', async () => {
  const first = { ...account(), sessionField: '' }
  const made = setup({ first })
  const draft = structuredClone(first)
  draft.lists[0]!.hidden = true
  await made.page('save_settings', { draft })
  made.calls.length = 0
  for (const [operation, extra] of [['discover_session', {}], ['setup_field', { list: 'L3', confirm: true }]] as const) {
    await expect(made.page(operation, { profile: first.profile, revision: first.revision, ...extra })).rejects.toThrow('其他窗口更新')
  }
  expect(made.calls).toEqual([])
})

it.each(['无来源', '失败', '过期', '移除', '替换'])('已绑定档案的元数据%s且省略身份时，拒绝敏感操作', async (scenario) => {
  const first = { ...account(), profileIdentity: 'fixture-subject' }
  const made = setup({ first, ...(scenario === '无来源' ? {} : { profileReader: async () => {
    if (scenario === '失败') throw new Error('测试来源未响应')
    if (scenario === '移除') return []
    return [live(first.profile, scenario === '过期' ? { tokenStatus: 'expired' } : { identity: 'new-subject' })]
  } }) })
  const draft = structuredClone(first)
  draft.lists[0]!.numberField = 'cannot-read'
  const params = { profile: first.profile, revision: first.revision, list: 'L1', confirm: true }
  for (const operation of ['refresh_lists', 'discover_session', 'setup_field', 'number_fields', 'number_tasks']) {
    await expect(made.page(operation, params)).rejects.toThrow(/无法核对|未能刷新|登录状态不可用|档案身份或目录已变化/)
  }
  await expect(made.page('save_settings', { draft })).rejects.toThrow(/无法核对|未能刷新|登录状态不可用|档案身份或目录已变化/)
  expect(made.calls).toEqual([])
  expect(made.local.get('v4:account:fixture')).toEqual(first)
})

it('有来源的未绑定旧档案也不能跳过登录校验；已绑定有效档案可用原身份复核', async () => {
  let entry = live('fixture', { tokenStatus: 'expired' })
  const first = account()
  const made = setup({ first, profileReader: async () => [entry] })
  const params = { profile: first.profile, revision: first.revision, list: 'L1' }
  await expect(made.page('refresh_lists', params)).rejects.toThrow('登录状态不可用')
  await expect(made.page('save_settings', { draft: first })).rejects.toThrow('登录状态不可用')
  expect(made.calls).toEqual([])
  entry = live('fixture')
  const saved = await made.page<Account>('save_settings', { draft: first, profileIdentity: entry.identity })
  expect(saved.profileIdentity).toBe(entry.identity)
  const current = { ...params, revision: saved.revision }
  expect(await made.page('number_fields', current)).toMatchObject([{ id: NUMBER }])
  const next = await made.page<Account>('save_settings', { draft: saved })
  expect(next.profileIdentity).toBe(entry.identity)
})

it('同一档案并发准备会话字段只创建一次，过期或缺少版本的请求被拒绝', async () => {
  const first = { ...account(), sessionField: '' }
  const made = setup({ first })
  made.fields.clear()
  const params = { profile: first.profile, list: 'L1', kind: 'session', confirm: true }
  await expect(made.page('setup_field', params)).rejects.toThrow('其他窗口更新')
  expect(made.calls).toEqual([])
  const calls = await Promise.allSettled([
    made.page('setup_field', { ...params, revision: first.revision }),
    made.page('setup_field', { ...params, revision: first.revision })
  ])
  expect(calls.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
  expect(calls.find(({ status }) => status === 'rejected')).toMatchObject({ reason: { message: expect.stringContaining('其他窗口更新') } })
  expect(made.calls.filter(({ cmd }) => cmd === 'task custom_fields create')).toHaveLength(1)
})

it('保存较长流程中目录身份变化时，数字字段读取前再次拒绝', async () => {
  const first = { ...account(), profileIdentity: 'fixture-subject' }
  let reads = 0
  const made = setup({ first, profileReader: async () => [live(first.profile, {
    identity: ++reads === 1 ? 'fixture-subject' : 'replacement'
  })] })
  const draft = structuredClone(first)
  draft.lists[0]!.numberField = 'unverified'
  await expect(made.page('save_settings', { draft })).rejects.toThrow('档案身份或目录已变化')
  expect(made.calls).toEqual([])
  expect(made.local.get('v4:account:fixture')).toEqual(first)
})

it('设置窗口已切到另一档案，即使原版本相同也不为旧活动档案准备字段', async () => {
  const first = account()
  const made = setup({ first })
  const { account: second } = await made.page<Settings>('settings', { profile: 'another', byName: true })
  await made.page('save_settings', { draft: second })
  await expect(made.page('setup_field', {
    profile: first.profile, revision: first.revision, list: 'L1', confirm: true
  })).rejects.toThrow('其他窗口更新')
  expect(made.calls).toEqual([])
})

it('字段响应只合并到发起请求时的草稿版本', () => {
  const draft = account()
  const revision = draft.revision
  expect(acceptsFieldResult(draft, revision, draft)).toBe(true)
  expect(acceptsFieldResult(draft, revision, structuredClone(draft))).toBe(false)
  expect(acceptsFieldResult(draft, revision, { ...draft, revision: revision + 1 })).toBe(false)
  expect(acceptsFieldResult(draft, revision)).toBe(false)
})

it('同档案保存隐藏范围后，强制刷新或失败回退均不会返回旧范围', async () => {
  const first = account()
  const made = setup({ first })
  expect((await made.page<Board>('list')).rows.some(({ guid }) => guid === T)).toBe(true)
  const draft = structuredClone(first)
  draft.lists[0]!.hidden = true
  await made.page('save_settings', { draft })
  made.limits.push({ cmd: 'task tasklists tasks', remaining: 1, error: new Error('测试清单暂时不可用') })
  const stale = await made.page<Board>('list', { profile: first.profile, refresh: true })
  expect(stale.stale?.message).toContain('暂时不可用')
  expect(stale.rows.some(({ guid }) => guid === T)).toBe(false)
  const current = await made.page<Board>('list', { profile: first.profile, refresh: true })
  expect(current.stale).toBeUndefined()
  expect(current.rows.some(({ guid }) => guid === T)).toBe(false)
})
