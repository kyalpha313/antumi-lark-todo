import { afterEach, expect, it, vi } from 'vitest'
import type { Board } from '../row.js'
import { account, CHILD, legacy, makeTask, setup, T } from '../test-setup.js'

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('@antumi/plugin-sdk/page', () => ({ connect }))

// Minimal DOM for exercising the page callbacks without a browser or Antumi host.
class Node {
  children: Node[] = []
  parent?: Node
  value = ''
  disabled = false
  open = false
  content = ''
  onclick?: () => void
  oninput?: () => void
  onchange?: () => void
  onsubmit?: (event: { preventDefault: () => void }) => void
  classList = { add() {} }
  readonly events = new Map<string, () => void>()
  constructor(readonly tag: string) {}
  get textContent(): string { return this.content + this.children.map((child) => child.textContent).join('') }
  set textContent(text: string) { this.content = text }
  get isConnected(): boolean { return this.tag === 'root' || Boolean(this.parent?.isConnected) }
  dataset: Record<string, string> = {}
  hidden = false
  attributes = new Map<string, string>()
  setAttribute(key: string, value: string) { this.attributes.set(key, value) }
  contains(node: Node) { return [...this.walk()].includes(node) }
  focus() { (globalThis as unknown as { document: { activeElement: Node } }).document.activeElement = this }
  addEventListener(name: string, listener: () => void) { this.events.set(name, listener) }
  append(...children: Node[]) {
    for (const child of children) {
      child.remove()
      this.children.push(child)
      child.parent = this
    }
  }
  get childElementCount() { return this.children.length }
  prepend(child: Node) { child.remove(); this.children.unshift(child); child.parent = this }
  add(child: Node) { this.append(child) }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this)
    this.parent = undefined
  }
  replaceChildren(...children: Node[]) {
    for (const child of this.children) child.parent = undefined
    this.children = []
    this.content = ''
    this.append(...children)
  }
  showModal() { this.open = true }
  close() { this.open = false; this.events.get('close')?.() }
  click() {
    expect(this.disabled).toBe(false)
    this.events.get('click')?.()
    this.onclick?.()
  }
  *walk(): Iterable<Node> {
    yield this
    for (const child of this.children) yield* child.walk()
  }
}

afterEach(() => vi.unstubAllGlobals())

async function mount(call: (method: string, args?: Record<string, unknown>) => Promise<unknown>, state?: unknown, setState = (_state: unknown) => {}) {
  vi.resetModules()
  const root = new Node('root')
  vi.stubGlobal('HTMLButtonElement', Node)
  vi.stubGlobal('document', { createElement: (tag: string) => new Node(tag), getElementById: () => root, addEventListener() {} })
  vi.stubGlobal('Option', class extends Node {
    constructor(label: string, value: string) { super('option'); this.textContent = label; this.value = value }
  })
  connect.mockResolvedValue({ call, state, setState })
  const entry = './main.js'
  await import(entry)
  return root
}

async function find(root: Node, predicate: (item: Node) => boolean) {
  return vi.waitFor(() => {
    const node = [...root.walk()].find(predicate)
    expect(node).toBeDefined()
    return node!
  })
}
const getButton = (root: Node, name: string) => find(root, (node) => node.tag === 'button' && node.textContent === name)
const press = async (root: Node, name: string) => (await getButton(root, name)).click()
const getControl = async (root: Node, name: string) =>
  (await find(root, (node) => node.tag === 'label' && node.children[0]?.textContent === name)).children[1]!
const shows = (root: Node, text: string) => vi.waitFor(() => expect(root.textContent).toContain(text))

it('无档案来源的新用户通过原选择器载入草稿，取消后可重新配置并保存', async () => {
  const made = setup({ first: null })
  const root = await mount(made.page)
  async function enterName() {
    await shows(root, '按名称添加已有档案')
    const name = await getControl(root, '档案名称')
    name.value = 'fixture'
    name.oninput?.()
    name.parent?.parent?.onsubmit?.({ preventDefault() {} })
    await vi.waitFor(async () => expect((await getControl(root, '飞书档案')).value).toBe('fixture'))
  }
  await press(root, '设置')
  await enterName()
  expect(made.calls).toEqual([])
  expect(made.local.get('v4:active')).toBeUndefined()
  await press(root, '取消')
  expect([...root.walk()].some((node) => node.tag === 'dialog')).toBe(false)
  await press(root, '设置')
  await shows(root, '按名称添加已有档案')
  expect((await getControl(root, '飞书档案')).value).toBe('')
  await enterName()
  await press(root, '清单与目录')
  await press(root, '刷新清单与项目')
  await shows(root, '已刷新清单与项目')
  await press(root, '保存并使用此档案')
  await shows(root, '已保存设置')
  expect(made.local.get('v4:active')).toBe('fixture')
})

it('同名档案取消后换身份重开，清单预览和保存只使用新身份', async () => {
  let identity = 'subject-A'
  const made = setup({ first: null, profileReader: async () => [
    { profile: 'fixture', identity, label: identity, active: true, tokenStatus: 'valid' }
  ] })
  made.catalog.set('fixture', [{ guid: 'LA', name: '身份 A 的清单', groups: [] }])
  const previews: unknown[] = []
  const root = await mount((method, args) => {
    if (method === 'settings' && args?.profileIdentity) previews.push(args.profileIdentity)
    return made.page(method, args)
  })
  await press(root, '设置')
  await vi.waitFor(async () => expect((await getControl(root, '飞书档案')).value).toBe('fixture'))
  await press(root, '清单与目录')
  await press(root, '刷新清单与项目')
  await shows(root, '身份 A 的清单')
  await shows(root, '已刷新清单与项目')
  await press(root, '取消')
  expect([...root.walk()].some((node) => node.tag === 'dialog')).toBe(false)
  expect(made.local.get('v4:active')).toBeUndefined()

  identity = 'subject-B'
  made.catalog.set('fixture', [{ guid: 'LB', name: '身份 B 的清单', groups: [] }])
  await press(root, '设置')
  await vi.waitFor(async () => expect((await getControl(root, '飞书档案')).value).toBe('fixture'))
  await press(root, '清单与目录')
  expect(root.textContent).not.toContain('身份 A 的清单')
  await press(root, '刷新清单与项目')
  await shows(root, '身份 B 的清单')
  await shows(root, '已刷新清单与项目')
  await press(root, '保存并使用此档案')
  await shows(root, '已保存设置')
  expect(made.local.get('v4:account:fixture')).toMatchObject({ profileIdentity: identity, lists: [{ id: 'LB' }] })
  expect(previews).toEqual(['subject-A', 'subject-B'])
})

it('保存同一档案的隐藏范围立即请求新视图，并忽略较早的列表响应', async () => {
  const made = setup({ first: account() })
  let listCalls = 0
  let release: (() => void) | undefined
  let oldReply: Promise<unknown> | undefined
  const root = await mount(async (method, args) => {
    if (method !== 'list' || args?.snapshot) return made.page(method, args)
    if (++listCalls === 2) {
      oldReply = made.page(method, args)
      await new Promise<void>((resolve) => { release = resolve })
      return oldReply
    }
    return made.page(method, args)
  })
  await shows(root, '测试任务')
  await press(root, '刷新')
  await vi.waitFor(() => expect(release).toBeDefined())
  try {
    await oldReply
    await press(root, '设置')
    await shows(root, '按名称添加已有档案')
    await press(root, '清单与目录')
    const scope = await getControl(root, '在会话中显示')
    scope.value = 'hidden'
    scope.onchange?.()
    await press(root, '保存并使用此档案')
    await shows(root, '已保存设置')
    await shows(root, '没有未完成的待办')
    expect(listCalls).toBe(3)
  } finally { release?.() }
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(root.textContent).not.toContain('测试任务')
})

it('首次读取失败仍可导入旧档案，导入后刷新失败也不恢复旧入口', async () => {
  const made = setup({ first: null, legacy })
  made.limits.push({ cmd: 'task tasklists tasks', remaining: 1, error: new Error('测试首次读取失败') })
  const root = await mount(async (method, args) => {
    if (method === 'list' && made.local.get('v4:active')) throw new Error('测试导入后刷新失败')
    return made.page(method, args)
  })
  await shows(root, '测试首次读取失败')
  await press(root, '核对旧版设置')
  const save = await getButton(root, '确认导入并保存')
  await vi.waitFor(() => expect(save.disabled).toBe(false))
  save.click()
  await shows(root, '测试导入后刷新失败')
  expect(root.textContent).not.toContain('核对旧版设置')
  expect(made.local.get('v4:active')).toBe(legacy.profile)
})

it('旧版快照补齐后仍为只读，折叠、焦点及顶层计数随刷新和重开保留', async () => {
  const made = setup({ first: null, legacy, listing: 'complete' })
  made.fixture().set(CHILD, makeTask({ parent: T, title: '测试子项' }))
  const board = await made.page<Board>('list')
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  let state: unknown
  const root = await mount(async (method, args) => {
    if (method === 'list' && args?.snapshot) return { ...board, partial: true, syncedAt: undefined }
    if (method === 'list') await promise
    return made.page(method, args)
  }, undefined, (value) => { state = value })
  try {
    await shows(root, '核对旧版设置')
    const fold = await getButton(root, '清单一—')
    expect(root.textContent).not.toContain('没有未完成的待办')
    expect([...root.walk()].some((n) => n.tag === 'button' && n.textContent === '领取')).toBe(false)
    fold.focus()
    fold.click()
  } finally { resolve() }
  await shows(root, '上次同步成功')
  const header = await getButton(root, '清单一1')
  expect(header.attributes.get('aria-expanded')).toBe('false')
  expect((globalThis as unknown as {document: {activeElement: Node}}).document.activeElement).toBe(header)
  expect(root.textContent).toContain('核对旧版设置')
  const reopened = await mount(made.page, state)
  await shows(reopened, '上次同步成功')
  const restored = await getButton(reopened, '清单一1')
  expect(restored.attributes.get('aria-expanded')).toBe('false')
  const before = made.calls.length
  restored.click()
  await press(reopened, '子任务 1')
  await shows(reopened, '测试子项')
  expect((await getButton(reopened, '清单一1')).attributes.get('aria-expanded')).toBe('true')
  expect(made.calls).toHaveLength(before)
})

it('范围未核实的空快照不显示没有待办', async () => {
  const made = setup({ listing: 'complete' })
  const board = await made.page<Board>('list')
  const root = await mount(async () => ({ ...board, rows: [], partial: true }))
  await shows(root, '任务总数待核实')
  expect(root.textContent).not.toContain('没有未完成的待办')
})

it('未赋值任务直接显示领取和忽略，预览无人工核实，仅关联一次', async () => {
  const made = setup({ listing: 'section', task: { version: '42' } })
  made.inspect.detail = (task) => {
    if (!task.custom_fields[0]?.text_value) delete task.custom_fields
    return task
  }
  let submitted = false
  let refreshing = false
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  const root = await mount(async (method, args) => {
    if (method === 'claim') submitted = true
    if (submitted && method === 'list' && !args?.snapshot) {
      refreshing = true
      await gate
    }
    return made.page(method, args)
  })
  await shows(root, '上次同步成功')
  await shows(root, '待领取')
  expect(root.textContent).not.toMatch(/查看状态|待核实|核实并领取/)
  expect((await getButton(root, '忽略')).disabled).toBe(false)
  await press(root, '领取')
  await shows(root, '清单一')
  await shows(root, '/work/a')
  expect(root.textContent).not.toContain('我已在飞书确认')
  const submit = await getButton(root, '确认领取')
  expect(submit.disabled).toBe(true)
  for (const item of root.walk()) {
    if (item.tag === 'input' && (item as Node & { type: string }).type === 'checkbox') {
      Object.assign(item, { checked: true })
      item.onchange?.()
    }
  }
  submit.click()
  try {
    await vi.waitFor(() => expect(refreshing).toBe(true))
    expect(root.textContent).toContain('正在同步飞书任务')
    expect([...root.walk()].some(n => n.tag === 'button' && n.textContent === '打开会话' && !n.disabled)).toBe(true)
  } finally { resume() }
  await vi.waitFor(() => expect(root.textContent).not.toContain('正在同步飞书任务'))
  expect((await getButton(root, '打开会话')).disabled).toBe(false)
  expect(made.calls.filter(c => c.cmd === 'task tasks patch')).toHaveLength(1)
})
it('浏览页自动续读，首批能操作，完成后才显示总数', async () => {
  const made = setup({ listing: 'section', pageSize: 50 })
  for (let i = 1; i < 40; i++) made.fixture().set('77777777-2222-4333-8444-' + String(i).padStart(12, '0'), makeTask())
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const batches: unknown[] = []
  const root = await mount(async (method, args) => {
    if (method === 'list' && args?.nextBatch) { batches.push(args.nextBatch); await gate }
    return made.page(method, args)
  })
  try {
    await shows(root, '正在分批核实任务')
    expect(root.textContent).toContain('清单一—')
    expect((await getButton(root, '领取')).disabled).toBe(false)
  } finally { release() }
  await vi.waitFor(() => expect(root.textContent).toContain('上次同步成功'), { timeout: 5000 })
  expect(root.textContent).toContain('清单一40')
  expect(root.textContent).not.toContain('待核实')
  expect(new Set(batches).size).toBe(2)
})
it('单条详情失败时在原行显示原因和重试操作', async () => {
  const made = setup({ listing: 'section' })
  made.detailFieldsOmitted.add(T)
  const root = await mount(async (method, args) => {
    if (method === 'detail') throw new Error('403 无读取权限')
    return made.page(method, args)
  })
  await shows(root, '状态未更新')
  expect(root.textContent).not.toContain('同步成功')
  await press(root, '查看状态')
  await shows(root, '403 无读取权限')
  expect((await getButton(root, '查看状态')).disabled).toBe(false)
})

it('多批未赋值任务首批可领取，整页无核实按钮，已有会话按等待状态显示', async () => {
  const made = setup({ listing: 'section', task: { version: '1', session: '旧会话｜c1' }, pageSize: 50 })
  made.chats.get('c1')!.state = 'waiting'
  for (let i = 1; i <= 39; i++) {
    const id = '77777777-2222-4333-8444-' + String(i).padStart(12, '0')
    made.fixture().set(id, makeTask({ version: '42' }))
    made.detailFieldsOmitted.add(id)
  }
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const root = await mount(async (method, args) => {
    if (method === 'list' && args?.nextBatch) await gate
    return made.page(method, args)
  })
  try {
    await vi.waitFor(() => expect(root.textContent).toContain('正在分批核实任务'), { timeout: 6000 })
    expect(root.textContent).toContain('待领取')
    expect(root.textContent).not.toMatch(/核实并领取|查看状态/)
  } finally { release() }
  await vi.waitFor(() => expect(root.textContent).toContain('上次同步成功'), { timeout: 8000 })
  const buttons = [...root.walk()].filter(n => n.tag === 'button')
  expect(buttons.filter(n => n.textContent === '领取')).toHaveLength(39)
  expect(buttons.filter(n => n.textContent === '忽略')).toHaveLength(39)
  expect(buttons.filter(n => n.textContent === '打开会话')).toHaveLength(1)
  expect(root.textContent).toContain('等你回复')
  expect(root.textContent).not.toMatch(/待核实|核实并领取|查看状态/)
  expect(made.calls.filter(c => c.cmd === 'task custom_fields list')).toHaveLength(1)
}, 16000)

it('刷新中同档案保留已知状态，最终异常覆盖旧状态，切换范围不保留', async () => {
  const { duringRefresh } = await import('./read-view.js')
  const made = setup({ listing: 'complete', task: { session: '会话｜c1' } })
  const old = await made.page<Board>('list')
  const pending = { ...old, partial: true, nextBatch: 'next', rows: old.rows.map(r => ({
    ...r, stage: '待核实' as const, verified: false, conversation: null, claimOwner: undefined
  })) }
  expect(duringRefresh(old, pending).rows[0]?.stage).toBe('进行中')
  expect(duringRefresh(old, { ...pending, nextBatch: undefined }).rows[0]?.stage).toBe('待核实')
  expect(duringRefresh(old, { ...pending, scope: 'other' }).rows[0]?.stage).toBe('待核实')
  expect(duringRefresh(old, { ...pending, profile: 'other' }).rows[0]?.stage).toBe('待核实')
})

it.each(['未配置', '未挂载'])('40 条任务字段%s，只按清单提示一次，领取直达连接', { timeout: 18000 }, async kind => {
  const first = account()
  first.revision = 1
  if (kind === '未配置') first.sessionField = ''
  const made = setup({ first, listing: 'section', task: { version: '1', field: false }, pageSize: 50 })
  made.fields.delete('L1')
  for (let i = 1; i < 40; i++) made.fixture().set('77777777-2222-4333-8444-' + String(i).padStart(12, '0'), makeTask({ version: '42', field: false }))
  const root = await mount((method, args) => made.page(method, args))
  const count = (text: string) => [...root.walk()].filter(n => n.tag === 'button' && n.textContent === text).length
  await vi.waitFor(() => expect(count('领取')).toBe(40), { timeout: 8000 })
  expect(count('忽略')).toBe(40)
  expect(count('查看状态')).toBe(0)
  expect(count('去准备会话字段')).toBe(1)
  await press(root, '领取')
  await shows(root, '飞书档案')
  await press(root, '清单一 · 准备Antumi 会话字段')
  await shows(root, '确认飞书写入')
  expect(made.calls.some(c => /custom_fields (add|create)/.test(c.cmd))).toBe(false)
  await press(root, '确认')
  await shows(root, '已找到「Antumi 会话」字段')
  expect(made.fields.get('L1')?.some(field => field.name === 'Antumi 会话')).toBe(true)
  await press(root, '取消')
  await press(root, '领取')
  await shows(root, '确认领取')
  await shows(root, '/work/a')
  expect(made.plugin.calls.some(c => c.method === 'conversations.create')).toBe(false)
  expect(made.calls.some(c => c.cmd === 'task tasks patch')).toBe(false)
})

it('省略值关联超时后，在任务行核实并复用原会话，不重复建会话', async () => {
  const made = setup({ listing: 'section', task: { version: '42' } })
  made.inspect.detail = (task) => {
    if (!task.custom_fields[0]?.text_value) delete task.custom_fields
    return task
  }
  made.limits.push({ cmd: 'task tasks patch', remaining: 1, error: new Error('关联超时') })
  const root = await mount(made.page)
  const agree = () => {
    for (const item of root.walk()) {
      if (item.tag === 'input' && (item as Node & { type: string }).type === 'checkbox') {
        Object.assign(item, { checked: true })
        item.onchange?.()
      }
    }
  }
  await press(root, '领取')
  await shows(root, '/work/a')
  agree()
  await press(root, '确认领取')
  await shows(root, '打开会话')
  await press(root, '核实领取')
  await shows(root, '请再次核实')
  await press(root, '核实领取')
  await press(root, '继续原领取')
  await shows(root, '确认复用原会话')
  expect((await getButton(root, '重试领取')).disabled).toBe(true)
  agree()
  await press(root, '重试领取')
  await vi.waitFor(() => expect(made.fixture().get(T)?.session).toContain('new-1'))
  expect(made.plugin.calls.filter(c => c.method === 'conversations.create')).toHaveLength(1)
  expect(made.calls.filter(c => c.cmd === 'task tasks patch')).toHaveLength(2)
})

it.each(['忽略', '恢复'])('本地变更%s期间保留其余 39 个可操作的任务', { timeout: 15000 }, async action => {
  const made = setup({ listing: 'complete', pageSize: 50 })
  const tasks = [T]
  for (let i = 1; i < 40; i++) {
    const id = '77777777-2222-4333-8444-' + String(i).padStart(12, '0')
    tasks.push(id)
    made.fixture().set(id, makeTask())
  }
  const restore = action === '恢复'
  if (restore) for (const task of tasks) await made.page('ignore', { task })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let changed = false
  let waiting = false
  const root = await mount(async (method, args) => {
    if (method === (restore ? 'restore' : 'ignore')) changed = true
    if (changed && method === 'list' && !args?.snapshot) { waiting = true; await gate }
    return made.page(method, args)
  })
  const buttons = () => [...root.walk()].filter(n => n.tag === 'button' && n.textContent === action && !n.disabled)
  if (restore) await press(root, '已忽略')
  await vi.waitFor(() => expect(buttons()).toHaveLength(40), { timeout: 6000 })
  try {
    await press(root, action)
    await vi.waitFor(() => expect(waiting).toBe(true))
    expect(buttons().length).toBe(39)
  } finally { release() }
  await vi.waitFor(async () => expect((await getButton(root, '刷新')).disabled).toBe(false), { timeout: 6000 })
  expect(buttons().length).toBe(39)
})

it('无字段读取权限时可本地忽略，不能领取', async () => {
  const made = setup({ listing: 'section', task: { version: '42', field: false } })
  made.limits.push({ cmd: 'task custom_fields list', remaining: 10, error: new Error('403') })
  const root = await mount(made.page)
  await shows(root, '无法读取清单字段')
  expect([...root.walk()].some(n => n.tag === 'button' && n.textContent === '领取')).toBe(false)
  await press(root, '忽略')
  await shows(root, '已忽略「测试任务」')
  await vi.waitFor(async () => expect((await getButton(root, '刷新')).disabled).toBe(false))
  expect(made.calls.some(c => c.cmd === 'task tasks patch')).toBe(false)
})
