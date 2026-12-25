import { connect, type PageHost } from '@antumi/plugin-sdk/page'
import type { Board, Claimed, Row } from '../row.js'
import { doneFrom, sections, when } from './board.js'

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  // Titles are other people's words: always textContent, never innerHTML.
  node.textContent = text
  return node
}
function button(text: string, act: () => void, className = ''): HTMLButtonElement {
  const node = element('button', className, text)
  node.type = 'button'
  node.addEventListener('click', act)
  return node
}
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)

function start(host: PageHost, root: HTMLElement): void {
  let done = doneFrom(host.state)
  const boards: { open?: Board; done?: Board } = {}
  const claiming = new Set<string>()
  let failure = ''
  let loading = false
  let latest = 0

  const show = (value: boolean) => { done = value; host.setState({ done }); failure = ''; draw(); void refresh() }
  const open = button('未完成', () => show(false))
  const recent = button('最近完成', () => show(true))
  const again = button('刷新', () => void refresh())
  const filters = element('div', 'filters')
  filters.setAttribute('role', 'group')
  filters.setAttribute('aria-label', '筛选')
  filters.append(open, recent, again)
  const head = element('div', 'head')
  head.append(element('h1', '', '飞书待办'), filters)
  // What the last click did; read out when it changes.
  const notice = element('p')
  notice.setAttribute('role', 'status')
  notice.hidden = true
  const content = element('div')
  root.replaceChildren(head, notice, content)
  const say = (text: string) => { notice.textContent = text; notice.hidden = !text }

  async function claim(row: Row): Promise<void> {
    if (claiming.has(row.guid)) return
    claiming.add(row.guid)
    say('')
    draw()
    try {
      const made = await host.call<Claimed>('claim', { task: row.guid })
      say(`已领取“${row.title}”。点系统通知打开会话，或在左侧会话列表里找“${made.title}”。${made.problem ? `但${made.problem}` : ''}`)
    } catch (error) { say(`没有确认领取成功“${row.title}”：${reason(error)}`) }
    await refresh()
    claiming.delete(row.guid)
    draw()
  }
  async function openConversation(row: Row): Promise<void> {
    if (!row.conversation) return
    try {
      await host.call('open', { conversation: row.conversation.id })
      say(`点系统通知打开会话，或在左侧会话列表里找“${row.conversation.title}”。`)
    } catch (error) { say(`打不开会话：${reason(error)}`) }
  }

  function drawRow(row: Row, claimable: boolean): HTMLElement {
    const item = element('li', 'row')
    const main = element('div', 'main')
    const { url } = row
    main.append(url ? button(row.title, () => host.open(url), 'name') : element('span', 'name', row.title))
    const due = when(row, Date.now())
    main.append(element('div', due.late ? 'sub late' : 'sub', due.text))
    const waiting = row.conversation?.waiting === true && row.stage !== '已完成'
    const action = element('div', 'action')
    if (row.stage === '待领取') {
      if (claimable) {
        const claim_ = button(claiming.has(row.guid) ? '领取中…' : '领取', () => void claim(row))
        claim_.disabled = claiming.has(row.guid)
        claim_.setAttribute('aria-label', `领取 ${row.title}`)
        action.append(claim_)
      }
    } else if (row.conversation?.gone) action.append(element('span', 'sub', '会话不在这里'))
    else if (row.conversation) {
      const go = button('打开会话', () => void openConversation(row))
      go.setAttribute('aria-label', `打开会话 ${row.title}`)
      action.append(go)
    }
    item.append(main, element('span', waiting ? 'stage waiting' : 'stage muted', waiting ? '等你回复' : row.stage), action)
    return item
  }

  function draw(): void {
    open.setAttribute('aria-pressed', String(!done))
    recent.setAttribute('aria-pressed', String(done))
    again.disabled = loading
    again.textContent = loading ? '读取中…' : '刷新'
    const board = done ? boards.done : boards.open
    const parts: HTMLElement[] = []
    if (failure) {
      const problem = element('p', 'late', `读取失败：${failure}`)
      problem.setAttribute('role', 'alert')
      parts.push(problem)
    }
    if (done) parts.push(element('p', 'sub', '最近 30 天完成的。更早的在飞书里查。'))
    for (const section of board ? sections(board) : []) {
      parts.push(element('h2', '', section.list))
      if (!section.claimable && !done) parts.push(element('div', 'sub', '没有对应的项目文件夹，要先移到对应的清单才能领取。'))
      for (const group of section.groups) {
        if (group.name) parts.push(element('h3', '', group.name))
        const list = element('ul')
        list.append(...group.rows.map((row) => drawRow(row, section.claimable)))
        parts.push(list)
      }
    }
    if (board && board.rows.length === 0) parts.push(element('p', 'muted', done ? '最近没有完成的待办。' : '没有未完成的待办。'))
    if (!board && !failure) parts.push(element('p', 'muted', '正在读取飞书任务…'))
    content.replaceChildren(...parts)
  }

  async function refresh(): Promise<void> {
    const mine = ++latest
    const wanted = done
    loading = true
    draw()
    let next: Board | undefined
    let problem = ''
    try { next = await host.call<Board>('list', { done: wanted }) } catch (error) { problem = reason(error) }
    // A slower, older answer must not replace a newer one.
    if (mine !== latest) return
    if (next) boards[wanted ? 'done' : 'open'] = next
    failure = problem
    loading = false
    draw()
  }

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refresh() })
  void refresh()
}

const root = document.getElementById('app')
if (root) connect().then((host) => start(host, root), (error: unknown) => { root.textContent = reason(error) })
