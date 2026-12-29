import type { PageHost } from '@antumi/plugin-sdk/page'
import type { Board, Family, InboxDetail, Row } from '../row.js'
import { openableTaskUrl } from './board.js'
import { button, element, icon, iconButton } from './inbox-dom.js'

type Source = {
  notice: HTMLElement
  board: () => Board | undefined
  roots: () => Row[]
  family: (id: string) => Family | undefined
  current: (row: Row) => Row
  branchToken: (id: string) => unknown
  acceptDetail: (base: Row, result: Row) => boolean
  received: (id: string, family: Family) => void
  render: (row: Row, root: Row) => { meta: HTMLElement; notes: HTMLElement; actions: HTMLElement }
  focus: (id: string) => void
  draw: () => void
  reset: () => void
}
type Preview = {
  root: Row; target: string; visibility?: string; profile: string; version: string
  detail?: InboxDetail; error?: string; discussion: boolean; comments?: string[]; commentError?: string; pending?: boolean
  bodies: Map<string, string>; expanded: Set<string>; loading: Set<string>; failures: Map<string, string>
  branches: Map<string, Family>; versions: Map<string, string>
}
const version = (row: Row) => JSON.stringify([row.version ?? row.observed, row.ignoreUndo, row.parent, row.title])
const state = (row: Row) => JSON.stringify([version(row), row.observed, row.ignored, row.completedAt,
  row.claimVersion, row.claimFeedback, row.claimOwner, row.stage, row.pending, row.conversation, row.release])
const reason = (error: unknown) => error instanceof Error ? error.message : String(error)

export function createReader(host: Pick<PageHost, 'call' | 'open'>, layout: HTMLElement, source: Source) {
  const side = element('aside', 'reader-side')
  const modal = element('dialog', 'reader-modal')
  const panel = element('div', 'reader')
  const scroll = element('div', 'reader-scroll')
  scroll.tabIndex = 0
  let session: Preview | undefined
  let focusTarget = false
  side.hidden = true
  side.setAttribute('aria-label', '任务详情')
  modal.setAttribute('aria-labelledby', 'reader-title')
  layout.append(side)
  const position = () => {
    if (!session) return
    const wide = layout.clientWidth >= 960
    side.hidden = !wide
    if (wide && !side.contains(panel)) {
      modal.close()
      modal.remove()
      side.append(panel)
      layout.append(source.notice)
    } else if (!wide && !modal.open) {
      layout.append(modal)
      modal.append(panel, source.notice)
      modal.showModal()
    }
  }
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(position).observe(layout)
  function close(focus = true) {
    if (!session) return
    const { target } = session
    session = undefined
    if (modal.open) modal.close()
    modal.remove()
    layout.append(source.notice)
    panel.remove()
    panel.replaceChildren()
    scroll.replaceChildren()
    side.hidden = true
    if (focus) { source.draw(); source.focus(target) }
  }
  modal.oncancel = event => { event.preventDefault(); close() }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && session && !modal.open && !document.querySelector('dialog[open]')) {
      event.preventDefault()
      close()
    }
  })
  const args = (s: Preview, row: Row) => ({
    profile: s.profile, visibility: s.visibility, task: row.guid, parent: row.parent, ignored: row.ignored
  })
  function failed(s: Preview, error: unknown, apply: (message: string) => void) {
    if (session !== s) return
    const message = reason(error)
    if (/账号已切换|待办范围已变化|档案身份|登录状态不可用|设置已在其他窗口更新/.test(message)) source.reset()
    else apply(message)
  }
  async function read(s: Preview, row: Row, refresh = false, branch = false) {
    const id = row.guid
    if (s.loading.has(id)) return
    s.loading.add(id)
    s.failures.delete(id)
    const main = id === s.root.guid
    const board = source.board()
    const before = state(row)
    const token = source.branchToken(id)
    if (!main) s.versions.set(id, version(row))
    const family = (main || branch) && !row.ignored && !row.completedAt && (refresh || !source.family(id)?.complete)
    try {
      const result = await host.call<InboxDetail>('inbox_detail', { ...args(s, row), family, refresh })
      if (session !== s || result.row.guid !== id || !main && !s.versions.has(id)) return
      const live = source.board()
      const parent = row.parent && (s.branches.get(row.parent) ?? source.family(row.parent))
      const base = main ? source.roots().find(item => item.guid === id) :
        parent ? parent.rows.find(item => item.guid === id) : undefined
      // Only the request's own observation may advance its anchor. A replacement
      // board, newer action or changed branch must win over an in-flight result.
      if (!board || !live || live.scope !== board.scope || live.familyRevision !== board.familyRevision ||
          row.ignored !== result.row.ignored || (!row.ignored &&
          (!base || state(source.current(base)) !== before || !source.acceptDetail(base, result.row)))) {
        throw new Error('任务状态已变化，请重新读取')
      }
      if (main) {
        s.detail = result
        if (!row.ignored) s.version = version(result.row)
      } else if (!row.ignored) s.versions.set(id, version(result.row))
      s.bodies.set(id, result.description)
      // Expansion may have completed or restarted independently while the
      // description was loading. Never roll its branch back with this response.
      if (source.branchToken(id) !== token) return
      if (result.familyError) s.failures.set(id, result.familyError)
      if (result.family) {
        if (result.family.complete) {
          s.branches.delete(id)
          source.received(id, result.family)
        }
        else {
          s.branches.set(id, result.family)
          s.failures.set(id, '部分子任务尚未读全')
        }
      }
      for (const child of result.family?.rows ?? []) {
        const summary = result.summaries?.[child.guid]
        if (summary && version(source.current(child)) === version(child) && !s.bodies.has(child.guid)) {
          s.versions.set(child.guid, version(child))
          s.bodies.set(child.guid, summary)
        }
      }
    } catch (error) {
      failed(s, error, text => { if (main) s.error = text; else s.failures.set(id, text) })
    } finally {
      s.loading.delete(id)
      if (session === s) source.draw()
    }
  }
  function open(root: Row, target = root.guid, refresh = false) {
    const board = source.board()
    if (!board) return
    if (target === root.guid) target = source.family(root.guid)?.rows.find(item => item.parentContext?.guid === root.guid)?.guid ?? target
    focusTarget = true
    if (!refresh && session?.root.guid === root.guid) {
      session.target = target
      session.discussion = false
    } else {
      scroll.scrollTop = 0
      session = { root, target, profile: board.profile, visibility: board.visibility, version: version(root),
        discussion: false, bodies: new Map(), failures: new Map(), loading: new Set(), expanded: new Set(),
        branches: new Map(), versions: new Map() }
      void read(session, root, refresh)
    }
    source.draw()
  }
  async function comments(s: Preview) {
    s.discussion = true
    if (s.comments || s.pending) return draw()
    s.pending = true
    s.commentError = undefined
    draw()
    try {
      const result = await host.call<string[]>('inbox_comments', args(s, s.root))
      if (session === s) s.comments = result
    } catch (error) { failed(s, error, text => { s.commentError = text }) }
    finally { if (session === s) { s.pending = false; draw() } }
  }
  function draw() {
    const s = session
    if (!s) return
    const board = source.board()
    const roots = source.roots()
    const index = roots.findIndex(item => item.guid === s.root.guid)
    const current = roots[index]
    if (!board || board.profile !== s.profile || board.visibility !== s.visibility || !current || current.ignored !== s.root.ignored || current.ignoreUndo !== s.root.ignoreUndo) {
      close(false)
      return
    }
    if (version(current) !== s.version) {
      s.version = version(current)
      s.detail = undefined
      s.error = '任务已更新，请重新读取说明'
    }
    s.root = current
    // The body belongs to this preview. Both sets of controls use the same
    // current row, even when only host state changed and updated_at stayed put.
    const row = current.ignored && s.detail ? s.detail.row : current
    const orphan = Boolean(row.parent && !row.ignored)
    const rootName = orphan ? '子任务' : '主任务'
    const prev = document.activeElement instanceof HTMLButtonElement && panel.contains(document.activeElement)
      ? document.activeElement.dataset.reader : undefined
    const oldTop = scroll.scrollTop
    const focusedTarget = scroll.contains(document.activeElement) && document.activeElement?.tagName !== 'BUTTON'
    const header = element('header')
    const list = board.lists.find(list => list.id === row.location?.list && !list.hidden && !list.missing)
    const group = list?.groups.find(group => group.id === row.location?.group && !group.missing)
    header.append(element('span', 'muted', [list?.name, group?.name].filter(Boolean).join(' / ') || (row.ignored ? '已忽略' : '无清单')))
    const tools = element('div', 'reader-tools')
    header.append(tools)
    const url = openableTaskUrl(row.url)
    if (url) {
      const link = button('在飞书打开', () => host.open(url), 'reader-link')
      link.append(icon('external'))
      tools.append(link)
    }
    const reload = iconButton('仅刷新当前' + rootName, 'refresh', () => open(current, s.target, true))
    reload.disabled = s.loading.has(row.guid)
    tools.append(reload)
    for (const delta of [-1, 1]) {
      const to = roots[index + delta]
      const move = iconButton(delta < 0 ? '上一条' : '下一条', delta < 0 ? 'previous' : 'next', () => { if (to) open(to) })
      move.disabled = !to
      tools.append(move)
    }
    tools.append(iconButton('关闭详情', 'close', () => close()))
    const title = element('h2', '', row.title)
    title.id = 'reader-title'
    title.tabIndex = -1
    const { meta, notes, actions } = source.render(row, current)
    scroll.replaceChildren(title, meta, notes)
    const tabs = element('div', 'reader-tabs')
    const body = button('任务说明', () => { s.discussion = false; draw() })
    const talk = button('主任务评论', () => void comments(s))
    body.setAttribute('aria-pressed', String(!s.discussion))
    talk.setAttribute('aria-pressed', String(s.discussion))
    tabs.append(body)
    if (!orphan) tabs.append(talk)
    scroll.append(tabs)
    let target: HTMLElement | undefined = s.target === row.guid ? title : undefined
    function hint(text: string, retry?: () => void) {
      const line = element('p', retry ? 'late' : 'muted', text)
      line.setAttribute('role', 'status')
      if (retry) line.append(button('重试', retry))
      scroll.append(line)
    }
    const seen = new Set([row.guid])
    const children = (parent: Row, path: string[]) => {
      const family = s.branches.get(parent.guid) ?? source.family(parent.guid)
      if (!family?.rows.length) return
      if (!path.length) scroll.append(element('h3', '', '子任务 · ' + family.rows.length))
      for (const raw of family.rows) {
        const item = source.current(raw)
        const id = item.guid
        if (seen.has(id)) continue
        seen.add(id)
        if (s.versions.has(id) && s.versions.get(id) !== version(item)) {
          s.versions.delete(id)
          s.bodies.delete(id)
          s.expanded.delete(id)
          s.branches.delete(id)
          s.failures.delete(id)
        }
        const kid = element('section', 'reader-child' + (id === s.target ? ' selected' : '') + (path.length ? ' nested' : ''))
        kid.tabIndex = -1
        if (id === s.target) target = kid
        if (path.length > 1) kid.append(element('div', 'sub', path.join(' / ')))
        const parts = source.render(item, current)
        const heading = element('div', 'heading')
        heading.append(element('strong', '', item.title))
        const link = openableTaskUrl(item.url)
        if (link) heading.append(iconButton('在飞书打开 · ' + item.title, 'external', () => host.open(link)))
        kid.append(heading, parts.meta, parts.notes)
        const show = s.expanded.has(id)
        const more = element('div', 'disclosure')
        const toggle = button(show ? '收起说明' : '展开说明', () => {
          if (!s.expanded.delete(id)) {
            s.expanded.add(id)
            if (!s.bodies.has(id)) void read(s, item)
          }
          draw()
        }, 'tree')
        toggle.dataset.reader = 'body-' + id
        toggle.setAttribute('aria-expanded', String(show))
        more.append(toggle)
        if (item.children !== 0 && !item.ignored && !s.branches.has(id) && !source.family(id))
          more.append(button('查看下级', () => { void read(s, item, false, true); draw() }, 'tree'))
        kid.append(more)
        if (show && s.bodies.has(id)) kid.append(element('p', 'reader-body', s.bodies.get(id) || '暂无说明'))
        if (s.loading.has(id)) kid.append(element('p', 'sub', '正在读取…'))
        const error = s.failures.get(id)
        if (error) {
          const message = element('p', 'late', error)
          message.append(button('重试', () => { void read(s, item, true, s.bodies.has(id)); draw() }))
          kid.append(message)
        }
        kid.append(parts.actions)
        scroll.append(kid)
        children(item, path.concat(item.title))
      }
    }
    if (s.discussion) {
      if (s.commentError) hint(s.commentError, () => void comments(s))
      else if (!s.comments) hint('正在读取评论…')
      else if (!s.comments.length) hint('暂无评论')
      else for (const text of s.comments) scroll.append(element('p', 'reader-body', text))
    } else {
      if (s.error) hint(s.error, () => open(current, s.target, true))
      else if (!s.detail) hint('正在读取任务…')
      else scroll.append(element('p', 'reader-body', s.detail.description || '暂无说明'))
      children(row, [])
      const problem = s.failures.get(row.guid)
      if (problem) hint(problem, () => open(current, s.target, true))
    }
    const footer = element('footer')
    if (actions.childElementCount) footer.append(element('span', 'muted', rootName), actions)
    panel.replaceChildren(header, scroll, footer)
    position()
    scroll.scrollTop = oldTop
    const buttons = Array.from(panel.querySelectorAll('button'))
    buttons.forEach((node, i) => { node.dataset.reader ??= node.title || node.textContent + '-' + i })
    if (focusTarget && target) {
      focusTarget = false
      target.focus({ preventScroll: true })
      if (target === title) scroll.scrollTop = 0
      else target.scrollIntoView({ block: 'nearest' })
    } else if (focusedTarget && target) target.focus({ preventScroll: true })
    else if (prev) (buttons.find(node => node.dataset.reader === prev) ?? title).focus({ preventScroll: true })
  }
  return { open, draw, close, current: () => session?.root.guid, selected: () => session?.target }
}
