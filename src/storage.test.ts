import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { scope } from './config.js'
import { readLegacy } from './lark.js'
import type { Account, Board, Settings } from './row.js'
import { storage } from './storage.js'
import { account, CHILD, legacy, makeTask, setup, T } from './test-setup.js'

const stable = 'lark-todo.sqlite'
const candidate = 'todo-0.4.sqlite'

function candidateDb(dataDir: string, entries: readonly (readonly [string, unknown])[]) {
  const db = new DatabaseSync(join(dataDir, candidate))
  try {
    db.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const insert = db.prepare('INSERT INTO state VALUES (?, ?)')
    for (const [key, value] of entries) insert.run(key, JSON.stringify(value))
  } finally { db.close() }
}

function schema(file: string) {
  const db = new DatabaseSync(file, { readOnly: true })
  try { return db.prepare('PRAGMA user_version').get()?.user_version }
  finally { db.close() }
}

it('迁移候选库中的多个账号、项目绑定、工作指引、忽略和续办状态，候选原库字节不变', async () => {
  const primary = account()
  primary.prefs.guide = '合成账号指引'
  primary.lists[0]!.guide = '合成清单指引'
  primary.lists[0]!.groups[0]!.path = '/work/group'
  const beta = account('second profile')
  beta.sessionField = 'second-field'
  beta.lists[0]!.path = '/work/second'
  const preparation = setup({ first: primary, projects: ['/work/a', '/work/group'] })
  preparation.local.set('v4:account:second%20profile', beta)
  await preparation.page('ignore', { task: T })
  preparation.fixture().set(CHILD, makeTask())
  preparation.reject.createNotSent = true
  const plan = await preparation.preview({ task: CHILD })
  await expect(preparation.page('claim', { task: CHILD, token: plan.token, source: plan.source, target: plan.target, confirm: true }))
    .rejects.toThrow('创建响应超时')
  const entries = preparation.local.keys().map((key) => [key, preparation.local.get(key)] as const)

  const upgraded = setup({ first: null })
  upgraded.fixture().set(CHILD, makeTask())
  const old = join(upgraded.dataDir, candidate)
  const file = join(upgraded.dataDir, stable)
  candidateDb(upgraded.dataDir, entries)
  const bytes = readFileSync(old)
  expect(existsSync(file)).toBe(false)
  const settings = await upgraded.page<Settings>('settings')
  expect(settings.profiles).toEqual(['fixture', 'second profile'])
  expect(settings.account).toEqual(primary)
  expect((await upgraded.page<Settings>('settings', { profile: beta.profile })).account).toEqual(beta)
  expect((await upgraded.page<Board>('list', { mode: 'ignored' })).rows.map(({ guid }) => guid)).toEqual([T])
  expect(await upgraded.page('claim_status', { task: CHILD, verify: true })).toMatchObject({ resume: true })
  expect(upgraded.local.get(scope(primary.profile) + 'pending:' + CHILD)).toEqual(preparation.local.get(scope(primary.profile) + 'pending:' + CHILD))
  expect(schema(file)).toBe(1)
  expect(readFileSync(old)).toEqual(bytes)
})

it.each([
  ['archive', -1], ['archive', '0'], ['start', 'false'], ['prefix', 1], ['notify', 'true'], ['numbering', 1],
  ['oldNumberComment', null], ['interval', '30'], ['interval', 60], ['recent', 0]
])('候选账号异常偏好 %s = %s 回滚，修复后重新导入', async (key, value) => {
  const made = setup({ first: null })
  const first = account()
  const previous = join(made.dataDir, candidate)
  const file = join(made.dataDir, stable)
  const accountKey = 'v4:account:' + first.profile
  candidateDb(made.dataDir, [['v4:active', first.profile], [accountKey, { ...first, prefs: { ...first.prefs, [key]: value } }]])
  const bytes = readFileSync(previous)
  await expect(made.page('settings')).rejects.toThrow('修复候选库')
  expect(schema(file)).toBe(0)
  expect(readFileSync(previous)).toEqual(bytes)
  expect(made.calls).toEqual([])
  const repaired = new DatabaseSync(previous)
  try { repaired.prepare('UPDATE state SET value = ? WHERE key = ?').run(JSON.stringify(first), accountKey) }
  finally { repaired.close() }
  expect((await made.page<Settings>('settings')).account).toEqual(first)
  expect(schema(file)).toBe(1)
})

it.each(['start', 'notify', 'number', 'note', 'creating', 'createdHere'])('候选待续办标志 %s 只接受布尔', (key) => {
  const { dataDir, local } = setup({ first: null })
  const pending = { path: '/work/a', field: 'field-session', title: '合成任务', agent: 'codex', expected: 'original', people: 'assignee' }
  const record = scope('fixture') + 'pending:' + T
  candidateDb(dataDir, [[record, { ...pending, [key]: 'false' }]])
  expect(() => local.keys()).toThrow('修复候选库')
  expect(schema(join(dataDir, stable))).toBe(0)
})

it('旧候选缺省偏好和真实数组目录缓存可迁移，缺省自动操作关闭', async () => {
  const made = setup({ first: null })
  const first = account()
  candidateDb(made.dataDir, [['v4:active', first.profile], ['v4:account:fixture', { ...first, prefs: { archive: 0, start: false } }],
    ['v4:catalog:another', first.lists]])
  expect((await made.page<Settings>('settings')).account.prefs).toMatchObject({ archive: 0, recent: 30, start: false, prefix: false, notify: false, numbering: false })
  expect((await made.page<Settings>('settings', { profile: 'another' })).account.lists).toEqual(first.lists)
})

it('稳定库优先，未知 schema 拒绝打开和写入，两种库都保留', () => {
  const { dataDir, local } = setup({ first: null })
  const file = join(dataDir, stable)
  local.set('one', 'stable')
  candidateDb(dataDir, [['one', 'old'], ['old-only', 42]])
  expect(local.get('one')).toBe('stable')
  expect(local.get('old-only')).toBeUndefined()
  const db = new DatabaseSync(file)
  try { db.exec('PRAGMA user_version = 22') }
  finally { db.close() }
  const stableBefore = readFileSync(file)
  const old = join(dataDir, candidate)
  const candidateBefore = readFileSync(old)
  for (const operation of [() => local.get('one'), () => local.set('one', 'modified'), () => local.delete('one'), () => local.keys()]) {
    expect(operation).toThrow('schema 22')
  }
  expect(readFileSync(file)).toEqual(stableBefore)
  expect(readFileSync(old)).toEqual(candidateBefore)
})

it('中途发现坏记录时整笔回滚，来源修复后可继续迁移', () => {
  const { dataDir, local } = setup({ first: null })
  const old = join(dataDir, candidate)
  const previous = new DatabaseSync(old)
  try { previous.exec("CREATE TABLE state (key TEXT PRIMARY KEY, value); INSERT INTO state VALUES ('first','42'),('bad',NULL)") }
  finally { previous.close() }
  const bytes = readFileSync(old)
  expect(() => local.get('first')).toThrow('无法迁移')
  expect(readFileSync(old)).toEqual(bytes)
  const file = join(dataDir, stable)
  const interrupted = new DatabaseSync(file, { readOnly: true })
  try {
    expect(interrupted.prepare('PRAGMA user_version').get()?.user_version).toBe(0)
    expect(interrupted.prepare("SELECT name FROM sqlite_schema WHERE name = 'state'").all()).toEqual([])
  } finally { interrupted.close() }
  const repairedFixture = new DatabaseSync(old)
  try { repairedFixture.exec("UPDATE state SET value = 'true' WHERE key = 'bad'") }
  finally { repairedFixture.close() }
  expect(local.get('first')).toBe(42)
  expect(local.get('bad')).toBe(true)
  expect(schema(file)).toBe(1)
})

it('并发初始化互不覆盖，保留候选数据和两个调用各自的写入', async () => {
  const { dataDir, local } = setup({ first: null })
  candidateDb(dataDir, [['seed', 'candidate']])
  const workerModule = join(dataDir, 'storage.mjs')
  await build({ entryPoints: [fileURLToPath(new URL('./storage.ts', import.meta.url))], outfile: workerModule, bundle: true, platform: 'node', format: 'esm', target: 'node22' })
  const program = `
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.source).then(({storage}) => {
      const signal = new Int32Array(workerData.start);
      parentPort.postMessage('ready');
      Atomics.wait(signal, 0, 0);
      const local = storage({dataDir: workerData.dataDir});
      local.set(workerData.key, local.get('seed'));
      parentPort.postMessage('done');
    }).catch(error => { throw error });
  `
  const start = new SharedArrayBuffer(4)
  let ready = 0
  const workers = ['one', 'two'].map((key) => new Worker(program, { eval: true, workerData: {
    key, dataDir, start, source: pathToFileURL(workerModule).href
  } }))
  try {
    await Promise.all(workers.map((worker) => new Promise<void>((resolve, reject) => {
      worker.on('message', (message) => {
        if (message === 'done') resolve()
        else if (++ready === workers.length) {
          const signal = new Int32Array(start)
          Atomics.store(signal, 0, 1)
          Atomics.notify(signal, 0)
        }
      })
      worker.once('error', reject)
    })))
    expect(local.keys()).toEqual(['one', 'seed', 'two'])
    expect(local.get('one')).toBe('candidate')
    expect(local.get('two')).toBe('candidate')
  } finally { await Promise.all(workers.map((worker) => worker.terminate())) }
})

it('先保存其他账号仍可导入旧账号，导入后旧 JSON 删除也不再调用读取器', async () => {
  const { dataDir } = setup({ first: null })
  const file = join(dataDir, 'home', '.config', 'todo-flow', 'config.json')
  mkdirSync(dirname(file), { recursive: true })
  expect(await readLegacy(file)).toBeNull()
  writeFileSync(file, '{')
  await expect(readLegacy(file)).rejects.toThrow('格式不对')
  writeFileSync(file, JSON.stringify(legacy))
  let legacyReads = 0
  const made = setup({ first: null, legacyReader: () => { legacyReads++; return readLegacy(file) } })
  try {
    const different = await made.page<Settings>('settings', { profile: 'new-account' })
    expect(different.legacy?.profile).toBe(legacy.profile)
    await made.page('save_settings', { draft: different.account })
    const view = await made.page<Settings>('settings', { profile: legacy.profile })
    expect(view.legacy).toMatchObject({ profile: legacy.profile, sessionField: legacy.session_field })
    expect(view.account.lists[0]).toMatchObject({ path: '/work/a', groups: [{ id: 'G1' }] })
    view.account.prefs.guide = '更新后的合成指引'
    await made.page('save_settings', { draft: view.account, confirmLegacyImport: true })
    unlinkSync(file)
    const calls = legacyReads
    expect((await made.page<Settings>('settings')).legacy).toBeNull()
    const other = (await made.page<Settings>('settings', { profile: 'new-account' })).account
    await made.page('save_settings', { draft: other })
    const imported = (await made.page<Settings>('settings', { profile: legacy.profile })).account
    expect(imported.prefs.guide).toBe('更新后的合成指引')
    await made.page('save_settings', { draft: imported })
    await made.page('list')
    await made.call('list_todos')
    expect(legacyReads).toBe(calls)
  } finally { if (existsSync(file)) unlinkSync(file) }
})

it('旧读取器拒绝访问时保留已配置账号，并给出手动设置入口', async () => {
  const legacyReader = async () => { throw new Error('旧配置没有读取权限') }
  const made = setup({ legacyReader })
  const view = await made.page<Settings>('settings')
  expect(view.account.profile).toBe('fixture')
  expect(view.legacyProblem).toContain('刷新档案选项')
  expect((await made.page<Board>('list')).profile).toBe('fixture')
  await made.page('save_settings', { draft: view.account })
  const fresh = setup({ first: null, legacyReader })
  const blank = await fresh.page<Settings>('settings', { profile: 'new-account' })
  expect(blank.legacyProblem).toContain('旧配置没有读取权限')
  expect(await fresh.page<Account>('save_settings', { draft: blank.account })).toMatchObject({ profile: 'new-account' })
})

it('已在候选里显式导入过的账号直接使用新值，无需读旧 JSON 补标记', async () => {
  let reads = 0
  const made = setup({ first: null, legacyReader: async () => { reads++; return legacy } })
  const imported: Account = { ...account(), legacy: true, revision: 4 }
  imported.prefs.guide = '候选已保存的指导'
  candidateDb(made.dataDir, [['v4:active', imported.profile], ['v4:account:fixture', imported]])
  expect((await made.page<Settings>('settings')).account).toEqual(imported)
  expect((await made.page<Board>('list')).profile).toBe(imported.profile)
  expect(reads).toBe(0)
})

it('新装不需要旧目录，首次保存只创建稳定库', async () => {
  const made = setup({ first: null, legacyReader: async () => null })
  const view = await made.page<Settings>('settings', { profile: 'new-account' })
  expect(view.legacy).toBeNull()
  expect(existsSync(join(made.dataDir, stable))).toBe(false)
  await made.page('save_settings', { draft: view.account })
  expect(schema(join(made.dataDir, stable))).toBe(1)
  expect(existsSync(join(made.dataDir, candidate))).toBe(false)
})

it.each(['json', 'shape'] as const)('候选关键账号损坏时回滚，修复来源后可重新迁移（%s）', async (scenario) => {
  const made = setup({ first: null })
  const old = join(made.dataDir, candidate)
  candidateDb(made.dataDir, [['v4:active', 'fixture'], ['v4:account:fixture', {}]])
  const edit = (value: string) => {
    const db = new DatabaseSync(old)
    try { db.prepare('UPDATE state SET value=? WHERE key=?').run(value, 'v4:account:fixture') }
    finally { db.close() }
  }
  if (scenario === 'json') edit('{PRIVATE_RECORD')
  const failedSource = readFileSync(old)
  await expect(made.page('settings')).rejects.toThrow(/todo-0.4.sqlite.*重新打开/)
  expect(schema(join(made.dataDir, stable))).toBe(0)
  const empty = new DatabaseSync(join(made.dataDir, stable), { readOnly: true })
  try { expect(empty.prepare("SELECT name FROM sqlite_schema WHERE name = 'state'").all()).toEqual([]) }
  finally { empty.close() }
  expect(readFileSync(old)).toEqual(failedSource)
  edit(JSON.stringify(account()))
  expect((await made.page<Settings>('settings')).account).toEqual(account())
})

it('稳定库列顺序反转时仍按列名保存和读取，既有数据保留', async () => {
  const made = setup({ first: null })
  const file = join(made.dataDir, stable)
  const db = new DatabaseSync(file)
  try { db.exec("PRAGMA user_version=1; CREATE TABLE state (value TEXT NOT NULL, key TEXT PRIMARY KEY); INSERT INTO state(key,value) VALUES('seed','42')") }
  finally { db.close() }
  const view = await made.page<Settings>('settings', { profile: 'fixture' })
  await made.page('save_settings', { draft: view.account })
  expect(made.local.get('seed')).toBe(42)
  expect((await made.page<Settings>('settings')).active).toBe('fixture')
})

it.each(['removed', 'replaced', 'denied', 'malformed', 'other-profile'] as const)
('旧配置预览失效时无账号写入或激活（%s）', async (scenario) => {
  let source: typeof legacy | null = structuredClone(legacy)
  let denied = false
  const made = setup({ first: null, legacyReader: async () => {
    if (denied) throw new Error('权限不足')
    return source
  } })
  const view = await made.page<Settings>('settings')
  const refreshed = await made.page<Account>('refresh_lists', { profile: legacy.profile, legacySource: view.account.legacySource })
  expect(refreshed.legacySource).toBe(view.account.legacySource)
  if (scenario === 'removed') source = null
  if (scenario === 'replaced') source!.session_field = 'changed-field'
  if (scenario === 'denied') denied = true
  if (scenario === 'malformed') source!.lists['清单一']!.sections = 'fake' as unknown as Record<string, string>
  const draft = scenario === 'other-profile' ? { ...refreshed, profile: 'other-profile' } : refreshed
  await expect(made.page('save_settings', { draft, confirmLegacyImport: true })).rejects.toThrow('重新打开账号设置')
  expect(made.local.get('v4:active')).toBeUndefined()
  expect(made.local.keys('v4:account:')).toEqual([])
  expect(made.local.get('v4:migration:todo-flow-imported')).toBeUndefined()
  denied = false
  source = structuredClone(legacy)
  source.session_field = 'newly-previewed-field'
  const fresh = await made.page<Settings>('settings')
  expect(fresh.account.sessionField).toBe('newly-previewed-field')
  const request = { draft: fresh.account, confirmLegacyImport: true }
  const [a,b] = await Promise.allSettled([made.page('save_settings', request), made.page('save_settings', request)])
  expect([a,b].filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
  expect([a,b].find(({ status }) => status === 'rejected')).toMatchObject({ reason: expect.objectContaining({ message: expect.stringContaining('其他窗口更新') }) })
  expect((await made.page<Settings>('settings')).account.sessionField).toBe(source.session_field)
})

it('拒绝非字典分组和空 ID，并允许手动配置其他账号', async () => {
  const old = structuredClone(legacy)
  old.lists['清单一']!.sections = 'G1' as unknown as Record<string, string>
  const made = setup({ first: null, legacyReader: async () => old })
  const invalid = await made.page<Settings>('settings', { profile: 'another' })
  expect(invalid.legacyProblem).toContain('格式不对')
  old.lists['清单一']!.sections = { group: '  ' }
  expect((await made.page<Settings>('settings')).legacy).toBeNull()
  await made.page('save_settings', { draft: invalid.account })
  expect((await made.page<Settings>('settings')).active).toBe('another')
})

it('即使旧配置在保存调用内部、锁内复核前才改变，也不能提交旧预览', async () => {
  let reads = 0
  const made = setup({ first: null, legacyReader: async () => {
    if (++reads < 3) return legacy
    return { ...legacy, session_field: 'field-changed-during-save' }
  } })
  const view = await made.page<Settings>('settings')
  await expect(made.page('save_settings', { draft: view.account, confirmLegacyImport: true })).rejects.toThrow('重新打开账号设置')
  expect(reads).toBe(3)
  expect(made.local.get('v4:active')).toBeUndefined()
  expect(made.local.keys('v4:account:')).toEqual([])
})
