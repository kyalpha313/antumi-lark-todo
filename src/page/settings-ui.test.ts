import { afterEach, expect, it, vi } from 'vitest'
import type { Board, Family } from '../row.js'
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
  className = ''
  oncancel?: (event: { preventDefault(): void }) => void
  content = ''
  onclick?: () => void
  oninput?: () => void
  onchange?: () => void
  onsubmit?: (event: { preventDefault: () => void }) => void
  classList = { add() {} }
  readonly events = new Map<string, () => void>()
  constructor(readonly tag: string) {}
  get textContent(): string { return this.content + this.children.map((child) => child.textContent).join('') }
  set textContent(text: string) { this.replaceChildren(); this.content = text }
  get isConnected(): boolean { return this.tag === 'root' || Boolean(this.parent?.isConnected) }
  dataset: Record<string, string> = {}
  hidden = false
  attributes = new Map<string, string>()
  setAttribute(key: string, value: string) { this.attributes.set(key, value) }
  scrollTop = 0
  clientWidth = 1152
  scrollIntoView() {}
  querySelectorAll(tag: string) { return [...this.walk()].filter(node => node.tag === tag) }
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

const inflight = new Set<Promise<unknown>>()
afterEach(async () => {
  // Let the final snapshot and its session checks settle before removing the fake document.
  do {
    await Promise.allSettled(inflight)
    await new Promise<void>(resolve => setImmediate(resolve))
  } while (inflight.size)
  vi.unstubAllGlobals()
})

async function mount(call: (method: string, args?: Record<string, unknown>) => Promise<unknown>, state?: unknown, setState = (_state: unknown) => {}, on?: (name: string, fn: (event: { data: { conversationId: string } }) => void) => void) {
  vi.resetModules()
  const root = new Node('root')
  const events = new Map<string, () => void>()
  root.events.set('return', () => {
    Object.assign((globalThis as unknown as { document: object }).document, { visibilityState: 'visible' })
    events.get('visibilitychange')?.()
    Object.assign((globalThis as unknown as { document: object }).document, { visibilityState: undefined })
  })
  vi.stubGlobal('HTMLButtonElement', Node)
  vi.stubGlobal('document', { createElementNS: (_: string, tag: string) => new Node(tag), createElement: (tag: string) => new Node(tag), getElementById: () => root,
    querySelector: () => [...root.walk()].find(node => node.tag === 'dialog' && node.open),
    addEventListener: (type: string, fn: () => void) => events.set(type, fn) })
  vi.stubGlobal('Option', class extends Node {
    constructor(label: string, value: string) { super('option'); this.textContent = label; this.value = value }
  })
  connect.mockResolvedValue({ call(method: string, args?: Record<string, unknown>) {
    const response = call(method, args)
    inflight.add(response)
    return response.finally(() => inflight.delete(response))
  }, state, setState, open: vi.fn(), on })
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
  await made.plugin.schedule('sync')
  let listCalls = 0
  let release: (() => void) | undefined
  let oldReply: Promise<unknown> | undefined
  const root = await mount(async (method, args) => {
    if (method !== 'list' || args?.snapshot) return made.page(method, args)
    if (++listCalls === 1) {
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
    expect(listCalls).toBe(1)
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
  await press(root, '立即刷新')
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
  const start = made.calls.length
  await press(root, '刷新')
  await shows(root, '上次同步 ')
  expect(made.calls.length - start).toBeLessThanOrEqual(2)
  const header = await getButton(root, '清单一1')
  expect(header.attributes.get('aria-expanded')).toBe('false')
  expect((globalThis as unknown as {document: {activeElement: Node}}).document.activeElement).toBe(header)
  expect(root.textContent).toContain('核对旧版设置')
  const reopened = await mount(made.page, state)
  await shows(reopened, '上次同步 ')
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
  await shows(root, '任务总数待同步')
  expect(root.textContent).not.toContain('没有未完成的待办')
})

it('未赋值任务直接显示领取和忽略，预览无人工核实，仅关联一次', async () => {
  const made = setup({ listing: 'section', task: { version: '42' } })
  made.inspect.detail = (task) => {
    if (!task.custom_fields[0]?.text_value) delete task.custom_fields
    return task
  }
  await made.plugin.schedule('sync')
  let submitted = false
  let refreshing = false
  let reloaded = false
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  const root = await mount(async (method, args) => {
    if (method === 'claim') submitted = true
    if (submitted && method === 'list' && args?.snapshot) {
      refreshing = true
      await gate
      const result = await made.page(method, args)
      reloaded = true
      return result
    }
    return made.page(method, args)
  })
  await shows(root, '上次同步 ')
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
    expect(root.textContent).not.toContain('正在同步飞书任务')
    expect([...root.walk()].some(n => n.tag === 'button' && n.textContent === '打开会话' && !n.disabled)).toBe(true)
  } finally { resume() }
  await vi.waitFor(() => expect(reloaded).toBe(true))
  expect(root.textContent).not.toContain('正在同步飞书任务')
  expect((await getButton(root, '打开会话')).disabled).toBe(false)
  expect(made.calls.filter(c => c.cmd === 'task tasks patch')).toHaveLength(1)
})
async function background(root: Node, made: ReturnType<typeof setup>) {
  await settled(root)
  await made.plugin.schedule('sync')
  root.events.get('return')!()
}

it('手动刷新只读两次，后台分页期间可操作，完成后才显示总数', { timeout: 12000 }, async () => {
  const made = setup({ listing: 'section', pageSize: 50 })
  for (let i = 1; i < 40; i++) made.fixture().set('77777777-2222-4333-8444-' + String(i).padStart(12, '0'), makeTask())
  const root = await mount((method, args) => made.page(method, args))
  await press(root, '立即刷新')
  await shows(root, '正在首次同步')
  expect(made.calls.length).toBeLessThanOrEqual(2)
  await background(root, made)
  expect((await getButton(root, '领取')).disabled).toBe(false)
  expect(root.textContent).toContain('清单一—')
  await background(root, made)
  await background(root, made)
  await vi.waitFor(() => expect(root.textContent).toContain('上次同步 '), { timeout: 5000 })
  expect(root.textContent).toContain('清单一40')
  expect(root.textContent).not.toContain('待核实')
})
it('同步缺少详情时仅在任务状态旁提示，仍可领取和忽略，打开预览只重读当前任务', async () => {
  const m = setup({ listing: 'empty-fields', task: { version: '1' } })
  await m.plugin.schedule('sync')
  m.fixture().get(T)!.version = '2'
  m.inspect.beforeGet = () => { throw new Error('network timeout') }
  await m.page('list', { client: true, refresh: true })
  await m.plugin.schedule('sync')
  const root = await mount((method, args) => m.page(method, args))
  await settled(root)
  const list = await area(root, 'inbox-list')
  expect(list.textContent).toContain('待领取')
  expect(list.textContent).toContain('领取忽略')
  expect(root.textContent).not.toMatch(/条任务状态未更新|查看状态|任务详情未能核实/)
  const marked = () => [...list.walk()].find(node => node.attributes.get('aria-label')?.includes('上次确认'))
  expect(marked()).toBeDefined()
  m.inspect.beforeGet = () => {}
  m.fixture().get(T)!.session = '会话｜c2'
  const before = m.calls.length
  await press(list, '测试任务')
  await shows(list, '打开会话')
  expect(marked()).toBeUndefined()
  expect(m.calls.slice(before).map(c => c.cmd)).toEqual(['task tasks get'])
})

it('同步缺少详情时仍根据本机会话显示等你回复，不需要先重查清单', async () => {
  const id = '78ac1234-1234-4d11-8000-123456789abc'
  const m = setup({ chats: [id], listing: 'section', task: { version: '1', session: '原会话｜' + id } })
  await m.plugin.schedule('sync')
  m.fixture().get(T)!.version = '2'
  m.inspect.beforeGet = () => { throw new Error('network timeout') }
  await m.page('list', { client: true, refresh: true })
  m.chats.get(id)!.state = 'waiting'
  const calls = m.calls.length
  const root = await mount((method, args) => m.page(method, args))
  await shows(root, '等你回复')
  expect(root.textContent).not.toMatch(/条任务状态未更新|领取忽略/)
  const host = await connect.mock.results.at(-1)!.value
  const go = await getButton(root, '打开会话')
  for (let i = 0; i < 12; i++) go.click()
  await shows(root, '复制链接')
  go.click()
  expect(host.open).toHaveBeenCalledExactlyOnceWith('https://antumi.top/open/?lk_jump_to_browser=true#' + id)
  expect(m.plugin.calls.filter(c => c.method === 'notify')).toHaveLength(0)
  expect(root.textContent).not.toContain('系统通知')
  expect(m.calls).toHaveLength(calls)
})

it('单条详情失败时在原行显示原因和重试操作', async () => {
  const made = setup({ listing: 'section' })
  made.detailFieldsOmitted.add(T)
  await made.plugin.schedule('sync')
  const root = await mount(async (method, args) => {
    if (method === 'detail') throw new Error('403 无读取权限')
    return made.page(method, args)
  })
  await shows(root, '待同步')
  expect(root.textContent).not.toContain('条任务状态未更新')
  expect(root.textContent).toContain('上次同步 ')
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
  const root = await mount((method, args) => made.page(method, args))
  await press(root, '立即刷新')
  await shows(root, '正在首次同步')
  await background(root, made)
  await vi.waitFor(() => expect(root.textContent).toContain('待领取'), { timeout: 6000 })
  expect(root.textContent).not.toMatch(/核实并领取|查看状态/)
  await background(root, made)
  await background(root, made)
  await vi.waitFor(() => expect(root.textContent).toContain('上次同步 '), { timeout: 8000 })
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
  await press(root, '立即刷新')
  await shows(root, '正在首次同步')
  for (let i = 0; i < 3; i++) await background(root, made)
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
  await made.plugin.schedule('sync')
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
  await vi.waitFor(() => expect([...root.walk()].some(node => node.tag === 'dialog' && node.open)).toBe(false))
  await settled(root)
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
  await made.plugin.schedule('sync')
  let changed = false
  let waiting = false
  let delivered = false
  const root = await mount(async (method, args) => {
    if (method === (restore ? 'restore' : 'ignore')) changed = true
    if (changed && method === 'list' && args?.snapshot) {
      waiting = true
      await gate
      const response = await made.page(method, args)
      delivered = true
      return response
    }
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
  await vi.waitFor(() => expect(delivered).toBe(true))
  await vi.waitFor(async () => expect((await getButton(root, '刷新')).attributes.get('aria-busy')).toBe('false'), { timeout: 6000 })
  expect(buttons().length).toBe(39)
})

it('无字段读取权限时可本地忽略，不能领取', async () => {
  const made = setup({ listing: 'section', task: { version: '42', field: false } })
  made.limits.push({ cmd: 'task custom_fields list', remaining: 10, error: new Error('403') })
  await made.plugin.schedule('sync')
  const root = await mount(made.page)
  await shows(root, '无法读取清单字段')
  expect([...root.walk()].some(n => n.tag === 'button' && n.textContent === '领取')).toBe(false)
  await press(root, '忽略')
  await shows(root, '已忽略「测试任务」')
  await vi.waitFor(async () => expect((await getButton(root, '刷新')).attributes.get('aria-busy')).toBe('false'))
  expect(made.calls.some(c => c.cmd === 'task tasks patch')).toBe(false)
})

it('开页、切视图、会话事件只查本机，按 ID 去重，失败保留会话入口', async () => {
  const made = setup({ listing: 'complete', task: { session: '原名｜c1' } })
  made.fixture().set(CHILD, makeTask({ session: '原名｜c1' }))
  await made.plugin.schedule('sync')
  const calls = made.calls.length
  const handlers = new Map<string, (event: { data: { conversationId: string } }) => void>()
  const root = await mount(made.page, undefined, undefined, (name, fn) => handlers.set(name, fn))
  await shows(root, '打开会话')
  const hostReads = () => made.plugin.calls.filter(c => c.method === 'conversations.get').length
  await vi.waitFor(() => expect(hostReads()).toBe(1))
  const event = { data: { conversationId: 'c1' } }
  const chat = made.chats.get('c1')!
  chat.state = 'waiting'
  handlers.get('request.waiting')!(event)
  await shows(root, '等你回复')
  expect(hostReads()).toBe(2)
  handlers.get('turn.ended')!(event)
  await vi.waitFor(() => expect(hostReads()).toBe(3))
  expect(root.textContent).toContain('等你回复')
  chat.state = 'idle'
  handlers.get('turn.ended')!(event)
  await vi.waitFor(() => expect(root.textContent).not.toContain('等你回复'))
  made.chats.delete('c1')
  handlers.get('request.waiting')!(event)
  await vi.waitFor(() => expect(hostReads()).toBe(5))
  expect((await getButton(root, '打开会话')).disabled).toBe(false)
  await press(root, '最近完成')
  await shows(root, '最近没有完成的待办')
  await press(root, '未完成')
  await shows(root, '打开会话')
  expect(made.calls).toHaveLength(calls)
})

it('领取预览遭遇 401 立即关闭弹窗并撤下旧行，恢复授权后手动刷新', async () => {
  const made = setup({ listing: 'complete', task: { title: '失效前的合成任务' } })
  await made.plugin.schedule('sync')
  const root = await mount(made.page)
  await shows(root, '失效前的合成任务')
  made.limits.push({ cmd: 'task tasks get', remaining: 1, error: new Error('HTTP 401 unauthorized') })
  await press(root, '领取')
  await shows(root, '档案授权已失效')
  expect(root.textContent).not.toContain('失效前的合成任务')
  expect([...root.walk()].some(n => n.tag === 'dialog' && n.open)).toBe(false)
  await press(root, '刷新')
  await shows(root, '失效前的合成任务')
})

const area = (root: Node, name: string) => find(root, n => n.className === name)
const focused = () => (globalThis as unknown as { document: { activeElement: Node } }).document.activeElement
const settled = (root: Node) => vi.waitFor(async () => expect((await getButton(root, '刷新')).attributes.get('aria-busy')).toBe('false'))

it('双行列表分组和日期置于状态旁，标题预览与直达飞书分开，连续阅读只遍历展开清单中的主项', async () => {
  const m = setup({ listing: 'complete', task: { title: 'A 主项', description: '主项说明', comments: ['合成评论'] } })
  m.fixture().set(CHILD, makeTask({ parent: T, title: 'A 子项', description: '子项正文' }))
  const other = '22222222-2222-4333-8444-555555555555'
  m.fixture().set(other, makeTask({ title: 'B 主项' }))
  m.fixture().set('22222222-2222-4333-8444-555555555556', makeTask({ title: '折叠的清单', where: [{ list: 'L2', group: 'G2' }] }))
  const requests: unknown[] = []
  await m.plugin.schedule('sync')
  const root = await mount(async (name, args) => {
    if (name.startsWith('inbox_')) requests.push([name, args?.task])
    return m.page(name, args)
  })
  await shows(root, 'A 主项')
  await settled(root)
  expect((await area(root, 'meta')).textContent).toContain('待领取分组一')
  expect(root.textContent).not.toContain('选择子项一起忽略')
  const list = await area(root, 'inbox-list')
  list.scrollTop = 42
  await press(root, '清单二1')
  await press(root, '在飞书打开 · A 主项')
  expect((await connect.mock.results.at(-1)!.value).open).toHaveBeenCalledWith('https://example.test/task?guid=' + T)
  expect(requests).toEqual([])
  await press(root, '子任务 1')
  await shows(root, 'A 子项')
  await press(root, 'A 主项')
  const side = await area(root, 'reader-side')
  await shows(side, '主项说明')
  expect(side.hidden).toBe(false)
  await press(list, 'A 子项')
  expect(focused().className).toBe('reader-child selected')
  expect(requests).toEqual([['inbox_detail', T]])
  await press(side, '展开说明')
  await shows(side, '子项正文')
  await press(side, '收起说明')
  await press(side, '展开说明')
  expect(requests).toEqual([['inbox_detail', T], ['inbox_detail', CHILD]])
  await press(side, '主任务评论')
  await shows(side, '合成评论')
  expect(requests.at(-1)).toEqual(['inbox_comments', T])
  await press(side, '下一条')
  await shows(side, 'B 主项')
  expect((await getButton(side, '下一条')).disabled).toBe(true)
  await press(side, '关闭详情')
  expect(focused().textContent).toBe('B 主项')
  expect(list.scrollTop).toBe(42)
})

it('窄屏从子项进入同一弹窗，评论失败可重试，取消回焦对应标题', async () => {
  const m = setup({ listing: 'complete', task: { comments: ['合成评论乙'] } })
  m.fixture().set(CHILD, makeTask({ parent: T, title: '可定位的项' }))
  let attempts = 0
  await m.plugin.schedule('sync')
  const root = await mount(async (name, args) => {
    if (name === 'inbox_comments' && !attempts++) throw new Error('合成读取异常')
    return m.page(name, args)
  })
  const layout = await area(root, 'inbox-layout')
  layout.clientWidth = 959
  await press(root, '子任务 1')
  await press(root, '可定位的项')
  const modal = await area(root, 'reader-modal')
  await shows(modal, '第一行')
  expect(modal.open).toBe(true)
  expect(focused().className).toBe('reader-child selected')
  await press(modal, '主任务评论')
  await shows(modal, '合成读取异常')
  await press(modal, '重试')
  await shows(modal, '合成评论乙')
  modal.oncancel?.({ preventDefault() {} })
  expect(modal.open).toBe(false)
  expect(focused().textContent).toBe('可定位的项')
})

it('旧主任务详情迟到不覆盖新任务，已完成无会话时底部不显示领取', async () => {
  const m = setup({ listing: 'complete', task: { title: 'A 旧主项', description: '已过期的正文' } })
  m.fixture().set(CHILD, makeTask({ title: 'B 新主项', description: '当前正文' }))
  m.fixture().set('22222222-2222-4333-8444-555555555555', makeTask({ title: '已完成无会话', completedAt: Date.now() }))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await m.plugin.schedule('sync')
  const root = await mount(async (name, args) => {
    const value = await m.page(name, args)
    if (name === 'inbox_detail' && args?.task === T) await gate
    return value
  })
  await press(root, 'A 旧主项')
  await press(root, '下一条')
  const side = await area(root, 'reader-side')
  await shows(side, '当前正文')
  release()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(side.textContent).not.toContain('已过期的正文')
  await press(root, '最近完成')
  await press(root, '已完成无会话')
  await shows(side, '第一行')
  expect(side.textContent).not.toMatch(/领取|打开会话|忽略/)
})

it('整组忽略失败可重试，忽略后可按条恢复，保留项在原主任务中定位', async () => {
  const m = setup({ listing: 'complete' })
  m.fixture().set(CHILD, makeTask({ parent: T, title: '保留的项', session: '已领取｜c1' }))
  m.fixture().set('22222222-2222-4333-8444-555555555555', makeTask({ parent: T, title: '可忽略的项' }))
  let failed = false
  await m.plugin.schedule('sync')
  const root = await mount(async (name, args) => {
    if (name === 'ignore' && !failed) { failed = true; throw new Error('合成分页错误') }
    return m.page(name, args)
  })
  await press(root, '忽略')
  await shows(root, '合成分页错误')
  await press(root, '重试忽略')
  await shows(root, '1 条进行中的子任务仍保留在列表')
  await settled(root)
  expect(focused().textContent).toBe('保留的项')
  await press(root, '保留的项')
  const side = await area(root, 'reader-side')
  await shows(side, '第一行')
  expect(side.textContent).toContain('主任务已忽略')
  expect(side.textContent).toContain('打开会话')
  await press(root, '已忽略')
  await press(root, '本次一同忽略 1 项')
  await press(root, '恢复此项')
  await shows(root, '已恢复')
  await settled(root)
  expect(root.textContent).not.toContain('恢复整组')
  await press(root, '恢复')
  await shows(root, '没有已忽略的待办')
  await settled(root)
})

it('预览回写主项与子项，单项刷新同步解除关联，关闭后保留且不重读列表', async () => {
  const m = setup({ listing: 'complete', task: { title: '预览主项', version: '101' } })
  const parent = m.fixture().get(T)!
  const kid = makeTask({ parent: T, title: '预览子项', version: '101', where: [] })
  m.fixture().set(CHILD, kid)
  const calls: string[] = []
  await m.plugin.schedule('sync')
  const root = await mount((method, args) => { calls.push(method); return m.page(method, args) })
  await settled(root)
  const list = await area(root, 'inbox-list')
  await press(list, '子任务 1')
  await shows(list, '预览子项')
  calls.length = 0
  Object.assign(parent, { session: '合成会话｜c2', version: '102' })
  await press(list, '预览主项')
  const panel = await area(root, 'reader-side')
  await shows(panel, '第一行')
  expect(panel.textContent).toContain('打开会话')
  expect((await area(list, 'action')).textContent).toBe('打开会话')
  await press(panel, '关闭详情')
  expect((await area(list, 'action')).textContent).toBe('打开会话')
  await press(list, '预览子项')
  await shows(panel, '第一行')
  Object.assign(kid, { session: '子会话｜c1', version: '102', description: '子项最新正文' })
  await press(panel, '展开说明')
  await shows(panel, '子项最新正文')
  expect((await area(list, 'children')).textContent).toContain('打开会话')
  Object.assign(parent, { session: '', version: '103', description: '解除后正文' })
  Object.assign(kid, { title: '子项新标题', version: '103' })
  await press(panel, '仅刷新当前主任务')
  await shows(panel, '解除后正文')
  for (const node of [list, panel]) {
    expect(node.textContent).toContain('子项新标题')
    expect(node.textContent).toContain('领取忽略')
  }
  await press(panel, '关闭详情')
  expect((await area(list, 'action')).textContent).toBe('领取忽略')
  expect(calls).toEqual(Array(4).fill('inbox_detail'))
})

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

it('切换标签后接续已展开分支，同一版本只发一次请求，失败保留重试入口', async () => {
  for (const fail of [false, true]) {
    const m = setup({ listing: 'complete' })
    m.fixture().set(CHILD, makeTask({ parent: T, title: '可接续的子项' }))
    const started = gate(), reply = gate()
    let requests = 0
    await m.plugin.schedule('sync')
    const root = await mount(async (method, args) => {
      if (method === 'family' && ++requests === 1) {
        started.release()
        await reply.wait
        if (fail) throw new Error('合成子项错误')
      }
      return m.page(method, args)
    })
    await settled(root)
    await press(root, '子任务 1')
    await started.wait
    await press(root, '最近完成')
    await settled(root)
    reply.release()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(root.textContent).not.toMatch(/合成子项错误|可接续的子项/)
    await press(root, '未完成')
    await settled(root)
    if (fail) {
      await shows(root, '合成子项错误')
      await press(root, '重试子任务')
    }
    await shows(root, '可接续的子项')
    expect(requests).toBe(fail ? 2 : 1)
  }
})

it('预览中的同版本任务随宿主等待、解除关联和较新领取结果更新操作', async () => {
  const m = setup({ listing: 'complete', task: { session: '合成会话｜c1', version: '111' } })
  const initial = await m.page<Board>('list')
  let board = initial
  const root = await mount((method, args) => method === 'list' ? Promise.resolve(board) : m.page(method, args))
  await settled(root)
  const list = await area(root, 'inbox-list')
  const panel = await area(root, 'reader-side')
  await press(list, '测试任务')
  await shows(panel, '第一行')
  const row = initial.rows[0]!
  m.chats.get('c1')!.state = 'waiting'
  board = { ...initial, rows: [{ ...row, conversation: { ...row.conversation!, waiting: true } }] }
  await press(root, '刷新')
  await settled(root)
  for (const node of [list, panel]) await shows(node, '等你回复')
  board = { ...initial, rows: [{ ...row, claimVersion: 5, claimOwner: null, conversation: null, stage: '待领取' }] }
  await press(root, '刷新')
  await settled(root)
  for (const node of [list, panel]) {
    expect(node.textContent).toContain('领取忽略')
    expect(node.textContent).not.toContain('打开会话')
  }
  board = { ...initial, rows: [{ ...row, claimVersion: 6, claimFeedback: {
    stage: '领取', kind: 'linked', version: 6, sequence: 2, message: '最新反馈', conversation: 'c1' } }] }
  await press(root, '刷新')
  await settled(root)
  await press(panel, '仅刷新当前主任务')
  await shows(panel, '任务状态已变化')
  for (const node of [list, panel]) {
    expect(node.textContent).toContain('最新反馈')
    expect(node.textContent).toContain('打开会话')
    expect(node.textContent).not.toContain('领取忽略')
  }
})

it('较晚返回的旧预览不能覆盖已核实的会话，任务完成时同步从未完成和预览移除', async () => {
  const m = setup({ listing: 'section', task: { description: '旧预览说明' } })
  m.detailFieldsOmitted.add(T)
  const started = gate(), reply = gate()
  await m.plugin.schedule('sync')
  const root = await mount(async (method, args) => {
    const value = await m.page(method, args)
    if (method === 'inbox_detail') { started.release(); await reply.wait }
    return value
  })
  await settled(root)
  const list = await area(root, 'inbox-list')
  const panel = await area(root, 'reader-side')
  await press(list, '测试任务')
  await started.wait
  m.detailFieldsOmitted.delete(T)
  Object.assign(m.fixture().get(T)!, { session: '刚关联｜c2', version: '111' })
  expect(list.textContent).toContain('查看状态')
  await press(list, '查看状态')
  await shows(list, '打开会话')
  reply.release()
  await shows(panel, '打开会话')
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(root.textContent).not.toMatch(/旧预览说明|领取忽略/)
  expect(panel.textContent).toContain('仅刷新当前主任务')
  Object.assign(m.fixture().get(T)!, { version: '112', completedAt: Date.now() })
  await press(panel, '仅刷新当前主任务')
  await shows(list, '没有未完成的待办')
  expect(panel.hidden).toBe(true)
})

it('忽略另一主项后切走并返回，已展开分支仍保留且不会重复查询', async () => {
  const m = setup({ listing: 'complete', task: { title: 'A 留下' } })
  m.fixture().set(CHILD, makeTask({ parent: T, title: '待补读子项' }))
  m.fixture().set('22222222-2222-4333-8444-555555555555', makeTask({ title: 'B 移除' }))
  let calls = 0
  await m.plugin.schedule('sync')
  const root = await mount(async (method, args) => {
    const value = await m.page(method, args)
    if (method === 'family') calls++
    return value
  })
  await settled(root)
  await press(root, '子任务 1')
  await shows(root, '待补读子项')
  const b = await find(root, node => node.className === 'row' && node.textContent.includes('B 移除'))
  await press(b, '忽略')
  await shows(root, '已忽略「B 移除」')
  await press(root, '最近完成')
  await settled(root)
  await press(root, '未完成')
  await settled(root)
  await shows(root, '待补读子项')
  expect(calls).toBe(1)
  expect((await area(root, 'inbox-list')).textContent).not.toContain('B 移除')
})

it('同档案可见范围改变后，旧分支与预览都不能写回新范围或自动再查', async () => {
  const m = setup({ listing: 'complete', task: { description: '旧范围正文' } })
  m.fixture().set(CHILD, makeTask({ parent: T, title: '旧范围子项' }))
  let board = await m.page<Board>('list')
  const ready = gate(), reply = gate()
  let reads = 0
  const root = await mount(async (method, args) => {
    if (method === 'list') return board
    const result = await m.page(method, args)
    if (method === 'family' || method === 'inbox_detail') {
      if (++reads === 2) ready.release()
      await reply.wait
    }
    return result
  })
  await settled(root)
  await press(root, '子任务 1')
  await press(root, '测试任务')
  await ready.wait
  board = { ...board, scope: 'new', visibility: 'new' }
  await press(root, '刷新')
  await settled(root)
  reply.release()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect((await area(root, 'reader-side')).hidden).toBe(true)
  expect(root.textContent).not.toContain('旧范围')
  expect(reads).toBe(2)
})

it('旧预览附带的子树迟到时保留后发的展开结果和最新子项操作', async () => {
  const m = setup({ listing: 'complete' })
  m.fixture().set(CHILD, makeTask({ parent: T, title: '旧分支' }))
  const ready = gate(), reply = gate()
  await m.plugin.schedule('sync')
  const root = await mount(async (method, args) => {
    const result = await m.page(method, args)
    if (method === 'inbox_detail') { ready.release(); await reply.wait }
    if (method === 'family') {
      const family = result as Family
      return { ...family, rows: family.rows.map(row => ({ ...row, title: '新分支', stage: '进行中',
        conversation: { id: 'c1', title: '合成会话', waiting: false, gone: false } })) }
    }
    return result
  })
  await settled(root)
  await press(root, '测试任务')
  await ready.wait
  await press(root, '子任务 1')
  await shows(root, '新分支')
  reply.release()
  const panel = await area(root, 'reader-side')
  await shows(panel, '第一行')
  for (const node of [panel, await area(root, 'inbox-list')]) {
    expect(node.textContent).toContain('新分支')
    expect(node.textContent).toContain('打开会话')
    expect(node.textContent).not.toContain('旧分支')
  }
})

it('本地忽略取消在途分支时，同版本快照只补一次仍缺失的展开结果', async () => {
  const m = setup({ listing: 'complete', task: { title: 'A 展开' } })
  m.fixture().set(CHILD, makeTask({ parent: T, title: '恢复分支' }))
  const other = '22222222-2222-4333-8444-555555555555'
  m.fixture().set(other, makeTask({ title: 'B 忽略' }))
  let board = await m.page<Board>('list')
  const started = gate(), reply = gate()
  let reads = 0
  const root = await mount(async (method, args) => {
    if (method === 'list') return board
    if (method === 'ignore') {
      board = { ...board, rows: board.rows.filter(item => item.guid !== other) }
      return { tasks: [other], undo: 'local', kept: {} }
    }
    const result = await m.page(method, args)
    if (method === 'family' && ++reads === 1) {
      started.release()
      await reply.wait
      throw new Error('已取消的分支异常')
    }
    return result
  })
  await settled(root)
  await press(root, '子任务 1')
  await started.wait
  await press(await find(root, node => node.className === 'row' && node.textContent.includes('B 忽略')), '忽略')
  await shows(root, '恢复分支')
  reply.release()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(root.textContent).not.toContain('已取消的分支异常')
  expect(reads).toBe(2)
})

it('子项单独忽略后撤销，已展开的树原位恢复，不重拉列表', async () => {
  const m = setup({ listing: 'complete', task: { title: '保留的主项' } })
  m.fixture().set(CHILD, makeTask({ parent: T, title: '单独操作的子项', where: [] }))
  await m.plugin.schedule('sync')
  const start = m.calls.length
  const root = await mount((name, args) => m.page(name, args))
  await settled(root)
  await press(root, '子任务 1')
  const branch = await find(root, node => node.className === 'row' && node.textContent.includes('单独操作的子项'))
  await press(branch, '忽略')
  await shows(root, '已忽略「单独操作的子项」')
  await settled(root)
  const list = await area(root, 'inbox-list')
  expect(list.textContent).not.toContain('单独操作的子项')
  await press(root, '撤销')
  await shows(root, '已恢复')
  await shows(list, '单独操作的子项')
  expect(m.calls.slice(start).filter(c => c.cmd === 'task tasklists tasks')).toHaveLength(0)
})

it('收件箱标题在前，待同步在第二行，不把未知当成待领取', async () => {
  const made = setup({ listing: 'complete' })
  const board = await made.page<Board>('list')
  const root = await mount(async () => ({ ...board, rows: board.rows.map(r => ({ ...r, stage: '待核实', verified: false })) }))
  await shows(root, '测试任务')
  const main = await find(root, n => n.className === 'main' && n.textContent.includes('测试任务'))
  expect(main.children.slice(0, 2).map(n => n.className)).toEqual(['heading', 'meta'])
  expect(main.children[1]!.textContent).toContain('待同步')
  expect([...root.walk()].some(n => n.tag === 'button' && n.textContent === '领取')).toBe(false)
})

it.each(['open', 'done'])('临时改名失败不在列表或预览提供同步按钮或错误提示（%s）', async mode => {
  const first = account()
  first.prefs.prefix = true
  const made = setup({ first, listing: 'complete', task: { session: '已关联｜c1', completedAt: mode === 'done' ? Date.now() - 5000 : null } })
  await made.plugin.schedule('sync')
  made.local.set('v4:profile:fixture:title-notice:c1', '飞书操作失败：Failed to list tasklist')
  const root = await mount((method, args) => made.page(method, args), { mode })
  const list = await area(root, 'inbox-list')
  await shows(list, '打开会话')
  expect(root.textContent).not.toMatch(/同步标题|Failed to list tasklist/)
  await press(list, '测试任务')
  await shows(await area(root, 'reader-side'), '打开会话')
  expect(root.textContent).not.toMatch(/同步标题|Failed to list tasklist/)
})

it('手改冲突只提示如何调整，不弹窗、不提供同步按钮', async () => {
  const first = account()
  first.prefs.prefix = true
  const made = setup({ first, listing: 'complete' })
  await made.call('claim_todo', { task: T, confirmed: true, confirm_field: true })
  made.chats.get('c1')!.title = '[已完成] 手改'
  await made.call('sync_todo_title', { confirmed: true })
  await made.plugin.schedule('sync')
  const root = await mount((method, args) => made.page(method, args))
  await shows(root, '打开会话')
  expect(root.textContent.match(/请去掉/g)).toHaveLength(1)
  expect(root.textContent).not.toContain('同步标题')
})

it.each(['open', 'done'])('会话链接在预览中使用准确的会话 ID，打不开时保留复制入口（%s）', async mode => {
  const id = '234bad22-0000-4000-8000-000000000002'
  const m = setup({ chats: [id], listing: 'complete', task: { session: '同名会话｜' + id, completedAt: mode === 'done' ? Date.now() - 5000 : null } })
  await m.plugin.schedule('sync')
  const root = await mount(m.page, { mode })
  const host = await connect.mock.results.at(-1)!.value
  host.open.mockImplementation(() => { throw new Error('no browser') })
  await press(await area(root, 'inbox-list'), '测试任务')
  const panel = await area(root, 'reader-side')
  await press(panel, '打开会话')
  await shows(root, '复制链接')
  expect(host.open).toHaveBeenCalledExactlyOnceWith('https://antumi.top/open/?lk_jump_to_browser=true#' + id)
  expect(root.textContent).not.toMatch(/no browser|发送通知/)
  expect(m.plugin.calls.some(c => c.method === 'notify')).toBe(false)
})

it('会话链接读取期间再次点同一入口只请求一次，切换档案不打开旧会话', async () => {
  const id = '42bf3919-9cc5-4187-868b-b90b249041da'
  const m = setup({ chats: [id], listing: 'complete', task: { session: '会话｜' + id } })
  await m.plugin.schedule('sync')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  const root = await mount(async (method, args) => {
    if (method === 'open') { reads++; await gate }
    return m.page(method, args)
  })
  const host = await connect.mock.results.at(-1)!.value
  try {
    const go = await getButton(root, '打开会话')
    go.click()
    go.click()
    expect(reads).toBe(1)
    m.local.set('v4:active', 'another')
  } finally { release() }
  await settled(root)
  expect(host.open).not.toHaveBeenCalled()
  expect(root.textContent).not.toContain('复制链接')
})

it('会话链接优先使用领取回执里的会话，复制成功时给出反馈', async () => {
  const id = '9119c8e5-c7f5-4bdb-8a9d-706caf772007'
  const m = setup({ chats: [id], listing: 'complete' })
  const board = await m.page<Board>('list')
  const row = board.rows[0]!
  row.claimFeedback = { kind: 'linked', stage: '已关联', message: '领取成功', conversation: id, version: (row.claimVersion ?? 0) + 1 }
  const writeText = vi.fn(async (_value: string) => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const root = await mount((method, args) => method === 'list' ? Promise.resolve(board) : m.page(method, args))
  await press(root, '打开会话')
  await press(root, '复制链接')
  await shows(root, '会话链接已复制')
  expect(writeText).toHaveBeenCalledExactlyOnceWith('https://antumi.top/open/?lk_jump_to_browser=true#' + id)
})

it.each([true, false])('会话链接区分宿主找不到目标与临时故障，不打开链接或更改关联（不可见 %s）', async missing => {
  const id = '234bad22-0000-4000-8000-000000000003'
  const session = '已关联｜' + id
  const m = setup({ chats: [id], listing: 'complete', task: { session } })
  await m.plugin.schedule('sync')
  const root = await mount(async (method, args) => {
    if (!missing && method === 'open') throw new Error('模拟超时')
    return m.page(method, args)
  })
  await shows(root, '打开会话')
  if (missing) m.chats.delete(id)
  const calls = m.calls.length
  await press(root, '打开会话')
  if (missing) {
    await shows(root, '当前主机找不到此会话，或插件无权查看')
    await press(root, '如何处理')
    await shows(root, '确认原会话已删除')
    expect(root.textContent).toContain('核实关联')
    await press(root, '知道了')
  } else {
    await shows(root, '无法访问关联会话')
    expect(root.textContent).not.toMatch(/已删除|如何处理|清空/)
  }
  expect((await connect.mock.results.at(-1)!.value).open).not.toHaveBeenCalled()
  expect(m.plugin.calls.some(c => c.method === 'notify')).toBe(false)
  expect(m.fixture().get(T)?.session).toBe(session)
  expect(m.calls).toHaveLength(calls)
})

it.each([false, true])('重绘预览时焦点留在主任务的会话入口（主子共用会话 %s）', async shared => {
  const parent = '234bad22-0000-4000-8000-000000000011'
  const child = shared ? parent : '234bad22-0000-4000-8000-000000000012'
  const m = setup({ listing: 'complete', chats: [parent, child], task: { session: '同名｜' + parent } })
  m.fixture().set(CHILD, makeTask({ parent: T, title: '合成子项', session: '同名｜' + child }))
  await m.plugin.schedule('sync')
  const root = await mount(m.page)
  await press(await area(root, 'inbox-list'), '测试任务')
  const panel = await area(root, 'reader-side')
  const footer = () => find(panel, node => node.tag === 'footer')
  await shows(panel, '合成子项')
  const childRow = await find(panel, node => node.className === 'reader-child')
  await shows(childRow, '打开会话')
  const before = await getButton(await footer(), '打开会话')
  before.focus()
  // Programmatic click repaints the reader without moving keyboard focus.
  await press(panel, '任务说明')
  const after = await getButton(await footer(), '打开会话')
  expect(after === before).toBe(false)
  expect(focused() === after).toBe(true)
  focused().click()
  await shows(root, '复制链接')
  const host = await connect.mock.results.at(-1)!.value
  expect(host.open).toHaveBeenCalledExactlyOnceWith('https://antumi.top/open/?lk_jump_to_browser=true#' + parent)
})

function captureDirectoryPolls() {
  const queued: (() => void)[] = []
  const original = globalThis.setTimeout
  vi.stubGlobal('setTimeout', (fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 15000) return queued.push(fn)
    return Reflect.apply(original, globalThis, [fn, ms, ...args])
  })
  return queued
}

it('清单续读中关闭再打开设置，后台完成后自动合并目录且可保存当前编辑', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  m.catalog.get('fixture')![0]!.name = '更新后的目录'
  const root = await mount(m.page)
  const timers = captureDirectoryPolls()
  await press(root, '设置')
  await press(root, '清单与目录')
  await press(root, '刷新清单与项目')
  await shows(root, '正在后台更新')
  await press(root, '取消')
  await press(root, '设置')
  await press(root, '清单与目录')
  const control = await getControl(root, '项目目录')
  control.value = ''
  control.onchange?.()
  expect(timers).toHaveLength(2)
  for (const timer of timers.splice(0)) timer()
  await vi.waitFor(() => expect(timers).toHaveLength(1))
  expect(await getControl(root, '项目目录')).toBe(control)
  await m.plugin.schedule('sync')
  timers.shift()!()
  await shows(root, '已刷新清单与项目')
  await shows(root, '更新后的目录')
  expect((await getControl(root, '项目目录')).value).toBe('')
  await press(root, '保存并使用此档案')
  await shows(root, '已保存设置')
  expect(m.local.get('v4:account:fixture')).toMatchObject({ lists: [expect.objectContaining({ name: '更新后的目录', path: null }), expect.anything(), expect.anything()] })
})

it('清单续读与展开分组各自排队，分组轮询先返回仍可保存草稿', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  m.catalog.get('fixture')![0]!.groups.push({ guid: 'G4', name: '四' }, { guid: 'G5', name: '五' })
  const root = await mount(m.page)
  const timers = captureDirectoryPolls()
  await press(root, '设置')
  await press(root, '清单与目录')
  await press(root, '刷新清单与项目')
  await shows(root, '正在后台更新')
  const control = await getControl(root, '项目目录')
  control.value = ''
  control.onchange?.()
  await press(root, '清单一')
  await vi.waitFor(() => expect(timers).toHaveLength(2))
  await m.plugin.schedule('sync')
  await m.plugin.schedule('sync')
  timers.pop()!()
  await shows(root, '五')
  timers.pop()!()
  await shows(root, '已刷新清单与项目')
  expect((await getControl(root, '项目目录')).value).toBe('')
  await press(root, '保存并使用此档案')
  await shows(root, '已保存设置')
})

it('清单续读权限失败保留旧清单，不误报刷新成功', async () => {
  const m = setup({ listing: 'complete', pageSize: 1 })
  const root = await mount(m.page)
  const timers = captureDirectoryPolls()
  await press(root, '设置')
  await press(root, '清单与目录')
  await press(root, '刷新清单与项目')
  await shows(root, '正在后台更新')
  m.limits.push({ cmd: 'task tasklists list', remaining: 1, error: new Error('HTTP 403') })
  await m.plugin.schedule('sync')
  timers.shift()!()
  await shows(root, '没有读取权限')
  expect(root.textContent).not.toContain('已刷新清单与项目')
  expect(root.textContent).toContain('清单一')
  expect((await getButton(root, '保存并使用此档案')).disabled).toBe(false)
})
