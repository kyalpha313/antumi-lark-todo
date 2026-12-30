import { connect, type PageHost } from '@antumi/plugin-sdk/page'
import type { Account, AgentCatalog, Board, BoardReply, ClaimFeedback, ClaimPreview, Claimed, Directory, Family, IgnoreResult, Membership, Mode, NumberFieldChoice, ProfileCatalog, Row, Settings } from '../row.js'
import { groupedRows, inboxDate, readerGroups, mergeDraft, openableTaskUrl, requestVersions, rowFeedback, viewFrom } from './board.js'
import { acceptsFieldResult, allowsProfileByName, profileSelectionProblem } from './settings-state.js'
import { canOverlay, currentRow, duringRefresh, familyRequests as createFamilyRequests, visibleRows } from './read-view.js'
import { listFolds, listSections } from './list-fold.js'
import { guides, MAX_GUIDE } from '../guides.js'
import { authFailure, accessMessage, LEGACY_SOURCE_CHANGED, WRITE_ACCESS, type WriteAccess } from '../access.js'

import { element, button, icon, iconButton } from './inbox-dom.js'
import { createReader } from './inbox-reader.js'

function label(text: string, input: HTMLElement): HTMLLabelElement {
  const line = element('label', 'field')
  line.append(element('span', '', text), input)
  return line
}
function select(opts: [string, string][], value: string, change: (value: string) => void): HTMLSelectElement {
  const input = element('select')
  for (const [id, name] of opts) input.add(new Option(name, id))
  input.value = value
  input.onchange = () => change(input.value)
  return input
}
function input(value: string, change: (value: string) => void, placeholder = ''): HTMLInputElement {
  const control = element('input')
  control.value = value
  control.placeholder = placeholder
  control.oninput = () => change(control.value)
  return control
}
function textarea(value: string, change: (value: string) => void) {
  const control = element('textarea')
  control.rows = 4
  control.maxLength = MAX_GUIDE
  control.value = value
  control.oninput = () => change(control.value)
  return control
}
function check(value: boolean, change: (value: boolean) => void): HTMLInputElement {
  const control = element('input')
  control.type = 'checkbox'
  control.checked = value
  control.onchange = () => change(control.checked)
  return control
}
function dialog(title: string) {
  const node = element('dialog')
  const heading = element('h2', '', title)
  heading.id = `dialog-${title}`
  node.setAttribute('aria-labelledby', heading.id)
  const body = element('div', 'dialog-body')
  const foot = element('div', 'foot')
  const status = element('p', 'sub')
  status.setAttribute('role', 'status')
  const close = element('button', '', '取消')
  close.type = 'button'
  close.onclick = () => node.close()
  node.append(heading, body, status, foot)
  const actions = (...items: HTMLElement[]) => foot.replaceChildren(close, ...items)
  actions()
  const busy = (value: boolean) => {
    close.disabled = value
    node.oncancel = (event) => { if (value) event.preventDefault() }
  }
  return { node, body, status, actions, close, busy }
}
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const keys = { open: '未完成', done: '最近完成', ignored: '已忽略' }
const modeKeys = Object.keys(keys) as Mode[]
const errorText = (what: string, error: unknown) => `${what}：${reason(error)}`

function start(host: PageHost, root: HTMLElement): void {
  let mode = viewFrom(host.state)
  let profile: string | undefined
  const boards: Partial<Record<Mode, Board>> = {}
  const families = new Map<string, Family>()
  const familyRequests = createFamilyRequests<Family>()
  const familyBoards = new Map<string, number | undefined>()
  const familyStatus = new Map<string, { revision?: number; loading?: true; error?: string }>()
  const rowRequests = requestVersions()
  const claimBusy = new Set<string>()
  const pageState = host.state as { claimFeedback?: [string, ClaimFeedback][] } | null
  const feedback = new Map(pageState?.claimFeedback ?? [])
  const folds = listFolds(host.state)
  const claimKey = (guid: string, named = profile) => JSON.stringify([named, guid])
  const saveState = () => host.setState(folds.withState({ mode, claimFeedback: [...feedback].slice(-24) }))
  const setFeedback = (key: string, note: ClaimFeedback) => {
    const previous = feedback.get(key)
    if ((previous?.version ?? 0) > (note.version ?? 0) ||
        previous?.version === note.version && (previous?.sequence ?? 0) > (note.sequence ?? 0)) return
    feedback.delete(key)
    feedback.set(key, { ...note, message: note.message.slice(0, 400) })
    saveState()
  }
  const expanded = new Set<string>()
  const busy = new Set<string>()
  let failure = ''
  let loading = false
  let revision = 0
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  const details = new Map<string, Row>()
  const reading = new Set<string>()
  const detailMessages = new Map<string, string>()
  function cancelDetails() {
    reading.clear()
    detailMessages.clear()
    rowRequests.invalidate()
  }
  let catalog: Directory[] = []
  let writeAccess: WriteAccess | undefined

  const settingsBtn = iconButton('设置', 'settings', () => void settings())
  const again = iconButton('刷新', 'refresh', () => void refresh(true))
  const stamp = element('span', 'stamp')
  const tools = element('div', 'toolbar-tools')
  tools.append(stamp, again, settingsBtn)
  const filters = element('div', 'filters')
  filters.setAttribute('role', 'group')
  filters.setAttribute('aria-label', '待办操作')
  const modes = modeKeys.map((value) => button(keys[value], () => {
    if (mode !== value) {
      cancelDetails()
      // A tab switch hides the open board without invalidating its pending branches.
      reader.close(false)
      mode = value
      content.scrollTop = 0
    }
    saveState()
    failure = ''
    void refresh()
  }))
  filters.append(...modes, tools)
  const head = element('div', 'head')
  head.append(filters)
  const notice = element('div', 'notice toast')
  notice.setAttribute('role', 'status')
  notice.hidden = true
  const content = element('div', 'inbox-list')
  const layout = element('div', 'inbox-layout')
  const pane = element('div', 'inbox-pane')
  pane.append(head, content)
  layout.append(pane)
  root.replaceChildren(element('h1', '', '飞书待办'), layout, notice)
  const titles = new Map<string, HTMLButtonElement>()
  const viewFamilies = new Map<string, Family>()
  const ignoreErrors = new Map<string, string>()
  let navigation = readerGroups([])
  let scopeVersion = 0
  let visibility: string | undefined
  function familyOf(id: string) {
    if (mode !== 'open') return viewFamilies.get(id)
    const family = families.get(id)
    if (!family || familyBoards.get(id) !== boards.open?.familyRevision) return
    if (!details.size) return family
    const rows = family.rows.map(row => currentRow(row, details))
    return { ...family, rows, done: rows.filter(row => row.completedAt).length }
  }
  function storeFamily(id: string, family: Family, revision: number | undefined) {
    reconcileDetails(families.get(id)?.rows, family.rows)
    families.set(id, family)
    familyBoards.set(id, revision)
    familyStatus.delete(id)
  }
  function acceptDetail(base: Row, result: Row) {
    const latest = currentRow(base, details)
    if (!canOverlay(latest, result)) return false
    details.set(result.guid, result)
    detailMessages.delete(result.guid)
    return true
  }
  // A host-only snapshot may reuse an older remote observation. Apply just
  // changed conversation state, never an older task or a different owner.
  function reconcileDetails(previous: Row[] | undefined, rows: Row[]) {
    if (!details.size || !previous) return
    const prior = new Map(previous.map(row => [row.guid, row]))
    for (const row of rows) {
      const detail = details.get(row.guid)
      if (!detail || row.ignored) continue
      const before = prior.get(row.guid)
      if (currentRow(row, details) !== detail) {
        details.delete(row.guid)
        detailMessages.delete(row.guid)
      } else if (before && (row.observed ?? 0) >= (before.observed ?? 0) &&
          row.conversation && row.conversation.id === detail.conversation?.id &&
          row.conversation.id === before.conversation?.id &&
          (row.conversation.waiting !== before.conversation.waiting || row.conversation.gone !== before.conversation.gone)) {
        details.set(row.guid, { ...detail, conversation: row.conversation })
      }
    }
  }
  const focusRow = (id: string) => {
    const title = titles.get(id) ?? modes[modeKeys.indexOf(mode)]
    title?.focus({ preventScroll: true })
    title?.scrollIntoView({ block: 'nearest' })
  }
  const reader = createReader({ call: taskCall, open: url => host.open(url) }, layout, {
    notice, board: () => boards[mode], roots: () => navigation.roots,
    family: id => navigation.families.get(id) ?? familyOf(id), draw,
    focus: focusRow, render: controls, acceptDetail,
    current: row => currentRow(row, details),
    branchToken: id => familyRequests.inFlight(id, boards.open?.familyRevision) ?? families.get(id),
    received(id, family) {
      if (mode !== 'open') return
      familyRequests.cancel(id)
      storeFamily(id, family, boards.open?.familyRevision)
    },
    reset() { switchTo('', true); profile = undefined; void refresh() }
  })
  const say = (text: string, action?: HTMLButtonElement) => {
    notice.replaceChildren(element('span', '', text), ...(action ? [action] : []))
    if (text) notice.append(iconButton('关闭提示', 'close', () => say('')))
    notice.hidden = !text
  }
  const dialogs = new Set<HTMLDialogElement>()
  const present = (popup: ReturnType<typeof dialog>, taskDialog = true) => {
    root.append(popup.node)
    if (taskDialog) dialogs.add(popup.node)
    popup.node.addEventListener('close', () => { dialogs.delete(popup.node); popup.node.remove() }, { once: true })
    popup.node.showModal()
  }
  const switchTo = (next: string, force = false) => {
    if (!force && profile === next) return
    for (const popup of dialogs) popup.close()
    if (profile !== undefined) { feedback.clear(); saveState() }
    revision++
    loading = false
    failure = ''
    clearTimeout(cooldownTimer)
    scopeVersion++
    reader.close(false)
    ignoreErrors.clear()
    visibility = undefined
    profile = next
    for (const key of modeKeys) delete boards[key]
    families.clear()
    familyStatus.clear()
    familyRequests.clear()
    familyBoards.clear()
    cancelDetails()
    details.clear()
    expanded.clear()
    busy.clear()
    catalog = []
    writeAccess = undefined
    say('')
    draw()
  }

  let manual = false
  let statusSequence = 0
  let checking = false
  let monitoring = false
  let poll: ReturnType<typeof setTimeout> | undefined
  const sessionVersions = new Map<string, number>()

  function watch() {
    clearTimeout(poll)
    if (document.visibilityState === 'visible') poll = setTimeout(() => {
      if (document.visibilityState !== 'visible') return
      if (checking || manual) return watch()
      monitoring = true
      void refresh()
      monitoring = false
    }, 15_000)
  }

  async function sessions(only?: string | Set<string>) {
    const board = boards[mode]
    if (!board?.visibility || board.sync?.paused || document.visibilityState === 'hidden') return
    const rows = [...board.rows, ...details.values(), ...[...families.values()].flatMap(family => family.rows)]
    const ids = [...new Set(rows.flatMap(row => row.conversation && (!only || (typeof only === 'string' ? row.conversation.id === only : only.has(row.conversation.id)))
      ? [row.conversation.id] : []))]
    if (!ids.length) return
    const version = ++statusSequence
    const request = revision
    ids.forEach(id => sessionVersions.set(id, version))
    try {
      const states = await host.call<NonNullable<Row['conversation']>[]>('sessions',
        { profile, visibility: board.visibility, ids })
      if (revision !== request || boards[mode] !== board || document.hidden) return
      const updates = new Map(states.filter(chat => sessionVersions.get(chat.id) === version).map(chat => [chat.id, chat]))
      let changed = false
      for (const row of rows) {
        const old = row.conversation
        const next = old && updates.get(old.id)
        if (next && (old.waiting !== next.waiting || old.title !== next.title || old.gone !== next.gone)) {
          row.conversation = next
          changed = true
        }
      }
      if (changed) draw()
    } catch (error) {
      if (request === revision && /账号已切换|范围已变化|登录状态不可用|身份或目录已变化/.test(reason(error))) {
        switchTo('', true)
        profile = undefined
        void refresh()
      }
    }
  }

  async function refresh(retry = false, localChange = false): Promise<void> {
    const wanted = mode
    const ifVersion = monitoring ? boards[mode]?.dataVersion : undefined
    const previous = boards[wanted]
    const until = previous?.sync?.canRefresh ? 0 : previous?.sync?.retryAt ?? previous?.stale?.retryAt ?? previous?.warning?.retryAt ?? 0
    if (retry && (manual || until > Date.now())) return
    if (retry) manual = true
    checking = true
    let unchanged = false
    let mine = ++revision
    const current = () => mine === revision && mode === wanted
    const retainVisibility = localChange ? previous?.visibility : undefined
    loading = !previous
    if (retry || localChange || !previous) { failure = ''; draw() }
    try {
      let nextBatch: string | undefined
      const steps = new Set<string>()
      do {
        const next: BoardReply | null = await host.call('list', { mode: wanted, profile, client: true,
          ...(retry ? { refresh: true, nextBatch } : { snapshot: true, ifVersion }), ...(retainVisibility ? { retainVisibility } : {}) })
        if (!current()) return
        if (!next) {
          if (ifVersion) {
            unchanged = true
            if (!host.eventStatus?.granted.includes('turn.ended') || !host.eventStatus.granted.includes('request.waiting')) void sessions()
          } else delete boards[wanted]
          return
        }
        const visibility = Object.values(boards).find(board => board.visibility)?.visibility
        if (profile !== next.profile || 'visibility' in next && visibility && visibility !== next.visibility) {
          switchTo(next.profile, true)
          mine = revision
          sessionVersions.clear()
        }
        writeAccess = next.writeAccess
        if ('loadError' in next) { failure = next.loadError; return }
        catalog = next.lists
        const old = boards[wanted]
        // A failed host lookup must not erase a known conversation title or waiting state.
        const chats = new Map(old?.rows.flatMap(row => row.conversation ? [[row.conversation.id, row.conversation] as const] : []))
        for (const row of next.rows) {
          if (row.conversation) row.conversation = chats.get(row.conversation.id) ?? row.conversation
          const key = claimKey(row.guid, next.profile)
          const optimistic = feedback.get(key)
          if (optimistic && rowFeedback(row, optimistic) !== optimistic) feedback.delete(key)
          else if (row.claimFeedback && optimistic && row.claimFeedback.kind === optimistic.kind &&
            row.claimFeedback.message === optimistic.message && row.claimFeedback.version === optimistic.version &&
            row.claimFeedback.conversation === optimistic.conversation && row.claimFeedback.startRetry === optimistic.startRetry) feedback.delete(key)
        }
        loading = false
        failure = next.sync?.message ?? next.stale?.message ?? next.warning?.message ?? ''
        const board = duringRefresh(old, next)
        reconcileDetails(old?.rows, board.rows)
        boards[wanted] = board
        saveState()
        draw()
        const added = localChange ? new Set(next.rows.flatMap(row =>
          row.conversation && !chats.has(row.conversation.id) ? [row.conversation.id] : [])) : undefined
        void sessions(added)
        if (wanted === 'open') void resumeExpanded(board, current)
        nextBatch = retry ? next.nextBatch : undefined
        if (!nextBatch || steps.has(nextBatch) || next.stale || next.sync?.retryAt || document.visibilityState === 'hidden') break
        steps.add(nextBatch)
      } while (current())
    } catch (error) {
      if (!current()) return
      const message = reason(error)
      if (/账号已切换|待办范围已变化/.test(message)) {
        switchTo('', true)
        profile = undefined
        return refresh()
      }
      if (!previous || /档案|登录|授权|权限/.test(message)) {
        switchTo('', true)
        profile = undefined
        mine = revision
      }
      failure = message
    } finally {
      if (retry) manual = false
      if (current()) {
        checking = false
        loading = false
        if (!unchanged) draw()
        watch()
      } else if (retry) draw()
    }
  }

  async function taskCall<T>(method: string, args: Record<string, unknown>): Promise<T> {
    const visibility = boards[mode]?.visibility
    const named = profile
    try { return await host.call<T>(method, { ...args, visibility }) } catch (error) {
      if (named === profile && visibility === boards[mode]?.visibility &&
          (authFailure(error) || /档案授权已失效|待办范围已变化|账号已切换/.test(reason(error)))) {
        switchTo('', true)
        profile = undefined
        void refresh()
      }
      throw error
    }
  }

  // Returning to the same revision can also leave holes (e.g. a local write
  // cancelled a read). Only resume visible, explicitly expanded branches.
  async function resumeExpanded(board: Board, current: () => boolean) {
    if (board.stale || board.warning || board.partial) return
    for (const id of expanded) {
      if (!current() || boards.open !== board) return
      if (!titles.has(id) || familyOf(id)?.complete) continue
      const status = familyStatus.get(id)
      if (status?.error && status.revision === board.familyRevision) continue
      await loadFamily(id, profile, false, true)
    }
  }

  async function readDetail(row: Row) {
    if (reading.has(row.guid)) return
    reading.add(row.guid)
    detailMessages.delete(row.guid)
    draw()
    const named = profile
    const view = mode
    const current = rowRequests.begin('detail:' + row.guid)
    try {
      const result = await taskCall<Row>('detail', { profile: named, task: row.guid })
      if (!current() || profile !== named || mode !== view) return
      const base = boards[view]?.rows.find(item => item.guid === row.guid) ??
        (row.parent && familyOf(row.parent)?.rows.find(item => item.guid === row.guid))
      if (!base || !acceptDetail(base, result)) return
      const message = result.completedAt ? '已核实 · 已完成'
        : result.statusDelayed ? '本次未能更新，仍显示上次确认的状态。'
        : !result.groupKnown ? '任务归属不完整，请核对飞书分组后刷新清单。'
        : result.stage === '待核实' ? result.statusReason ?? '未能确认任务状态或会话关联。请在飞书检查任务和「Antumi 会话」字段的访问权限。'
        : '已核实 · ' + result.stage
      detailMessages.set(row.guid, message)
      if (view === 'open' && result.completedAt) say('此任务已完成，已从未完成列表移除。')
    } catch (error) {
      if (current() && profile === named && mode === view)
        detailMessages.set(row.guid, errorText('核实失败', error) + '。稍后可重试「查看状态」。')
    } finally {
      if (current() && profile === named && mode === view) { reading.delete(row.guid); draw() }
    }
  }

  function loadFamily(guid: string, named = profile, refresh = false, snapshot = false): Promise<void> {
    const view = mode
    const familyRevision = boards[view]?.familyRevision
    const inFlight = familyRequests.inFlight(guid, familyRevision)
    if (inFlight) return inFlight
    const scope = boards[view]?.scope
    const current = () => profile === named && boards[view]?.profile === named &&
      boards[view]?.scope === scope && boards[view]?.familyRevision === familyRevision
    familyStatus.set(guid, { revision: familyRevision, loading: true })
    draw()
    return familyRequests.load(guid, familyRevision, current, async () => {
      const family = await taskCall<Family>('family', { task: guid, profile: named, refresh, snapshot })
      if (!family.complete) throw new Error('飞书未返回完整的子任务')
      return family
    }, (family) => {
      storeFamily(guid, family, familyRevision)
      if (mode === view) draw()
      void sessions()
    }, (error) => {
      familyStatus.set(guid, { revision: familyRevision, error: reason(error) })
      if (mode === view) draw()
    })
  }

  async function expand(row: Row) {
    if (expanded.delete(row.guid)) { draw(); return }
    expanded.add(row.guid)
    if (mode !== 'open') { draw(); return }
    const familyRevision = boards[mode]?.familyRevision
    if (familyRequests.inFlight(row.guid, familyRevision) || families.has(row.guid) && !familyStatus.has(row.guid) &&
        familyBoards.get(row.guid) === familyRevision) { draw(); return }
    await loadFamily(row.guid)
  }

  function updateLocalRows(tasks: string[], ignored: boolean) {
    revision++
    loading = false
    cancelDetails()
    for (const key of modeKeys) {
      const board = boards[key]
      if (!board) continue
      if (key !== mode) delete boards[key]
      else if ((key === 'ignored') !== ignored) boards[key] = { ...board, rows: board.rows.filter(row => !tasks.includes(row.guid)) }
    }
    for (const task of tasks) details.delete(task)
    for (const [id, family] of families) {
      if (tasks.includes(id)) { families.delete(id); expanded.delete(id); familyBoards.delete(id); continue }
      const rows = family.rows.filter(row => !tasks.includes(row.guid))
      if (rows.length !== family.rows.length) families.set(id, { ...family, rows, total: rows.length })
    }
    familyRequests.clear()
    for (const [id, state] of familyStatus) if (state.loading || tasks.includes(id)) familyStatus.delete(id)
  }

  function nextFocus(id: string, removed: string[]) {
    const ids = [...titles.keys()]
    const index = ids.indexOf(id)
    return [...ids.slice(index + 1), ...ids.slice(0, index).reverse()].find(key => !removed.includes(key)) ?? ''
  }

  async function restore(tasks: string[], named: string | undefined, undo?: string, rootId = tasks[0]!) {
    if (busy.has(rootId)) return
    const scope = scopeVersion
    const view = mode
    busy.add(rootId)
    draw()
    try {
      const receipt = await taskCall<{ tasks: string[]; skipped?: number; affected?: string[] } | null>('restore', { tasks, profile: named, undo, visibility, receipt: true })
      if (named !== profile || scope !== scopeVersion) return
      const restored = receipt?.tasks ?? tasks
      const focus = nextFocus(tasks[0]!, restored)
      if (reader.current() === rootId) reader.close(false)
      updateLocalRows(restored, false)
      for (const parent of receipt?.affected ?? []) {
        families.delete(parent)
        familyBoards.delete(parent)
        familyStatus.delete(parent)
      }
      say(receipt?.skipped ? `有 ${receipt.skipped} 条范围或标记已变化，未恢复。` : restored.length ? '已恢复' : '本次操作的标记已变化')
      await refresh(false, true)
      if (scope === scopeVersion && mode === view) focusRow(focus)
    } catch (error) {
      if (scope === scopeVersion) {
        if (/账号已切换|待办范围已变化|档案身份|登录状态不可用|设置已在其他窗口更新/.test(reason(error))) {
          switchTo('', true); profile = undefined; void refresh()
        } else say(errorText('恢复失败', error))
      }
    }
    finally { if (scope === scopeVersion) { busy.delete(rootId); draw() } }
  }

  async function ignore(row: Row, rootId: string) {
    if (busy.has(rootId)) return
    const named = profile
    const scope = scopeVersion
    const view = mode
    busy.add(rootId)
    ignoreErrors.delete(row.guid)
    draw()
    try {
      let nextBatch: string | undefined
      const seen = new Set<string>()
      for (;;) {
        const result: IgnoreResult = await taskCall<IgnoreResult>('ignore', { profile: named, task: row.guid,
          version: row.version, parent: row.parent, visibility, nextBatch })
        if (scope !== scopeVersion || named !== profile) return
        if ('nextBatch' in result) {
          if (!result.nextBatch || seen.has(result.nextBatch)) throw new Error('子任务分页未完成，请重试')
          nextBatch = result.nextBatch
          seen.add(nextBatch)
          continue
        }
        const focus = nextFocus(row.guid, result.tasks)
        if (reader.current() === rootId) reader.close(false)
        updateLocalRows(result.tasks, true)
        const kept = Object.entries(result.kept ?? {}).map(([why, count]) => count + ' 条' + why + '的子任务仍保留在列表')
        say([result.tasks.length > 1 ? '已忽略 ' + result.tasks.length + ' 条待办' : '已忽略「' + row.title + '」',
          ...kept, '仅本机生效'].join('。'), button('撤销', () => void restore(result.tasks, named, result.undo)))
        await refresh(false, true)
        if (scope === scopeVersion && mode === view)
          focusRow(boards[mode]?.rows.find(item => item.parent === row.guid)?.guid ?? focus)
        break
      }
    } catch (error) {
      if (scope === scopeVersion) {
        if (/账号已切换|待办范围已变化|档案身份|登录状态不可用|设置已在其他窗口更新/.test(reason(error))) {
          switchTo('', true); profile = undefined; void refresh()
        } else ignoreErrors.set(row.guid, errorText('忽略失败', error))
      }
    } finally { if (scope === scopeVersion) { busy.delete(rootId); draw() } }
  }

  // The page bridge accepts web links only. Antumi's official landing page
  // uses the UUID fragment to open the app. The bridge has no success callback.
  type OpenRequest = { id: string; scope: number; until: number }
  let opening: OpenRequest | undefined
  const copyLink = async (url: string, request: OpenRequest) => {
    if (request !== opening || request.scope !== scopeVersion) return
    try {
      await navigator.clipboard.writeText(url)
      if (request === opening && request.scope === scopeVersion) say('会话链接已复制')
    } catch {
      // Clipboard access can be unavailable inside a sandboxed plugin frame.
      if (request !== opening || request.scope !== scopeVersion) return
      const popup = dialog('复制会话链接')
      const link = element('textarea', 'conversation-link')
      link.rows = 3
      link.setAttribute('aria-label', '会话链接')
      link.readOnly = true
      link.value = url
      popup.body.append(link)
      popup.status.textContent = '请按 ⌘C 或 Ctrl+C 复制，在系统浏览器中打开。'
      popup.close.textContent = '关闭'
      say('')
      present(popup)
      link.focus()
      link.select()
    }
  }
  const targets = new WeakMap<HTMLButtonElement, string>()
  const chatButton = (task: string, id: string) => {
    const control = button('打开会话', async () => {
      if (opening?.id === id && opening.scope === scopeVersion && opening.until > Date.now()) return
      const request = { id, scope: scopeVersion, until: Infinity }
      opening = request
      control.setAttribute('aria-busy', 'true')
      say('正在打开会话…')
      try {
        const target = await taskCall<{ id: string } | { unavailable: true }>('open', { profile, conversation: id })
        if (request !== opening || request.scope !== scopeVersion) return
        // A background repaint can replace the button while conversations.get is in flight.
        if (!control.isConnected && !Array.from(root.querySelectorAll('button')).some(b => targets.get(b) === id)) {
          say('任务列表已更新，请重新选择会话。')
          return
        }
        if ('unavailable' in target) {
          say('当前主机找不到此会话，或插件无权查看。', button('如何处理', () => {
            if (request.scope !== scopeVersion) return
            const popup = dialog('找不到关联会话')
            popup.body.append(
              element('p', '', '请先核对当前主机和会话访问权限。若原会话仍在，请保留任务关联。'),
              element('p', '', '只有确认原会话已删除，且希望解除关联时，才在飞书中清空这条任务的「Antumi 会话」字段，再刷新待办。若出现「核实关联」，按提示确认。')
            )
            popup.close.textContent = '知道了'
            say('')
            present(popup)
          }, 'chat-link-action'))
          return
        }
        if (target.id !== id) throw new Error('会话关联已变化')
        const url = 'https://antumi.top/open/?lk_jump_to_browser=true#' + target.id
        const copy = button('复制链接', () => void copyLink(url, request), 'chat-link-action')
        try {
          host.open(url)
          say('若浏览器询问，请允许打开 Antumi。', copy)
        } catch {
          say('无法打开浏览器，请复制会话链接。', copy)
        }
        request.until = Date.now() + 3000
      } catch {
        if (request === opening && request.scope === scopeVersion)
          say('无法访问关联会话，请刷新任务并检查会话是否仍可用。')
      } finally {
        if (opening === request && request.until === Infinity) opening = undefined
        control.setAttribute('aria-busy', 'false')
      }
    })
    // Parent and child actions can have the same label and even the same chat.
    control.dataset.reader = 'open:' + task + ':' + id
    targets.set(control, id)
    control.title = '通过浏览器打开关联的 Antumi 会话'
    control.append(icon('external'))
    return control
  }

  const names = (at: Membership) => {
    const list = catalog.find((item) => item.id === at.list)
    const group = list?.groups.find((item) => item.id === at.group)
    return `${list?.name ?? at.list}${at.group ? ` / ${group?.name ?? at.group}` : ''}`
  }

  async function inspectClaim(row: Row, retryStart = false) {
    const named = profile
    const key = claimKey(row.guid, named)
    if (claimBusy.has(key)) return
    claimBusy.add(key)
    draw()
    try {
      if (retryStart) {
        const reply = await host.call<{ feedback: ClaimFeedback }>('retry_start', { profile: named, task: row.guid, confirm: true })
        setFeedback(key, reply.feedback)
      } else {
        const previous = rowFeedback(row, feedback.get(key))
        const reply = await host.call<ClaimFeedback | null>('claim_status', { profile: named, task: row.guid, verify: true,
          version: previous?.version ?? row.claimVersion, attempt: previous?.attempt })
        if (reply) setFeedback(key, reply)
      }
    } catch (error) {
      const prior = feedback.get(key) ?? row.claimFeedback
      const stored = retryStart ? null : await host.call<ClaimFeedback | null>('claim_status', { profile: named, task: row.guid }).catch(() => null)
      if (stored) setFeedback(key, stored)
      else setFeedback(key, { version: row.claimVersion, ...prior, kind: prior?.kind ?? 'unknown', stage: retryStart ? '开工消息' : '核实领取', message: reason(error) })
    } finally { claimBusy.delete(key); if (named === profile) draw() }
  }

  function clearClaim(row: Row, outcome: ClaimFeedback, after?: () => void) {
    const named = profile
    const key = claimKey(row.guid, named)
    if (!outcome.attempt || !outcome.conversation) return
    const popup = dialog('清理本次领取记录')
    popup.body.append(element('p', '', '清除本次本机记录，保留飞书当前归属及所有会话。'))
    const confirm = button('确认清理', () => {
      if (claimBusy.has(key) || profile !== named) return
      claimBusy.add(key)
      popup.busy(true)
      confirm.disabled = true
      void host.call('clear_claim_conflict', { profile: named, task: row.guid, attempt: outcome.attempt,
        holder: outcome.conversation, confirm: true }).then(() => {
        feedback.delete(key); saveState(); popup.node.close(); after?.()
        if (profile === named) void refresh(false, true)
      }, (error: unknown) => { popup.status.textContent = reason(error) }).finally(() => {
        claimBusy.delete(key); popup.busy(false); confirm.disabled = false
      })
    }, 'primary')
    popup.actions(confirm)
    present(popup)
  }

  async function claim(row: Row) {
    if (row.prepareField && !row.pending) return settings('连接', profile, false, row.location?.list)
    const named = profile
    const key = claimKey(row.guid, named)
    if (claimBusy.has(key)) return
    claimBusy.add(key)
    const popup = dialog('确认领取')
    popup.node.addEventListener('close', () => { if (!submitting) { claimBusy.delete(key); if (named === profile) draw() } })
    const details = element('div', 'form')
    popup.body.append(element('p', 'task-title', row.title), details)
    let request = 0
    let source: Membership | null = null
    let target: Membership | null = null
    let initial: ClaimPreview | undefined
    let plan: ClaimPreview | undefined
    let submitting = false
    let agreed = false
    let existing = ''
    let skipComment = false
    let retryBinding = false
    const confirm = button('确认领取', () => void submit(), 'primary')
    const retryPreview = button('重试预览', () => void preview(!initial))
    retryPreview.hidden = true
    popup.actions(retryPreview, confirm)
    confirm.disabled = true
    present(popup)

    const render = () => {
      if (!initial) return
      const options = catalog.filter((list) => !list.hidden && !list.missing)
      const parts: HTMLElement[] = []
      if (initial.original.length > 1 && !initial.pending) {
        parts.push(label('原清单', select([['', '请选择归属'], ...initial.original.map((at): [string, string] => [at.list, names(at)])], source?.list ?? '', (value) => {
          source = initial?.original.find((at) => at.list === value) ?? null
          target = source
          void preview()
        })))
      }
      if (initial.needsList) parts.push(element('p', 'sub', '子任务尚未加入清单。确认领取后会将此子任务加入所选清单，父任务保持不变。'))
      if (initial.pending) {
        if (plan?.target) parts.push(element('p', '', `目标归属 ${names(plan.target)}`))
      } else {
        const labelText = initial.original.length ? '请选择清单' : row.parent && !initial.needsList ? '沿用上级目录' : '请选择目标清单'
        const candidateIds = new Set(options.map((list) => list.id))
        const unavailable: [string, string][] = target && !candidateIds.has(target.list) ? [[target.list, names(target)]] : []
        parts.push(label('清单', select([['', labelText], ...unavailable, ...options.map((list): [string, string] => [list.id, list.name])], target?.list ?? '', (value) => {
          target = value ? source?.list === value ? source : { list: value, group: null } : null
          void preview()
        })))
        const destination = catalog.find((list) => list.id === target?.list)
        if (destination) parts.push(label('分组', select([['', '不分组'], ...destination.groups.filter((item) => !item.missing && !item.default)
          .map((group): [string, string] => [group.id, group.name])], target?.group ?? '', (value) => {
          target = { list: destination.id, group: value || null }
          void preview()
        })))
      }
      if (plan?.conflict) {
        const { conflict, attempt, holder } = plan
        parts.push(element('p', 'late', conflict))
        if (attempt && holder) parts.push(button('清理本次领取记录', () => {
          popup.node.close()
          clearClaim(row, { kind: 'conflict', stage: '归属冲突', message: conflict, attempt, conversation: holder })
        }))
      } else if (plan?.recovery) {
        if (plan.recoveryBlocked) parts.push(element('p', 'sub', '有匹配条件的会话，但无法从 Antumi 区分原智能体配置。请在 Antumi 核实配置及已有会话，再重查。'), button('重新核对会话', () => void preview(true)))
        parts.push(element('p', 'sub', '可选时间晚于本次尝试、标题、智能体和工作目录均匹配的会话。请核对后再关联。'))
        if (plan.recovery.length) parts.push(label('已有会话', select([['', '请选择会话'], ...plan.recovery.map((chat): [string, string] => [chat.id, `${chat.title} · ${new Date(chat.createdAt).toLocaleString()}`])], existing, (value) => { existing = value; updateButton() })))
        else if (plan.attempt && !plan.recoveryBlocked) {
          const attempt = plan.attempt
          parts.push(element('p', 'sub', '暂未找到匹配会话。可再次核实，或放弃本次未确认创建记录。'),
            button('重新核对会话', () => void preview(true)),
            button('放弃本次创建记录', () => {
              const discard = dialog('放弃本次创建记录')
              discard.body.append(element('p', '', '将重新核对飞书和匹配的会话。放弃记录会保留已完成的移动、编号、评论和任何已有会话。如果迟到的会话随后出现，再次创建可能产生重复。'))
              const confirmDiscard = button('确认放弃记录', () => {
                if (named !== profile || confirmDiscard.disabled) return
                confirmDiscard.disabled = true
                discard.busy(true)
                void host.call<ClaimFeedback>('abandon_claim_creation', { profile: named, task: row.guid, attempt, confirm: true }).then((note) => {
                  setFeedback(key, note); discard.node.close(); popup.node.close(); void refresh(false, true)
                }, (error: unknown) => { discard.status.textContent = reason(error) }).finally(() => {
                  discard.busy(false); confirmDiscard.disabled = false
                })
              }, 'primary')
              discard.actions(confirmDiscard); present(discard)
            }))
        }
      }
      if (plan?.path && !plan.conflict) {
        parts.push(element('p', '', `工作目录 ${plan.path}`), element('p', 'sub', `${plan.agentLabel || '尚未选择智能体'} · ${plan.start ? '自动开工' : '等你发起'}`))
        if (plan.agentError) parts.push(element('p', 'sub late', plan.agentError), button('去选择新会话智能体', () => { popup.node.close(); void settings('连接') }))
        if (!initial.pending && target && JSON.stringify(source) !== JSON.stringify(target)) {
          parts.push(element('p', '', `飞书归属将${source ? '改为' : '加入'}「${names(target)}」。`))
        }
        if (plan.numberWrite) parts.push(element('p', 'sub', '跨清单时将按目标清单重新编号。'))
        if (plan.oldNumberComment) {
          parts.push(element('p', 'sub', `飞书评论 · ${plan.oldNumberComment}`))
          if (plan.pending) parts.push(label('跳过旧号评论，继续领取', check(skipComment, (value) => { skipComment = value })))
        }
        if (!plan.sessionReady) parts.push(button('去准备会话字段', () => { popup.node.close(); void settings() }))
        if (plan.retryBinding) parts.push(label('已多次核实飞书尚未关联，确认复用原会话写入关联', check(retryBinding, (value) => {
          retryBinding = value
          updateButton()
        })))
        if (plan.firstWrite) parts.push(label('确认把会话关联写入飞书。有权查看该字段的人可见会话标题和 ID。', check(agreed, (value) => { agreed = value; updateButton() })))
      } else if (plan) {
        parts.push(element('p', 'sub', '请选择有工作目录的清单和分组。'), button('去设置目录', () => { popup.node.close(); void settings('清单与目录') }))
      }
      details.replaceChildren(...parts)
      updateButton()
    }
    const updateButton = () => { confirm.disabled = submitting || !plan?.path || !plan.sessionReady || Boolean(plan.agentError || plan.conflict) || (plan.firstWrite && !agreed) || (plan.retryBinding === true && !retryBinding) || (plan.recovery !== null && !existing); confirm.textContent = submitting ? '领取中…' : initial?.pending ? '重试领取' : '确认领取' }
    async function preview(first = false) {
      const mine = ++request
      plan = undefined
      agreed = false
      retryBinding = false
      retryPreview.hidden = true
      popup.status.textContent = '正在核对飞书归属…'
      updateButton()
      try {
        const result = await taskCall<ClaimPreview>('preview', { profile: named, task: row.guid, ...(first ? {} : { source, target }) })
        if (mine !== request || named !== profile || !popup.node.open) return
        plan = result
        if (first) { initial = result; source = result.source; target = result.target }
        popup.status.textContent = ''
      } catch (error) {
        if (mine !== request || named !== profile) return
        const text = reason(error)
        popup.status.textContent = errorText('预览失败', error)
        retryPreview.hidden = false
        if (!rowFeedback(row, feedback.get(key)) || text.includes('已被别的会话领取')) setFeedback(key, {
          kind: text.includes('已被别的会话领取') ? 'conflict' : 'failed', stage: '预览领取', message: text, version: row.claimVersion
        })
      }
      render()
    }
    async function submit() {
      if (!plan?.path || submitting || named !== profile) return
      const { source, target } = plan
      submitting = true
      popup.busy(true)
      updateButton()
      try {
        const made = await host.call<Claimed>('claim', { profile: named, task: row.guid, source: plan.source, target: plan.target, token: plan.token, confirm: agreed, skipComment, retryBinding, ...(existing ? { existing } : {}) })
        setFeedback(key, made.feedback ?? { kind: 'linked', stage: '已关联', conversation: made.conversation,
          title: made.title, message: made.problem ?? '已关联原会话', version: row.claimVersion })
      } catch (error) {
        const text = reason(error)
        const uncertain = /abort|timeout|超时|丢失|待核实|断开/i.test(text)
        const fallback: ClaimFeedback = { kind: uncertain ? 'unknown' : text.includes('已被别的会话') ? 'conflict' : 'failed',
          stage: '领取', message: text, version: row.claimVersion }
        setFeedback(key, fallback)
        void host.call<ClaimFeedback | null>('claim_status', { profile: named, task: row.guid }).then((status) => {
          if (status && feedback.get(key)?.message === fallback.message) {
            setFeedback(key, status)
            if (named === profile) draw()
          }
        }).catch(() => undefined)
      } finally {
        submitting = false
        claimBusy.delete(key)
        if (popup.node.open) popup.node.close()
        if (named === profile) { draw(); void refresh(false, true) }
      }
    }
    void preview(true)
  }

  function controls(row: Row, rootRow: Row) {
    const main = element('div', 'notes')
    const meta = element('div', 'meta')
    const key = claimKey(row.guid)
    const outcome = rowFeedback(row, feedback.get(key))
    const stale = Boolean(boards[mode]?.stale) && !details.has(row.guid)
    const waiting = row.conversation?.waiting === true && row.stage !== '已完成'
    const actions = element('div', 'action')
    const tree = rootRow.parentContext?.guid ?? rootRow.guid
    const locked = busy.has(tree)
    const checking = reading.has(row.guid)
    const resolving = loading || !!boards[mode]?.partial && (manual || !!boards[mode]?.sync?.pending && !boards[mode]?.sync?.message)
    const message = detailMessages.get(row.guid) ?? (!resolving ? row.statusReason : undefined) ??
      (!resolving && !outcome && !row.ignored && row.stage === '待核实' ? '无法确认任务状态或会话关联。' : undefined)
    if (message && (!details.has(row.guid) || details.get(row.guid) === row)) {
      const status = element('div', 'sub', message)
      status.setAttribute('role', 'status')
      main.append(status)
    }
    const syncing = resolving && row.stage === '待核实' && !row.pending && !outcome && !message
    if (!row.ignored && !row.completedAt && !row.pending && !outcome && !row.release && (checking || stale || !syncing && (row.stage === '待核实' || !row.groupKnown))) {
      const detail = button(checking ? '核实中…' : '查看状态', () => void readDetail(row))
      detail.disabled = checking
      actions.append(detail)
    }
    if (writeAccess) {
      if (row.conversation) actions.append(chatButton(row.guid, row.conversation.id))
    } else if (row.ignored) {
      if (mode === 'ignored') {
        const group = row.ignoreRoot === row.guid ? boards.ignored?.rows.filter(item =>
          item.ignoreRoot === row.guid && row.ignoreUndo === item.ignoreUndo).map(item => item.guid) ?? [] : []
        const batch = group.length > 1
        actions.append(button(batch ? '恢复整组' : row.ignoreRoot && row.ignoreRoot !== row.guid ? '恢复此项' : '恢复',
          () => void restore(batch ? group : [row.guid], profile, row.ignoreUndo, rootRow.guid)))
      }
    } else if (row.completedAt) {
      if (row.conversation) actions.append(chatButton(row.guid, row.conversation.id))
    } else if (outcome) {
      const pending = claimBusy.has(key)
      const wait = outcome.retryAt && !outcome.message.includes('可重试')
        ? new Date(outcome.retryAt).toLocaleTimeString() + ' 后可重试' : ''
      const summary = element('div', 'sub', [outcome.stage, outcome.message, wait].filter(Boolean).join(' · '))
      summary.setAttribute('role', 'status')
      main.append(summary)
      if (outcome.conversation) {
        actions.append(chatButton(row.guid, outcome.conversation))
      } else if (row.conversation) actions.append(chatButton(row.guid, row.conversation.id))
      const add = (text: string, act: () => void) => {
        const control = button(pending ? '处理中…' : text, act)
        control.disabled = pending
        actions.prepend(control)
      }
      if (outcome.cleanup) add('核实领取', () => clearClaim(row, outcome))
      else if (outcome.chooseAgent) add('更换智能体', () => void settings('连接'))
      else if (outcome.startRetry) add('补发开工消息', () => void inspectClaim(row, true))
      else if (outcome.resume) add('继续原领取', () => void claim(row))
      else if (outcome.kind === 'linked' && row.claimOwner === null) add('核实领取', () => void inspectClaim(row))
      else if (!outcome.terminal && (outcome.kind === 'unknown' || outcome.kind === 'conflict' && !outcome.conversation))
        add('核实领取', () => void inspectClaim(row))
      else if (outcome.kind === 'failed') add(row.pending ? '继续原领取' : '重试领取', () => void claim(row))
    } else if (row.pending || !stale && (row.ignoreOnly || row.stage === '待领取' && row.groupKnown)) {
      if (row.pending || !row.ignoreOnly && !row.conversation) actions.append(button(row.pending ? '重试领取' : '领取', () => void claim(row)))
      if (row.pending && row.conversation) actions.append(chatButton(row.guid, row.conversation.id))
      if (!row.pending && !row.conversation && !row.release) {
        const skip = button(ignoreErrors.has(row.guid) ? '重试忽略' : '忽略', () => void ignore(row, tree), 'ignore')
        skip.title = row.parent ? '仅忽略此项' : '忽略此项及当前可忽略的子任务'
        actions.append(skip)
      }
    } else if (row.conversation) actions.append(chatButton(row.guid, row.conversation.id))
    if (!writeAccess && row.release && !stale && !row.pending && !outcome && !row.completedAt) {
      const release = row.release
      actions.append(button('核实关联', () => {
        const named = profile
        const popup = dialog('确认已解除关联')
        popup.body.append(element('p', '', '请先确认飞书中此任务的「Antumi 会话」已清空。确认后仅更新本机记录，保留原会话和飞书任务。'))
        const confirm = button('已在飞书确认', () => {
          if (profile !== named || confirm.disabled) return
          confirm.disabled = true
          void host.call('confirm_released', { profile: named, task: row.guid, ...release, confirm: true }).then(() => {
            popup.node.close()
            if (profile === named) {
              feedback.delete(claimKey(row.guid, named))
              saveState()
              void refresh(false, true)
            }
          }, (error: unknown) => { popup.status.textContent = reason(error); confirm.disabled = false })
        }, 'primary')
        popup.actions(confirm)
        present(popup)
      }))
    }
    if (!writeAccess && !row.ignored && row.titleNotice && (row.claimOwner ?? row.conversation?.id))
      main.append(element('div', 'sub', row.titleNotice))
    const failure = ignoreErrors.get(row.guid)
    if (failure) main.append(element('div', 'sub', failure))
    if (locked && !row.ignored && (rootRow.guid === row.guid || row.parentIgnored)) main.append(element('div', 'sub', '正在核对子任务…'))
    if (locked) for (const node of Array.from(actions.querySelectorAll('button'))) node.disabled = true
    const stage = row.ignored ? '已忽略' : row.completedAt ? '已完成' : outcome?.kind === 'failed' ? '领取失败' :
      outcome && ['unknown', 'conflict'].includes(outcome.kind) ? '领取待核实' :
      waiting ? '等你回复' : outcome?.kind === 'linked' && row.stage === '待领取' ? '进行中' : row.stage
    const status = element('span', 'stage', stage === '待核实' ? '待同步' : stage)
    status.dataset.stage = status.textContent
    status.prepend(icon(stage))
    if (row.statusDelayed && (!outcome || outcome.kind === 'linked') && !row.pending && !row.ignored) {
      const hint = element('span', 'status-delayed')
      hint.title = '本次未能更新，显示上次确认的状态。打开任务预览可重试。'
      hint.setAttribute('role', 'img')
      hint.setAttribute('aria-label', hint.title)
      hint.append(icon('warning'))
      status.append(hint)
    }
    meta.append(status)
    if (row.number) meta.append(element('span', 'number', '#' + row.number))
    if (row.parentIgnored) meta.append(element('span', '', row.parentContext ? '主任务已忽略 · ' + row.parentContext.title : '主任务已忽略'))
    else if (row.parent && row.guid === rootRow.guid && !row.ignored) meta.append(element('span', '', '所属任务不可见'))
    else if (row.location) {
      const list = catalog.find(item => item.id === row.location?.list && !item.hidden && !item.missing)
      const group = list?.groups.find(item => item.id === row.location?.group && !item.missing)
      if (!row.groupKnown) meta.append(element('span', '', '分组待同步'))
      else if (group && !group.default && (row.guid === rootRow.guid || row.location.group !== rootRow.location?.group))
        meta.append(element('span', '', group.name))
    }
    const due = inboxDate(row, Date.now(), boards[mode]?.zone)
    if (row.due || row.completedAt) {
      const date = element('span', due.late ? 'late' : '', due.text)
      date.title = row.completedAt ? new Date(row.completedAt).toLocaleString() : row.due ?? ''
      date.prepend(icon('date'))
      meta.append(date)
    }
    return { meta, notes: main, actions }
  }

  function drawRow(row: Row, rootRow: Row, ancestors: string[] = []): HTMLElement {
    const wrapper = element('li', 'item')
    const item = element('div', reader.selected() === row.guid ? 'row selected' : 'row')
    item.setAttribute('aria-busy', String(busy.has(rootRow.parentContext?.guid ?? rootRow.guid)))
    const main = element('div', 'main')
    const { meta, notes, actions } = controls(row, rootRow)
    const heading = element('div', 'heading')
    const title = button(row.title, () => {
      const parent = rootRow.parentContext
      reader.open(parent ? navigation.roots.find(item => item.guid === parent.guid) ?? rootRow : rootRow, row.guid)
    }, 'name')
    title.setAttribute('aria-expanded', String(reader.selected() === row.guid))
    title.dataset.focus = row.guid
    titles.set(row.guid, title)
    heading.append(title)
    const url = openableTaskUrl(row.url)
    if (url) heading.append(iconButton('在飞书打开 · ' + row.title, 'external', () => host.open(url)))
    const child = familyOf(row.guid)
    const status = mode === 'open' ? familyStatus.get(row.guid) : undefined
    const branch = status?.revision === boards[mode]?.familyRevision ? status : undefined
    const canExpand = child?.complete ? child.total > 0 || expanded.has(row.guid) :
      mode === 'open' && (row.children !== 0 || expanded.has(row.guid))
    if (canExpand) {
      const isOpen = expanded.has(row.guid)
      const label = row.ignored && child ? '本次一同忽略 ' + child.total + ' 项' :
        '子任务' + (child?.complete ? ' ' + child.done + ' / ' + child.total : row.children ? ' ' + row.children : '')
      const expander = button(label, () => void expand(row), 'tree')
      expander.prepend(icon(isOpen ? 'down' : 'next'))
      expander.dataset.focus = 'expand:' + row.guid
      expander.setAttribute('aria-expanded', String(isOpen))
      meta.append(expander)
    }
    main.append(heading, meta, notes)
    item.append(main, actions)
    for (const node of Array.from(item.querySelectorAll('button'))) node.dataset.focus ??= row.guid + ':' + node.textContent
    wrapper.append(item)
    if (canExpand && expanded.has(row.guid)) {
      const nested = element('ul', 'children')
      const lineage = ancestors.concat(row.guid)
      for (const childRow of child?.rows ?? []) {
        const visible = !childRow.where.length || childRow.where.some(({ list }) => catalog.some((entry) =>
          entry.id === list && !entry.hidden && !entry.missing))
        if (visible && (mode === 'ignored' || childRow.parent === row.guid) && !lineage.includes(childRow.guid))
          nested.append(drawRow(childRow, rootRow, lineage))
      }
      if (branch?.error) {
        const hint = element('li', 'sub late', (child ? '显示上次读取的数据。' : '') + errorText('读取子任务失败', branch.error))
        hint.append(button('重试子任务', () => void loadFamily(row.guid, profile, true)))
        nested.prepend(hint)
      } else if (branch?.loading) nested.prepend(element('li', 'sub', '正在读取子任务…'))
      else if (!nested.childElementCount) {
        const empty = element('li', 'sub', child ? '没有可显示的子任务' : '尚未读取子任务')
        if (!child && mode === 'open' && !loading) empty.append(button('重试子任务', () => void loadFamily(row.guid)))
        nested.append(empty)
      }
      wrapper.append(nested)
    }
    return wrapper
  }

  function draw() {
    const board = boards[mode]
    if (board && visibility !== undefined && visibility !== board.visibility) {
      scopeVersion++
      expanded.clear()
      for (const key of modeKeys) if (key !== mode) delete boards[key]
      details.clear()
      families.clear()
      familyRequests.clear()
      familyBoards.clear()
      familyStatus.clear()
      cancelDetails()
      ignoreErrors.clear()
      busy.clear()
      say('')
      reader.close(false)
    }
    if (board) visibility = board.visibility
    const visibleRoots: Row[] = []
    titles.clear()
    const visible = groupedRows(board ? visibleRows(board, mode, details) : [], mode, viewFamilies)
    modes.forEach((control, index) => {
      const value = modeKeys[index]!
      control.setAttribute('aria-pressed', String(value === mode))
      control.textContent = keys[value]
      if (value === mode) control.append(element('span', 'count', !board || board.partial ? '—' : String(visible.length)))
    })
    const retryAt = board?.sync?.canRefresh ? 0 : board?.sync?.retryAt ?? board?.stale?.retryAt ?? board?.warning?.retryAt ?? 0
    const seconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000))
    const syncing = manual
    const time = board?.syncedAt && new Date(board.syncedAt)
    const title = '刷新全部清单' + (time ? ' · 上次清单同步 ' + time.toLocaleString() : '')
    stamp.textContent = seconds ? seconds + ' 秒后可刷新' : syncing ? '正在同步…' :
      time ? '上次同步 ' + time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : ''
    stamp.title = title
    again.title = title
    again.setAttribute('aria-label', title)
    again.setAttribute('aria-busy', String(loading || syncing))
    again.setAttribute('aria-disabled', String(!!seconds))
    clearTimeout(cooldownTimer)
    if (seconds && document.visibilityState !== 'hidden') cooldownTimer = setTimeout(draw, 1000)
    const active = document.activeElement
    const focusedList = active instanceof HTMLButtonElement && content.contains(active) ? active.dataset.listFold : undefined
    const focusedRow = active instanceof HTMLButtonElement && content.contains(active) ? active.dataset.focus : undefined
    let restoreFocus: HTMLButtonElement | undefined
    const parts: HTMLElement[] = []
    if (writeAccess) {
      const access = writeAccess
      const banner = element('div', 'notice')
      banner.append(element('div', '', accessMessage(access)), access.reason === 'settings_changed'
        ? button('重新载入', () => void refresh(false, true))
        : access.reason === 'legacy_import_required'
          ? button('核对旧版设置', () => void settings('连接', profile, true))
          : button('打开账号设置', () => void settings('连接')))
      parts.push(banner)
    }
    if ((loading || board?.partial) && !board?.sync?.paused) {
      const first = element('p', 'sub', loading ? '正在读取本机待办…' : board?.sync?.pending ? '正在首次同步，任务总数待同步' : '还没有完整的同步记录，任务总数待同步。')
      if (!loading && !manual && !seconds) first.append(button('立即刷新', () => void refresh(true), 'bare'))
      first.setAttribute('role', 'status')
      parts.push(first)
    }
    if (failure) {
      const message = element('p', 'late', failure)
      message.setAttribute('role', 'alert')
      parts.push(message)
    }
    if (board && mode === 'done') parts.push(element('p', 'sub', `最近 ${board.recent} 天完成的待办`))
    if (board) {
      for (const [index, section] of listSections({ ...board, rows: visible }, mode).entries()) {
        const heading = element('h2')
        const groups = element('div')
        groups.id = `todo-list-${index}`
        const control = button('', () => {
          folds.toggle(section.key)
          saveState()
          draw()
        }, 'list-fold')
        const updateFold = () => {
          const collapsed = folds.has(section.key)
          if (collapsed && groups.contains(document.activeElement)) control.focus({ preventScroll: true })
          groups.hidden = collapsed
          control.setAttribute('aria-expanded', String(!collapsed))
        }
        control.dataset.listFold = section.key
        control.setAttribute('aria-controls', groups.id)
        control.setAttribute('aria-label', `${section.name}，${section.count === null ? '任务数待确认' : `${section.count} 项任务`}`)
        control.append(element('span', 'list-fold-name', section.name), element('span', 'muted', String(section.count ?? '—')))
        updateFold()
        if (focusedList === section.key) restoreFocus = control
        heading.append(control)
        if (section.groups.some(group => group.rows.some(row => row.prepareField && !row.ignored))) {
          groups.append(element('p', 'sub', '首次领取前，请在「连接」中准备会话字段。'),
            button('去准备会话字段', () => void settings('连接', profile, false, section.id), 'bare'))
        }
        for (const group of section.groups) {
          if (groups.hidden) continue
          visibleRoots.push(...group.rows)
          const ul = element('ul')
          ul.append(...group.rows.map((row) => drawRow(row, row)))
          groups.append(ul)
        }
        parts.push(heading, groups)
      }
    }
    if (board && !board.stale && !board.partial && visible.length === 0) parts.push(element('p', 'muted', mode === 'ignored' ? '没有已忽略的待办' : mode === 'done' ? '最近没有完成的待办' : '没有未完成的待办'))
    const position = content.scrollTop
    content.replaceChildren(...parts)
    if (focusedRow) restoreFocus = Array.from(content.querySelectorAll('button')).find(node => node.dataset.focus === focusedRow)
    restoreFocus?.focus({ preventScroll: true })
    content.scrollTop = position
    navigation = readerGroups(visibleRoots)
    reader.draw()
  }

  async function settings(initial?: '连接' | '清单与目录' | '工作方式', selectedProfile?: string, expectImport = false, prepareList?: string) {
    const popup = dialog('设置')
    popup.node.classList.add('settings-dialog')
    const tabs = ['连接', '清单与目录', '工作方式'] as const
    let tab: typeof tabs[number] = initial ?? '连接'
    let data: Settings | undefined
    let draft: Account | undefined
    let generation = 0
    let saving = false
    let reloadRequired = false
    let agents: AgentCatalog | undefined
    let loadingOptions = false
    let selecting = false
    let directories: ProfileCatalog | undefined
    const identities = new Map<string, string>()
    const expandedLists = new Set<string>()
    const numberCatalogs = new Map<string, NumberFieldChoice[]>()
    let dateOpen = false
    let numberOpen = false
    const refreshing = new Set<string>()
    const watches = new Map<string, string>()
    const fieldActions = new Set<string>()
    let manualOpen = false
    let manualName = ''
    const drafts = new Map<string, Account>()
    const agentSeen = new Set<string>()
    const baseline = new Map<string, string>()
    const projectList = element('div', 'form')
    const nav = element('nav', 'filters')
    const links = tabs.map((key) => button(key, () => { tab = key; render() }))
    nav.append(...links)
    popup.body.append(nav, projectList)
    const save = button('保存并使用此账号', () => void saveDraft(), 'primary')
    const reloadSettings = button('重新载入设置', () => {
      popup.node.close()
      void settings('连接', draft?.legacySource || expectImport ? undefined : draft?.profile)
    })
    popup.close.onclick = () => closeSettings()
    popup.node.addEventListener('cancel', (event) => { event.preventDefault(); closeSettings() })
    popup.actions(save)
    popup.status.textContent = '正在读取设置…'
    present(popup, false)
    save.disabled = true
    try {
      data = await host.call<Settings>('settings', selectedProfile ? { profile: selectedProfile } : {})
      if (!popup.node.open) return
      selectDraft(data.account)
      popup.status.textContent = data.legacyProblem
      if (expectImport && !data.account.legacySource) {
        reloadRequired = !data.account.revision
        popup.status.textContent = reloadRequired ? LEGACY_SOURCE_CHANGED : '已载入其他窗口保存的设置，请核对。'
      }
      render()
      void refreshOptions()
    } catch (error) { popup.status.textContent = errorText('读取设置失败', error) }

    function discard(title: string, message: string, yes: string, action: () => void) {
      const prompt = dialog(title)
      prompt.body.append(element('p', '', message))
      prompt.close.textContent = '继续编辑'
      prompt.actions(button(yes, () => { prompt.node.close(); action() }, 'primary'))
      present(prompt, false)
    }
    function closeSettings() {
      if (saving) return
      if ([...drafts.values()].some((item) => isDirty(item))) {
        discard('放弃未保存的修改？', '已保存的档案设置会保留。', '放弃修改', () => popup.node.close())
      } else popup.node.close()
    }

    function metadata(profile: string) { return directories?.entries.find((entry) => entry.profile === profile) }
    function selectionProblem(account: Account) {
      return profileSelectionProblem(account, directories, identities.get(account.profile))
    }
    function selectedIdentity(account: Account) {
      return directories?.available ? metadata(account.profile)?.identity : undefined
    }
    async function refreshOptions() {
      if (loadingOptions) return
      loadingOptions = true
      render()
      const [nextProfiles, nextAgents] = await Promise.all([
        host.call<ProfileCatalog>('list_profiles').catch(() => ({available: false as const, reason: 'failed' as const, entries: [], problem: '飞书档案未能刷新，请重试。'})),
        host.call<AgentCatalog>('list_agents').catch((error) => ({ choices: [], error: errorText('读取 Antumi 智能体失败', error) }))
      ])
      if (!popup.node.open) return
      directories = !nextProfiles.available && nextProfiles.reason === 'failed'
        ? { ...nextProfiles, entries: directories?.entries ?? [] } : nextProfiles
      agents = nextAgents
      loadingOptions = false
      const profile = draft?.profile
      const entry = profile ? metadata(profile) : undefined
      if (profile && entry && !identities.has(profile)) {
        identities.set(profile, entry.identity)
        if (!selecting && entry.tokenStatus === 'valid' && !draft?.profileIdentity &&
            (draft?.legacySource || !data?.profiles.includes(profile))) await previewAccount(profile)
      }
      if (!selecting && !profile && !data?.profiles.length && nextProfiles.available) {
        const active = nextProfiles.entries.filter((entry) => entry.active)
        if (active.length === 1 && active[0]?.tokenStatus === 'valid') await previewAccount(active[0].profile)
      }
      render()
    }

    function agentSelect(account: Account) {
      const { prefs: pref, profile: named } = account
      const control = element('select')
      const choices = agents?.choices ?? []
      const available = choices.filter(({ issue }) => !issue)
      const missing = pref.agent && !choices.some(({ key }) => key === pref.agent)
      control.add(new Option('请选择智能体', ''))
      if (missing) control.add(new Option(`${pref.agent} · 当前不可核实`, pref.agent))
      for (const saved of [false, true]) {
        const group = element('optgroup')
        group.label = saved ? '已保存的智能体' : '外部智能体'
        for (const choice of choices.filter(({ profileId }) => Boolean(profileId) === saved)) {
          const duplicate = choices.some((other) => other.key !== choice.key && other.label === choice.label && other.profileId)
          const details = saved ? [choice.kind, choice.model, duplicate ? choice.profileId : undefined].filter(Boolean).join(' · ') : choice.kind
          const opt = new Option(`${choice.label} (${details})${choice.issue ? ' · ' + choice.issue : ''}`, choice.key)
          opt.disabled = Boolean(choice.issue)
          group.append(opt)
        }
        if (group.children.length) control.append(group)
      }
      if (named && !account.revision && !data?.profiles.includes(named) && !account.legacy && !agentSeen.has(named) && !pref.agent &&
          available.length === 1 && (!directories?.available || account.profileIdentity)) {
        agentSeen.add(named)
        pref.agent = available[0]!.key
      }
      control.value = pref.agent
      control.onchange = () => { agentSeen.add(named); pref.agent = control.value }
      return control
    }

    function selectDraft(account: Account, replace = false) {
      const previous = drafts.get(account.profile)
      const changed = previous && (previous.legacySource !== account.legacySource || previous.profileIdentity !== account.profileIdentity ||
        previous.revision !== account.revision)
      const dirty = previous && isDirty(previous)
      if (!replace && changed && dirty) {
        draft = previous
        return false
      }
      baseline.set(account.profile, JSON.stringify(account))
      draft = !replace && previous && !changed ? previous : structuredClone(account)
      drafts.set(account.profile, draft)
      if (!replace) for (const job of data?.discoveries ?? []) watchDiscovery(account.profile, job.groupOf, job.id)
      const identity = metadata(account.profile)?.identity
      if (identity && !identities.has(account.profile)) identities.set(account.profile, identity)
      return true
    }
    function isDirty(account: Account, field?: 'session' | 'number') {
      const saved = baseline.get(account.profile)
      if (field !== 'session' || !saved) return saved !== JSON.stringify(account)
      return JSON.stringify({ ...account, prefs: { ...account.prefs, agent: (JSON.parse(saved) as Account).prefs.agent } }) !== saved
    }
    async function previewAccount(value: string, byName = false, discardPrevious?: string) {
      if (!value.trim() || saving) return
      const mine = ++generation
      selecting = true
      popup.status.textContent = '正在读取档案设置…'
      render()
      try {
        const entry = byName ? undefined : metadata(value)
        const next = await host.call<Settings>('settings', { profile: value, projects: false, ...(byName ? { byName: true } : {}),
          ...(entry?.tokenStatus === 'valid' ? { profileIdentity: entry.identity } : {}) })
        if (mine !== generation || !popup.node.open) return
        if (discardPrevious && discardPrevious !== next.account.profile) {
          drafts.delete(discardPrevious)
          baseline.delete(discardPrevious)
        }
        if (byName) { manualOpen = false; manualName = '' }
        data = { ...next, projects: data?.projects ?? [] }
        reloadRequired = !selectDraft(next.account)
        popup.status.textContent = reloadRequired ? accessMessage(WRITE_ACCESS.settings_changed) : next.legacyProblem
      } catch (error) { if (mine === generation) popup.status.textContent = errorText('读取失败', error) }
      finally { if (mine === generation) { selecting = false; if (popup.node.open) render() } }
    }
    function watchDiscovery(named: string, group: string | undefined, id: string) {
      const key = JSON.stringify([named, group])
      if (watches.get(key) === id) return
      watches.set(key, id)
      setTimeout(() => {
        if (watches.get(key) !== id) return
        watches.delete(key)
        if (!popup.node.open || draft?.profile !== named || reloadRequired) return
        if (refreshing.has(named) || fieldActions.has(named) || saving || selecting || loadingOptions ||
            document.activeElement?.matches?.('textarea, input')) {
          watchDiscovery(named, group, id)
          return
        }
        void refreshDirectories(group, id)
      }, 15000)
    }
    async function refreshDirectories(groupOf?: string, discoveryId?: string) {
      const poll = !!discoveryId
      let redraw = !poll
      if (!draft?.profile || refreshing.has(draft.profile) || fieldActions.has(draft.profile) || saving || reloadRequired || selectionProblem(draft)) return
      const currentDraft = draft
      const fromRevision = currentDraft.revision
      const named = currentDraft.profile
      if (!poll) refreshing.add(named)
      if (!poll && !groupOf) popup.status.textContent = '正在刷新清单与项目…'
      if (!poll) render()
      try {
        const [result, projects] = await Promise.all([
          host.call<Account & { discovering?: boolean; discoveryId?: string }>('refresh_lists', { profile: named, groupOf, poll, discoveryId, revision: currentDraft.revision, legacySource: currentDraft.legacySource ?? null,
            ...(selectedIdentity(currentDraft) ? { profileIdentity: selectedIdentity(currentDraft) } : {}) }),
          poll || groupOf ? data?.projects : host.call<Settings>('settings', { profile: named }).then(({ projects }) => projects, () => null)
        ])
        if (!popup.node.open) return
        if (discoveryId && (!acceptsFieldResult(currentDraft, fromRevision, drafts.get(named)) ||
            refreshing.has(named) || fieldActions.has(named) || saving || document.activeElement?.matches?.('textarea, input'))) {
          watchDiscovery(named, groupOf, discoveryId)
          return
        }
        if (projects && data) data.projects = projects
        if (result.discovering) {
          if (!result.discoveryId) throw new Error('后台任务不可用')
          if (!poll && draft?.profile === named) popup.status.textContent = '正在后台更新，当前清单仍可使用。'
          watchDiscovery(named, groupOf, result.discoveryId)
          return
        }
        delete result.discovering
        delete result.discoveryId
        redraw = true
        const current = drafts.get(named)
        if (acceptsFieldResult(currentDraft, fromRevision, current)) {
          if (currentDraft.legacySource !== result.legacySource) throw new Error(LEGACY_SOURCE_CHANGED)
          const merged = mergeDraft(currentDraft, result)
          drafts.set(named, merged)
          baseline.set(named, JSON.stringify(result))
          if (profile === named && result.revision !== fromRevision) {
            switchTo(named, true)
            void refresh()
          }
          if (draft?.profile === named) {
            draft = merged
            if (!groupOf) popup.status.textContent = projects ? '已刷新清单与项目' : '已刷新清单，项目目录未能刷新'
          }
        }
      } catch (error) {
        if (draft?.profile === named) {
          redraw = true
          reloadRequired = reason(error).includes(WRITE_ACCESS.settings_changed.message) || reason(error).includes(LEGACY_SOURCE_CHANGED)
          popup.status.textContent = errorText('清单未刷新，保留当前目录与草稿', error)
        }
      }
      finally {
        if (!poll) refreshing.delete(named)
        if (redraw && popup.node.open && draft?.profile === named) render()
      }
    }
    async function saveDraft() {
      if (!draft?.profile || saving || selecting || loadingOptions || reloadRequired || refreshing.has(draft.profile) ||
          fieldActions.has(draft.profile) || selectionProblem(draft)) return
      saving = true
      popup.busy(true)
      save.disabled = true
      try {
        const before = draft
        const identity = selectedIdentity(before)
        const saved = await host.call<Account>('save_settings', { draft: { ...before, ...(before.sessionField ? { onboarded: true } : {}) },
          ...(before.legacySource ? { confirmLegacyImport: true } : {}), ...(identity ? { profileIdentity: identity } : {}) })
        selectDraft(saved, true)
        if (data) {
          data.active = saved.profile
          data.preferencesProblem = ''
          if (!data.profiles.includes(saved.profile)) data.profiles.push(saved.profile)
          if (data.legacy?.profile === saved.profile) data.legacy = null
        }
        switchTo(saved.profile, true)
        popup.node.close()
        say(before.legacySource ? '已导入旧版设置。可回到原会话重新发起操作。' : '已保存设置')
        void refresh(false, true)
      } catch (error) {
        const message = reason(error)
        reloadRequired = message.includes(LEGACY_SOURCE_CHANGED) || message.includes(WRITE_ACCESS.settings_changed.message)
        popup.status.textContent = errorText('保存失败', error)
      }
      finally { saving = false; popup.busy(false); if (popup.node.open) render() }
    }
    function verify(text: string, onYes: () => Promise<void>) {
      const request = dialog('确认飞书写入')
      request.body.append(element('p', '', text))
      const yes = button('确认', () => {
        request.node.close()
        void onYes().catch((error: unknown) => { popup.status.textContent = errorText('飞书操作未确认', error) })
      }, 'primary')
      request.actions(yes)
      present(request, false)
    }
    async function fieldAction<T>(current: Account, method: string, args: Record<string, unknown>, apply: (result: T) => void, kind?: 'session' | 'number') {
      const { profile: named, revision: expected } = current
      if (!popup.node.open || !acceptsFieldResult(current, expected, draft) || saving || reloadRequired ||
          refreshing.has(named) || fieldActions.has(named)) return
      if (selectionProblem(current) || (kind && (current.profile !== data?.active || isDirty(current, kind)))) {
        popup.status.textContent = '请先保存并核对档案设置'
        return
      }
      const identity = selectedIdentity(current)
      fieldActions.add(named)
      popup.status.textContent = '正在处理字段…'
      render()
      try {
        const result = await host.call<T>(method, { ...args, profile: named, revision: expected, ...(identity ? { profileIdentity: identity } : {}) })
        if (popup.node.open && acceptsFieldResult(current, expected, draft)) apply(result)
        if (kind === 'session' && named === profile && (method === 'setup_field' || (result as Account).sessionField)) {
          switchTo(named, true)
          void refresh(false, true)
        }
      } catch (error) {
        if (popup.node.open && acceptsFieldResult(current, expected, draft)) {
          reloadRequired = reason(error).includes(WRITE_ACCESS.settings_changed.message)
          popup.status.textContent = errorText('字段操作失败', error)
        }
      } finally {
        fieldActions.delete(named)
        if (popup.node.open && draft?.profile === named) render()
      }
    }
    function applySessionField(current: Account, updated: Account) {
      if (updated.profile !== current.profile || updated.profileIdentity !== current.profileIdentity ||
          updated.revision < current.revision || updated.revision > current.revision + 1) return
      draft = mergeDraft(current, updated)
      drafts.set(current.profile, draft)
      baseline.set(current.profile, JSON.stringify(updated))
      popup.status.textContent = updated.sessionField ? '已找到「Antumi 会话」字段' : '未找到会话字段，可在「清单与目录」选择目标清单并确认创建。'
    }
    function discoverSession(current: Account) {
      return fieldAction<Account>(current, 'discover_session', {}, (updated) => applySessionField(current, updated), 'session')
    }
    function pathOptions(value?: string | null): [string, string][] {
      const projects = [...(data?.projects ?? [])]
      if (value && !projects.includes(value)) projects.unshift(value)
      return projects.map((path) => [path, path])
    }
    function render() {
      if (!draft || !data) return
      const current = draft
      links.forEach((control, index) => {
        control.setAttribute('aria-pressed', String(tabs[index] === tab))
        control.disabled = tab !== tabs[index] && !current.profile && index !== 0
      })
      const blocked = current.profile && selectionProblem(current)
      save.disabled = !current.profile || Boolean(blocked) || selecting || loadingOptions || saving || reloadRequired ||
        refreshing.has(current.profile) || fieldActions.has(current.profile)
      save.textContent = current.legacySource ? '确认导入并保存' : '保存并使用此档案'
      popup.actions(...(reloadRequired ? [reloadSettings, save] : [save]))
      const parts: HTMLElement[] = []
      if (data.preferencesProblem) parts.push(element('p', 'sub late', data.preferencesProblem))
      if (tab === '连接') parts.push(...renderConnection(current))
      if (tab === '清单与目录') parts.push(...renderLists(current))
      if (tab === '工作方式') parts.push(...renderWorkflow(current))
      projectList.replaceChildren(...parts)
    }

    function renderConnection(current: Account) {
      const named = current.profile
      const known = new Set(data?.profiles)
      const ids = new Set([...known, ...(directories?.entries.map(({ profile }) => profile) ?? [])])
      if (named) ids.add(named)
      const opts: [string, string][] = [['', '请选择飞书档案']]
      const token = { valid: '登录有效', expired: '登录过期', missing: '缺少登录', unknown: '登录状态未核实' }
      for (const profile of ids) {
        const info = metadata(profile)
        const origin = profile === data?.legacy?.profile ? '可导入' : known.has(profile) ? '已保存' : ''
        const status = info ? [info.active ? '活动' : '非活动', token[info.tokenStatus]] : ['登录状态未核实']
        opts.push([profile, [info?.label ?? profile, origin, ...status].filter(Boolean).join(' · ')])
      }
      function choose(value: string, byName = false) {
        if (!value.trim()) return
        if (value.trim() === named) {
          if (byName) { manualOpen = false; manualName = ''; render() }
          return
        }
        if (named && isDirty(current)) {
          discard('切换档案？', '切换会放弃当前档案的未保存修改。', '放弃并切换', () => void previewAccount(value, byName, named))
        } else void previewAccount(value, byName)
      }
      const picker = select(opts, named, (value) => {
        picker.value = named
        choose(value)
      })
      picker.disabled = selecting || loadingOptions || saving || !ids.size
      const reload = button(loadingOptions ? '正在刷新选项…' : '刷新选项', () => void refreshOptions(), 'bare')
      reload.disabled = loadingOptions || saving
      const parts: HTMLElement[] = [element('h3', '', '档案与智能体'), label('飞书档案', picker), reload]
      if (directories?.problem) parts.push(element('p', 'sub', directories.problem))
      if (allowsProfileByName(directories)) {
        const manual = element('details')
        manual.open = manualOpen
        manual.ontoggle = () => { if (manual.isConnected) manualOpen = manual.open }
        const form = element('form')
        const name = input(manualName, (value) => { manualName = value })
        name.required = true
        name.maxLength = 128
        name.autocomplete = 'off'
        const load = element('button', '', '载入草稿')
        load.type = 'submit'
        load.disabled = selecting || saving || loadingOptions
        form.onsubmit = (event) => { event.preventDefault(); if (!load.disabled) choose(manualName, true) }
        form.append(label('档案名称', name), load)
        manual.append(element('summary', '', '按名称添加已有档案'), form)
        parts.push(manual)
      }
      if (directories?.available && !ids.size) parts.push(element('p', 'sub', '未发现飞书档案。请在受信环境准备档案后刷新。'))
      if (named) {
        parts.push(label('新会话使用', agentSelect(current)))
        if (agents?.error) parts.push(element('p', 'sub late', agents.error))
        const blocked = selectionProblem(current)
        if (blocked) parts.push(element('p', 'sub late', blocked))
        if (current.sessionField) parts.push(element('p', 'sub', '已配置「Antumi 会话」字段'))
        else if (current.revision && !blocked) {
          const find = button('查找会话字段', () => void discoverSession(current))
          find.disabled = fieldActions.has(named) || refreshing.has(named) || reloadRequired
          parts.push(find)
        }
        else parts.push(element('p', 'sub', '保存档案后可查找会话字段。'))
        if (prepareList && selectedProfile === named && current.revision && !blocked) {
          const target = current.lists.find(list => list.id === prepareList && !list.hidden && !list.missing)
          if (target) parts.push(fieldButton(current, target, 'session'))
        }
        if (current.legacySource) parts.push(legacyReview(current))
      }
      return parts
    }

    function legacyReview(current: Account) {
      const prefs = current.prefs
      const flag = (active: boolean) => active ? '开启' : '关闭'
      const panel = element('section', 'directory')
      panel.append(element('h3', '', '核对旧版设置'), element('p', '', '旧版设置尚未保存，当前只读。确认只保存本地设置。'),
        element('p', '', `自动开工 ${flag(prefs.start)} · 自动归档 ${prefs.archive ? `${prefs.archive} 天` : '关闭'} · 领取通知 ${flag(prefs.notify)} · 进度改名 ${flag(prefs.prefix)}`),
        element('p', '', `清单编号 ${flag(prefs.numbering)} · 定时补号 ${prefs.numbering && prefs.interval ? `每 ${prefs.interval} 分钟` : '关闭'} · 旧号评论 ${flag(prefs.numbering && prefs.oldNumberComment)}`))
      const items = element('ul')
      for (const list of current.lists) {
        const entry = element('li', '', `${list.name} · ${list.path ?? list.legacyFolder ?? '暂不绑定'}${list.hidden ? ' · 已隐藏' : ''}${list.missing ? ' · 待核实' : ''}`)
        if (list.groups.length) {
          const groups = element('ul')
          for (const group of list.groups) groups.append(element('li', '', `${group.name} · ${group.path === undefined ? '继承清单目录' : group.path ?? '暂不绑定'}`))
          entry.append(groups)
        }
        items.append(entry)
      }
      panel.append(items, element('p', 'sub', '可先在「清单与目录」或「工作方式」调整，再确认导入。'))
      return panel
    }

    function renderLists(current: Account) {
      const reload = button(refreshing.has(current.profile) ? '正在刷新…' : '刷新清单与项目', () => void refreshDirectories())
      reload.disabled = !current.profile || refreshing.has(current.profile) || fieldActions.has(current.profile) || reloadRequired || Boolean(selectionProblem(current))
      const parts: HTMLElement[] = [reload]
      if (!current.lists.length) parts.push(element('p', 'sub', '尚未加载清单。'))
      for (const list of current.lists) {
        const key = JSON.stringify([current.profile, list.id])
        const block = element('section', 'directory')
        const details = element('div', 'settings-list-detail')
        const expand = button(list.name + (list.missing ? ' · 待核实' : ''), () => {
          details.hidden = !details.hidden
          if (details.hidden) expandedLists.delete(key)
          else {
            expandedLists.add(key)
            if (!list.missing) void refreshDirectories(list.id)
          }
          expand.setAttribute('aria-expanded', String(!details.hidden))
        }, 'list-expand')
        details.hidden = !expandedLists.has(key)
        expand.setAttribute('aria-expanded', String(!details.hidden))
        const row = element('div', 'settings-columns')
        row.append(expand)
        const directory = select([['', list.legacyFolder ? '旧目录名 ' + list.legacyFolder : '暂不绑定'], ...pathOptions(list.path)], list.path ?? '', (path) => {
          list.path = path || null
          delete list.legacyFolder
        })
        directory.disabled = list.hidden
        row.append(label('项目目录', directory), label('在会话中显示', select([['project','匹配项目'],['all','所有项目'],['hidden','隐藏']],
          list.hidden ? 'hidden' : current.prefs.extra.includes(list.id) ? 'all' : 'project', (value) => {
            list.hidden = value === 'hidden'
            if (!list.hidden) current.prefs.extra = value === 'all' ? [...new Set([...current.prefs.extra, list.id])] : current.prefs.extra.filter((id) => id !== list.id)
            directory.disabled = list.hidden
          })))
        block.append(row, details)
        for (const group of list.groups) {
          const chosen = group.path === undefined ? '' : group.path === null ? 'none' : group.path
          details.append(label(group.name + (group.missing ? ' · 待核实' : ''), select([['', '继承清单目录'], ['none', '暂不绑定'], ...pathOptions(group.path)], chosen, (value) => {
            if (value === '') delete group.path
            else group.path = value === 'none' ? null : value
          })))
        }
        const editor = label('清单工作指引', textarea(list.guide ?? current.prefs.guide, (value) => { list.guide = value }))
        editor.hidden = list.guide === undefined
        details.append(label('继承全局工作指引', check(list.guide === undefined, (inherit) => {
          if (inherit) delete list.guide
          else list.guide = current.prefs.guide
          editor.querySelector('textarea')!.value = list.guide ?? current.prefs.guide
          editor.hidden = inherit
        })), editor)
        if (current.prefs.numbering) details.append(...numberControls(current, list))
        if (current.revision && !list.missing && !list.hidden) {
          details.append(fieldButton(current, list, 'session'))
        }
        parts.push(block)
      }
      return parts
    }

    function numberControls(current: Account, list: Directory): HTMLElement[] {
      const key = JSON.stringify([current.profile, current.revision, list.id])
      const parts: HTMLElement[] = []
      const choices = numberCatalogs.get(key)
      if (choices) {
        const opts: [string, string][] = [['', '不编号'], ...choices.map((item, index): [string, string] => [
          item.id, choices.some((other) => other.id !== item.id && other.name === item.name) ? item.name + ' · ' + (index + 1) : item.name
        ])]
        if (list.numberField && !choices.some(({ id }) => id === list.numberField)) opts.push([list.numberField, '已配置字段 · 待核实'])
        parts.push(label('编号字段', select(opts, list.numberField, (id) => { list.numberField = id })))
      } else parts.push(element('p', 'sub', list.numberField ? '已配置编号字段' : '未配置编号字段'))
      if (!current.revision || list.missing || list.hidden) return parts
      const find = button('查找数字字段', () => {
        void fieldAction<NumberFieldChoice[]>(current, 'number_fields', { list: list.id }, (fields) => {
          numberCatalogs.set(key, fields)
          popup.status.textContent = fields.length ? '请选择数字字段' : '未找到数字字段'
        })
      })
      find.disabled = fieldActions.has(current.profile) || Boolean(selectionProblem(current)) || reloadRequired
      parts.push(find)
      if (choices && !list.numberField) parts.push(fieldButton(current, list, 'number'))
      return parts
    }

    function renderWorkflow(current: Account) {
      const pref = current.prefs
      const template = select([['direct','直接开工'],['align','先对齐再开工'],['custom','自己写']],
        pref.guide === guides.align ? 'align' : pref.guide === guides.direct ? 'direct' : 'custom', (value) => {
          pref.guide = guides[value as keyof typeof guides]
          editor.value = pref.guide
        })
      const editor = textarea(pref.guide, (value) => { pref.guide = value; template.value = 'custom' })
      const parts: HTMLElement[] = [label('工作指引模板', template), label('全局工作指引', editor),
        label('自动开工', check(pref.start, (value) => { pref.start = value })),
        label('会话名随任务进度更新', check(pref.prefix, (value) => { pref.prefix = value })),
        label('领取成功后发送通知', check(pref.notify, (value) => { pref.notify = value })),
        label('自动归档', select([['0','关闭'],['7','7 天'],['14','14 天'],['30','30 天']], String(pref.archive), (value) => { pref.archive = Number(value) as typeof pref.archive }))]
      if (pref.archive && data?.archiveProblem) parts.push(element('p', 'sub late', data.archiveProblem))
      const dates = element('details')
      dates.open = dateOpen
      dates.ontoggle = () => { if (dates.isConnected) dateOpen = dates.open }
      dates.append(element('summary', '', '日期与范围'),
        label('最近完成范围', select([['7','7 天'],['30','30 天'],['90','90 天']], String(pref.recent), (value) => { pref.recent = Number(value) as typeof pref.recent })),
        label('截止时间时区', input(pref.zone, (value) => { pref.zone = value.trim() }, '留空跟随系统')))
      const numbers = element('details')
      numbers.open = numberOpen
      numbers.ontoggle = () => { if (numbers.isConnected) numberOpen = numbers.open }
      numbers.append(element('summary', '', '任务编号'),
        label('启用清单编号', check(pref.numbering, (value) => { pref.numbering = value; numberOpen = true; render() })))
      if (pref.numbering) {
        numbers.append(label('跨清单时评论记录旧编号', check(pref.oldNumberComment, (value) => { pref.oldNumberComment = value })),
          label('定时补号', select([['0','仅手动'],['30','每 30 分钟'],['120','每 2 小时'],['1440','每天']], String(pref.interval), (value) => { pref.interval = Number(value) as typeof pref.interval })),
          button('选择清单与字段', () => { tab = '清单与目录'; render() }, 'bare'))
        if (current.revision) numbers.append(button('补号', () => {
          if (current.profile !== data?.active || isDirty(current) || selectionProblem(current)) { popup.status.textContent = '请先保存并核对档案设置'; return }
          verify('为符合条件的待办补写已配置的数字字段，并授权相同字段按当前设置定时补号。', () =>
            fieldAction<{ written: number; errors: { task: string; reason: string }[] }>(current, 'number_tasks', { confirm: true }, (result) => {
              popup.status.textContent = `已补号 ${result.written} 条。${result.errors.map(({ task, reason }) => `${task} ${reason}`).join('。')}`
              void refresh(false, true)
            }, 'number'))
        }))
        for (const item of data?.numberingProblems ?? []) numbers.append(element('p', 'late', [item.task, item.reason].filter(Boolean).join(' ')))
      }
      return parts.concat(dates, numbers)
    }
    function fieldButton(current: Account, list: Directory, kind: 'session' | 'number') {
      const name = kind === 'session' ? 'Antumi 会话' : 'Antumi 编号'
      const prepare = button(`${list.name} · 准备${name}字段`, () => {
        if (current.profile !== data?.active || isDirty(current, kind) || selectionProblem(current)) { popup.status.textContent = '请先保存并核对档案设置'; return }
        const before = list.numberField
        verify(`在飞书清单「${list.name}」核对或创建「${name}」字段。已有会话字段会加入此清单。`, () =>
          fieldAction<{ account?: Account; guid?: string }>(current, 'setup_field', { list: list.id, kind, confirm: true }, (result) => {
            if (kind === 'session' && result.account) applySessionField(current, result.account)
            else if (result.guid && list.numberField === before) {
              list.numberField = result.guid
              numberCatalogs.delete(JSON.stringify([current.profile, current.revision, list.id]))
              popup.status.textContent = '已准备编号字段，保存后生效'
            }
          }, kind))
      })
      prepare.disabled = fieldActions.has(current.profile) || refreshing.has(current.profile) || reloadRequired
      return prepare
    }
  }

  for (const name of ['request.waiting', 'turn.ended'] as const) {
    host.on?.(name, event => void sessions(event.data.conversationId))
  }
  document.addEventListener('visibilitychange', () => {
    clearTimeout(debounce)
    clearTimeout(cooldownTimer)
    clearTimeout(poll)
    if (document.visibilityState === 'hidden') revision++
    if (document.visibilityState === 'visible') debounce = setTimeout(() => void refresh(), 250)
  })
  void refresh()
}

const root = document.getElementById('app')
if (root) connect().then((host) => start(host, root), (error: unknown) => { root.textContent = reason(error) })
