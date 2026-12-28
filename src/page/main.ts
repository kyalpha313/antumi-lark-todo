import { connect, type PageHost } from '@antumi/plugin-sdk/page'
import type { Account, AgentCatalog, Board, ClaimFeedback, ClaimPreview, Claimed, Directory, Family, Membership, Mode, Row, Settings } from '../row.js'
import { mergeDraft, openableTaskUrl, requestVersions, rowFeedback, sections, viewFrom, when } from './board.js'
import { guides, MAX_GUIDE } from '../guides.js'

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}
function button(text: string, act: () => void, className = ''): HTMLButtonElement {
  const node = element('button', className, text)
  node.type = 'button'
  node.addEventListener('click', act)
  return node
}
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
  const close = button('取消', () => node.close())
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
  const familyStatus = new Map<string, { loading?: true; error?: string }>()
  const rowRequests = requestVersions()
  const claimBusy = new Set<string>()
  const pageState = host.state as { claimFeedback?: [string, ClaimFeedback][] } | null
  const feedback = new Map(pageState?.claimFeedback ?? [])
  const claimKey = (guid: string, named = profile) => JSON.stringify([named, guid])
  const saveState = () => host.setState({ mode, claimFeedback: [...feedback].slice(-24) })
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
  let requested: { mode: Mode; profile: string | undefined; at: number } | undefined
  let queuedRefresh = false
  let debounce: ReturnType<typeof setTimeout> | undefined
  const details = new Map<string, Row>()
  let catalog: Directory[] = []

  const settingsBtn = button('设置', () => void settings())
  const again = button('刷新', () => void refresh(true))
  const filters = element('div', 'filters')
  filters.setAttribute('role', 'group')
  filters.setAttribute('aria-label', '待办操作')
  const modes = modeKeys.map((value) => button(keys[value], () => {
    mode = value
    saveState()
    failure = ''
    void refresh()
  }))
  filters.append(...modes, again, settingsBtn)
  const head = element('div', 'head')
  head.append(element('h1', '', '飞书待办'), filters)
  const notice = element('div', 'notice')
  notice.setAttribute('role', 'status')
  notice.hidden = true
  const content = element('div')
  root.replaceChildren(head, notice, content)
  const say = (text: string, action?: HTMLButtonElement) => {
    notice.replaceChildren(element('span', '', text), ...(action ? [action] : []))
    notice.hidden = !text
  }
  const present = (popup: ReturnType<typeof dialog>) => {
    root.append(popup.node)
    popup.node.addEventListener('close', () => popup.node.remove(), { once: true })
    popup.node.showModal()
  }
  const switchTo = (next: string) => {
    if (profile === next) return
    profile = next
    for (const key of modeKeys) delete boards[key]
    families.clear()
    familyStatus.clear()
    rowRequests.invalidate()
    details.clear()
    requested = undefined
    expanded.clear()
    busy.clear()
    catalog = []
    say('')
  }

  async function refresh(retry = false): Promise<void> {
    const wanted = mode
    const named = profile
    if (requested?.profile === named && requested?.mode === wanted) {
      if (loading) { if (retry) queuedRefresh = true; return }
      if (!retry && Date.now() - requested.at < 800) return
    }
    queuedRefresh = false
    const mine = ++revision
    rowRequests.invalidate()
    for (const [task, flag] of familyStatus) if (flag.loading) familyStatus.delete(task)
    requested = { mode: wanted, profile: named, at: Date.now() }
    loading = true
    failure = ''
    draw()
    try {
      const next = await host.call<Board>('list', { mode: wanted, profile: named, refresh: retry })
      if (mine !== revision) return
      if (profile !== next.profile) {
        switchTo(next.profile)
        requested = { mode: wanted, profile: next.profile, at: Date.now() }
      }
      catalog = next.lists
      boards[wanted] = next
      for (const row of next.rows) {
        const key = claimKey(row.guid, next.profile)
        const optimistic = feedback.get(key)
        if (optimistic && rowFeedback(row, optimistic) !== optimistic) feedback.delete(key)
        else if (row.claimFeedback && optimistic && row.claimFeedback.kind === optimistic.kind &&
          row.claimFeedback.message === optimistic.message && row.claimFeedback.version === optimistic.version &&
          row.claimFeedback.conversation === optimistic.conversation && row.claimFeedback.startRetry === optimistic.startRetry) feedback.delete(key)
      }
      saveState()
      if (!next.stale) details.clear()
      failure = next.stale ? `显示上次成功的数据。${next.stale.message}` : ''
      // 切回或换视图时只更新列表。手动刷新再更新已展开的子项，并串行请求以减少并发。
      if (retry && !next.stale && wanted === 'open') for (const task of expanded) {
        if (boards[wanted] !== next || profile !== next.profile || mode !== wanted) return
        await loadFamily(task, next.profile, true)
      }
    } catch (error) {
      if (mine !== revision) return
      failure = `${boards[wanted] ? '显示上次成功的数据。' : '读取失败。'}${reason(error)}`
      if (failure.includes('账号已切换')) {
        switchTo('')
        profile = undefined
        loading = false
        return refresh()
      }
    } finally {
      if (mine === revision) {
        loading = false
        draw()
        if (queuedRefresh) { queuedRefresh = false; void refresh(true) }
      }
    }
  }

  async function readDetail(row: Row) {
    const named = profile
    const view = mode
    const current = rowRequests.begin('detail:' + row.guid)
    try {
      const result = await host.call<Row>('detail', { profile: named, task: row.guid })
      if (current() && profile === named && mode === view) details.set(result.guid, result)
    } catch (error) { if (current() && profile === named && mode === view) say(errorText('读取任务详情失败', error)) }
    finally { if (profile === named && mode === view) draw() }
  }

  async function loadFamily(guid: string, named = profile, refresh = false) {
    const view = mode
    const current = rowRequests.begin('family:' + guid)
    familyStatus.set(guid, { loading: true })
    draw()
    try {
      const family = await host.call<Family>('family', { task: guid, profile: named, refresh })
      if (!current() || profile !== named || mode !== view) return
      if (!family.complete) throw new Error('飞书未返回完整的子任务')
      families.set(guid, family)
      familyStatus.delete(guid)
    } catch (error) {
      if (current() && profile === named && mode === view) familyStatus.set(guid, { error: reason(error) })
    }
    if (current() && profile === named && mode === view) draw()
  }

  async function expand(row: Row) {
    if (expanded.delete(row.guid)) { draw(); return }
    expanded.add(row.guid)
    if (families.has(row.guid) && !familyStatus.has(row.guid)) { draw(); return }
    await loadFamily(row.guid)
  }

  async function restore(tasks: string[], named: string | undefined, undo?: string) {
    try {
      await host.call('restore', { tasks, profile: named, undo })
      if (named === profile) { say('已恢复'); await refresh(true) }
    } catch (error) { if (named === profile) say(errorText('恢复失败', error)) }
  }

  async function ignore(row: Row, children: string[] = []) {
    if (busy.has(row.guid)) return
    const named = profile
    busy.add(row.guid)
    draw()
    try {
      const result = await host.call<{ tasks: string[]; undo: string }>('ignore', { profile: named, task: row.guid, children })
      if (named === profile) {
        say(result.tasks.length > 1 ? `已忽略 ${result.tasks.length} 条待办` : `已忽略「${row.title}」`,
          button('撤销', () => void restore(result.tasks, named, result.undo)))
        await refresh(true)
      }
    } catch (error) { if (named === profile) say(errorText('忽略失败', error)) }
    finally { if (named === profile) { busy.delete(row.guid); draw() } }
  }

  async function ignoreChildren(row: Row) {
    const named = profile
    const popup = dialog('选择同时忽略的子任务')
    const picked = new Set<string>()
    const confirm = button('忽略所选', () => { popup.node.close(); void ignore(row, [...picked]) }, 'primary')
    confirm.disabled = true
    popup.actions(confirm)
    popup.status.textContent = '正在读取子任务…'
    present(popup)
    try {
      const family = await host.call<Family>('family', { profile: named, task: row.guid })
      if (!popup.node.open || named !== profile) return
      popup.status.textContent = family.complete ? '' : '子任务进度待核实'
      for (const child of family.rows.filter((item) => item.stage !== '已完成')) {
        const option = check(false, (value) => {
          if (value) picked.add(child.guid)
          else picked.delete(child.guid)
          confirm.disabled = picked.size === 0
        })
        option.disabled = child.stage !== '待领取' || child.pending
        popup.body.append(label(`${child.title}${option.disabled ? ` · ${child.stage}` : ''}`, option))
      }
      if (!popup.body.childElementCount) popup.status.textContent = '当前没有可忽略的子任务'
    } catch (error) { popup.status.textContent = errorText('读取失败', error) }
  }

  const openChat = async (row: Row) => {
    if (!row.conversation) return
    try {
      await host.call('open', { conversation: row.conversation.id })
      say(`点系统通知打开会话。也可在 Antumi 找到「${row.conversation.title}」。`)
    } catch (error) { say(`会话「${row.conversation.title}」。${errorText('发送通知失败', error)}`) }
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
        if (profile === named) void refresh(true)
      }, (error: unknown) => { popup.status.textContent = reason(error) }).finally(() => {
        claimBusy.delete(key); popup.busy(false); confirm.disabled = false
      })
    }, 'primary')
    popup.actions(confirm)
    present(popup)
  }

  async function claim(row: Row) {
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
      if (initial.pending) {
        if (plan?.target) parts.push(element('p', '', `目标归属 ${names(plan.target)}`))
      } else {
        const labelText = initial.original.length ? '请选择清单' : row.parent ? '沿用上级目录' : '请选择目标清单'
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
                  setFeedback(key, note); discard.node.close(); popup.node.close(); void refresh(true)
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
        if (plan.agentError) parts.push(element('p', 'sub late', plan.agentError), button('去选择新会话智能体', () => { popup.node.close(); void settings('领取与会话') }))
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
        parts.push(element('p', 'sub', '请选择有工作目录的清单和分组。'), button('去设置目录', () => { popup.node.close(); void settings() }))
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
        const result = await host.call<ClaimPreview>('preview', { profile: named, task: row.guid, ...(first ? {} : { source, target }) })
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
        if (named === profile) { draw(); void refresh(true) }
      }
    }
    void preview(true)
  }

  function drawRow(itemRow: Row, zone: string, ancestors: string[] = []): HTMLElement {
    const row = itemRow.ignored ? itemRow : details.get(itemRow.guid) ?? itemRow
    const wrapper = element('li', 'item')
    const item = element('div', 'row')
    const main = element('div', 'main')
    if (row.number) main.append(element('span', 'number', `#${row.number}`))
    const url = openableTaskUrl(row.url)
    main.append(url ? button(row.title, () => host.open(url), 'name') : element('span', 'name', row.title))
    const due = when(row, Date.now(), zone)
    main.append(element('div', due.late ? 'sub late' : 'sub', due.text))
    const child = families.get(row.guid)
    const branch = familyStatus.get(row.guid)
    const key = claimKey(row.guid)
    const outcome = rowFeedback(itemRow, feedback.get(key))
    const canExpand = !row.ignored && mode === 'open' && row.children !== 0 && !ancestors.includes(row.guid)
    if (canExpand) {
      const isOpen = expanded.has(row.guid)
      const expander = button(isOpen ? '收起子任务' : row.children ? `子任务 ${row.children}` : '查看子任务', () => void expand(row), 'bare')
      expander.setAttribute('aria-expanded', String(isOpen))
      main.append(expander)
      if (child) main.append(element('span', 'sub', child.complete ? `${child.done} / ${child.total} 已完成` : '子任务进度待核实'))
    }
    const waiting = row.conversation?.waiting === true && row.stage !== '已完成'
    const actions = element('div', 'action')
    if (!row.verified && !row.ignored && !row.conversation && row.stage !== '已完成') actions.append(button(busy.has(row.guid) ? '读取中…' : '查看状态', () => void readDetail(row), 'bare'))
    if (outcome) {
      const pending = claimBusy.has(key)
      const wait = outcome.retryAt && !outcome.message.includes('可重试')
        ? new Date(outcome.retryAt).toLocaleTimeString() + ' 后可重试' : ''
      const summary = element('div', 'sub', [outcome.stage, outcome.message, wait].filter(Boolean).join(' · '))
      summary.setAttribute('role', 'status')
      main.append(summary)
      if (outcome.conversation) {
        const conversation = { id: outcome.conversation, title: outcome.title ?? outcome.conversation, waiting: false, gone: false }
        actions.append(button('打开会话', () => void openChat({ ...row, conversation })))
      }
      const add = (text: string, act: () => void) => { const control = button(pending ? '处理中…' : text, act); control.disabled = pending; actions.append(control) }
      if (outcome.cleanup) add('清理本次领取记录', () => clearClaim(row, outcome))
      if (outcome.chooseAgent) add('更改新会话智能体', () => void settings('领取与会话'))
      if (outcome.startRetry) add('补发开工消息', () => void inspectClaim(row, true))
      if (outcome.resume) add('继续原领取', () => void claim(row))
      else if (outcome.kind === 'linked' && row.claimOwner === null) add('核实领取', () => void inspectClaim(row))
      else if (!outcome.terminal && (outcome.kind === 'unknown' || outcome.kind === 'conflict' && !outcome.conversation))
        add('核实领取', () => void inspectClaim(row))
      else if (outcome.kind === 'failed') add(row.pending ? '继续原领取' : '重试领取', () => void claim(row))
    } else if (row.ignored) actions.append(button('恢复', () => void restore([row.guid], profile)))
    else if (row.pending || row.stage === '待领取') {
      if (!row.conversation || row.pending) actions.append(button(row.pending ? '重试领取' : '领取', () => void claim(row)))
      if (row.pending && row.conversation && !row.conversation.gone) actions.append(button('打开会话', () => void openChat(row)))
      if (!row.pending) {
        const skip = button('忽略', () => void ignore(row), 'bare')
        skip.disabled = busy.has(row.guid)
        actions.append(skip)
        if (row.children !== 0) actions.append(button('选择子项一起忽略', () => void ignoreChildren(row), 'bare'))
      }
    } else if (row.conversation?.gone) actions.append(element('span', 'sub', `会话 ${row.conversation.title}`))
    else if (row.conversation) actions.append(button('打开会话', () => void openChat(row)))
    const titleOwner = row.claimOwner ?? row.conversation?.id
    if (row.titleNotice && titleOwner) {
      main.append(element('div', 'sub', row.titleNotice))
      actions.append(button('同步会话标题', () => {
        const named = profile
        void host.call<{ problem: string | null }>('sync_title', { profile: named, task: row.guid, conversation: titleOwner, confirm: true })
          .then(({ problem }) => { if (profile === named) { say(problem ?? '已同步会话标题'); void refresh(true) } },
            (error: unknown) => { if (profile === named) say(reason(error)) })
      }))
    }
    item.append(main, element('span', waiting ? 'stage waiting' : 'stage muted', row.ignored ? '已忽略' : waiting ? '等你回复' : outcome?.kind === 'linked' && row.stage === '待领取' ? '已关联' : !row.verified && row.stage === '待领取' ? '待核实' : row.stage), actions)
    wrapper.append(item)
    if (canExpand && expanded.has(row.guid)) {
      const nested = element('ul', 'children')
      for (const childRow of child?.rows ?? []) if (![...ancestors, row.guid].includes(childRow.guid)) nested.append(drawRow(childRow, zone, ancestors.concat(row.guid)))
      if (branch?.error) {
        const hint = element('li', 'sub late', (child ? '显示上次读取的数据。' : '') + errorText('读取子任务失败', branch.error))
        hint.append(button('重试子任务', () => void loadFamily(row.guid, profile, true)))
        nested.prepend(hint)
      } else if (branch?.loading) nested.prepend(element('li', 'sub', '正在读取子任务…'))
      else if (!nested.childElementCount) nested.append(element('li', 'sub', child ? '没有可显示的子任务' : '尚未读取子任务'))
      wrapper.append(nested)
    }
    return wrapper
  }

  function draw() {
    modes.forEach((control, index) => control.setAttribute('aria-pressed', String(modeKeys[index] === mode)))
    again.disabled = loading
    again.textContent = loading ? '读取中…' : '刷新'
    const board = boards[mode]
    const parts: HTMLElement[] = []
    if (failure) {
      const message = element('p', 'late', failure)
      message.setAttribute('role', 'alert')
      parts.push(message)
    }
    if (board && mode === 'done') parts.push(element('p', 'sub', `最近 ${board.recent} 天完成的待办`))
    if (board && mode === 'ignored') {
      const list = element('ul')
      list.append(...board.rows.map((row) => drawRow(row, board.zone)))
      parts.push(list)
    } else for (const section of board ? sections({ ...board, rows: board.rows.map((row) => details.get(row.guid) ?? row) }) : []) {
      parts.push(element('h2', '', section.name))
      for (const group of section.groups) {
        if (group.name) parts.push(element('h3', '', group.name))
        const ul = element('ul')
        ul.append(...group.rows.map((row) => drawRow(row, board?.zone ?? '')))
        parts.push(ul)
      }
    }
    if (board && !board.stale && board.rows.length === 0) parts.push(element('p', 'muted', mode === 'ignored' ? '没有已忽略的待办' : mode === 'done' ? '最近没有完成的待办' : '没有未完成的待办'))
    if (!board && !failure) parts.push(element('p', 'muted', '正在读取飞书任务…'))
    const scroller = document.scrollingElement
    const position = scroller?.scrollTop
    content.replaceChildren(...parts)
    if (scroller && position !== undefined) scroller.scrollTop = position
  }

  async function settings(initial?: '领取与会话') {
    const popup = dialog('设置')
    const tabs = ['项目目录', '编号', '领取与会话', '账号与范围', '工作指引'] as const
    let tab: typeof tabs[number] = initial ?? '项目目录'
    let data: Settings | undefined
    let draft: Account | undefined
    let accountInput = ''
    let generation = 0
    let saving = false
    let agents: AgentCatalog | undefined
    let loadingAgents = false
    const refreshing = new Set<string>()
    const fieldRequests = requestVersions()
    const drafts = new Map<string, Account>()
    const agentSeen = new Set<string>()
    const baseline = new Map<string, string>()
    const projectList = element('div', 'form')
    const nav = element('nav', 'filters')
    const links = tabs.map((key) => button(key, () => { tab = key; render() }))
    nav.append(...links)
    popup.body.append(nav, projectList)
    const save = button('保存并使用此账号', () => void saveDraft(), 'primary')
    popup.actions(save)
    popup.status.textContent = '正在读取设置…'
    present(popup)
    save.disabled = true
    try {
      data = await host.call<Settings>('settings')
      if (!popup.node.open) return
      selectDraft(data.account)
      if (!draft?.profile || !initial && data.legacy?.profile === draft.profile) tab = '账号与范围'
      else if (!initial && !draft.onboarded && draft.revision) tab = draft.sessionField ? '工作指引' : '领取与会话'
      popup.status.textContent = data.legacyProblem
      render()
    } catch (error) { popup.status.textContent = errorText('读取设置失败', error) }

    async function refreshAgents() {
      if (loadingAgents) return
      loadingAgents = true
      render()
      try { agents = await host.call<AgentCatalog>('list_agents', {}) }
      catch (error) { agents = { choices: [], error: errorText('读取 Antumi 智能体失败', error) } }
      finally { loadingAgents = false; if (popup.node.open) render() }
    }

    function agentSelect(account: Account) {
      const { prefs: pref, profile: named } = account
      const control = element('select')
      const choices = agents?.choices ?? []
      const available = choices.filter(({ issue }) => !issue)
      const missing = pref.agent && !choices.some(({ key }) => key === pref.agent)
      control.add(new Option('请选择智能体', ''))
      if (missing) control.add(new Option(`${pref.agent} · 已保存，当前不可核实`, pref.agent))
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
      if (named && !agentSeen.has(named) && !pref.agent && available.length === 1) {
        agentSeen.add(named)
        pref.agent = available[0]!.key
      }
      control.value = pref.agent
      control.onchange = () => { agentSeen.add(named); pref.agent = control.value }
      return control
    }

    function selectDraft(account: Account, replace = false) {
      baseline.set(account.profile, JSON.stringify(account))
      const previous = drafts.get(account.profile)
      draft = !replace && previous?.legacySource === account.legacySource && previous ? previous : structuredClone(account)
      drafts.set(account.profile, draft)
      accountInput = account.profile
    }
    function isDirty(account: Account, field?: 'session' | 'number') {
      const saved = baseline.get(account.profile)
      if (field !== 'session' || !saved) return saved !== JSON.stringify(account)
      return JSON.stringify({ ...account, prefs: { ...account.prefs, agent: (JSON.parse(saved) as Account).prefs.agent } }) !== saved
    }
    async function previewAccount(value: string) {
      if (!value.trim() || saving) return
      const mine = ++generation
      const previous = draft?.profile
      popup.status.textContent = '正在读取此账号的设置…'
      try {
        const next = await host.call<Settings>('settings', { profile: value, projects: false })
        if (mine !== generation || !popup.node.open) return
        data = { ...next, projects: data?.projects ?? [] }
        selectDraft(next.account)
        if (draft && !draft.onboarded) tab = !draft.revision || next.active !== draft.profile ? '项目目录' : draft.sessionField ? '工作指引' : '领取与会话'
        popup.status.textContent = previous === draft?.profile ? '' : '已打开此账号的设置草稿'
        render()
      } catch (error) { if (mine === generation) popup.status.textContent = errorText('读取失败', error) }
    }
    async function refreshDirectories() {
      if (!draft?.profile || refreshing.has(draft.profile) || saving) return
      const named = draft.profile
      refreshing.add(named)
      popup.status.textContent = '正在刷新清单和分组…'
      render()
      try {
        const result = await host.call<Account>('refresh_lists', { profile: named, legacySource: draft.legacySource ?? null })
        const current = drafts.get(named)
        if (current) {
          if (current.legacySource !== result.legacySource) throw new Error('旧配置预览已变化，请重新打开账号设置')
          const merged = mergeDraft(current, result)
          drafts.set(named, merged)
          baseline.set(named, JSON.stringify(result))
          if (draft?.profile === named) { draft = merged; popup.status.textContent = '已刷新清单和分组' }
        }
      } catch (error) { if (draft?.profile === named) popup.status.textContent = errorText('清单未刷新，保留当前目录与草稿', error) }
      finally { refreshing.delete(named); if (popup.node.open && draft?.profile === named) render() }
    }
    async function refreshProjects() {
      popup.status.textContent = '正在读取 Antumi 项目…'
      try {
        const updated = await host.call<Settings>('settings', draft?.profile ? { profile: draft.profile } : {})
        if (data) data.projects = updated.projects
        popup.status.textContent = '已刷新 Antumi 项目'
        render()
      } catch (error) { popup.status.textContent = errorText('读取项目失败', error) }
    }
    async function saveDraft() {
      if (!draft?.profile || saving || refreshing.has(draft.profile)) return
      saving = true
      popup.busy(true)
      save.disabled = true
      try {
        const before = draft
        const initial = !before.onboarded && (!before.revision || data?.active !== before.profile)
        const done = !initial && !before.onboarded && Boolean(before.sessionField) && tab === '工作指引'
        const saved = await host.call<Account>('save_settings', { draft: { ...before, ...(done ? { onboarded: true } : {}) } })
        selectDraft(saved, true)
        if (data) {
          data.active = saved.profile
          data.preferencesProblem = ''
          if (!data.profiles.includes(saved.profile)) data.profiles.push(saved.profile)
          if (data.legacy?.profile === saved.profile) data.legacy = null
        }
        switchTo(saved.profile)
        popup.status.textContent = '已保存设置'
        void refresh()
        if (initial && !saved.sessionField) { tab = '领取与会话'; void discoverSession(saved) }
        else if (initial) tab = '工作指引'
      } catch (error) { popup.status.textContent = errorText('保存失败', error) }
      finally { saving = false; popup.busy(false); render() }
    }
    function verify(text: string, onYes: () => Promise<void>) {
      const request = dialog('确认飞书写入')
      request.body.append(element('p', '', text))
      const yes = button('确认', () => {
        request.node.close()
        void onYes().catch((error: unknown) => { popup.status.textContent = errorText('飞书操作未确认', error) })
      }, 'primary')
      request.actions(yes)
      present(request)
    }
    async function discoverSession(current: Account) {
      if (current.profile !== data?.active || isDirty(current, 'session')) { popup.status.textContent = '请先保存此账号的设置'; return }
      const named = current.profile
      popup.status.textContent = '正在查找「Antumi 会话」字段…'
      try {
        const updated = await host.call<Account>('discover_session', { profile: named })
        if (!popup.node.open) return
        const present = drafts.get(named)
        if (present) {
          const merged = mergeDraft(present, updated)
          drafts.set(named, merged)
          baseline.set(named, JSON.stringify(updated))
          if (draft?.profile === named) draft = merged
        }
        if (draft?.profile !== named) return
        popup.status.textContent = updated.sessionField ? '已找到「Antumi 会话」字段' : '请为需要领取任务的清单准备「Antumi 会话」字段'
        if (updated.sessionField && !updated.onboarded) tab = '工作指引'
        render()
      } catch (error) { if (draft?.profile === named) popup.status.textContent = errorText('字段查找失败', error) }
    }
    function pathOptions(value?: string | null): [string, string][] {
      const projects = [...(data?.projects ?? [])]
      if (value && !projects.includes(value)) projects.unshift(value)
      return projects.map((path) => [path, path])
    }
    function render() {
      if (!draft || !data) return
      const current = draft
      links.forEach((control, index) => control.setAttribute('aria-pressed', String(tabs[index] === tab)))
      const parts: HTMLElement[] = []
      save.disabled = !current.profile || saving || refreshing.has(current.profile)
      if (!current.onboarded) {
        const first = !current.revision || data.active !== current.profile
        save.textContent = first ? '保存账号与目录' : current.sessionField && tab === '工作指引' ? '完成设置' : '保存设置'
        parts.push(element('p', 'sub', first ? '第 1 步 · 选择账号并匹配项目目录' : current.sessionField ? '第 3 步 · 选择工作指引' : '第 2 步 · 准备「Antumi 会话」字段'))
      } else save.textContent = '保存并使用此账号'
      if (data.preferencesProblem) parts.push(element('p', 'sub late', data.preferencesProblem))
      if (!current.profile && tab !== '账号与范围') {
        parts.push(element('p', 'sub', '请先在「账号与范围」填写飞书 CLI profile。'))
      } else if (tab === '项目目录') {
        const bar = element('div', 'filters')
        const reload = button(refreshing.has(current.profile) ? '刷新清单中…' : '刷新清单', () => void refreshDirectories())
        reload.disabled = refreshing.has(current.profile)
        bar.append(reload, button('刷新 Antumi 项目', () => void refreshProjects()))
        parts.push(bar)
        for (const list of current.lists) {
          const block = element('section', 'directory')
          const status = list.missing ? ' · 待核实' : list.hidden ? ' · 已隐藏' : !list.path ? ' · 未绑定' : ''
          block.append(element('h3', '', list.name + status), label('项目目录', select([['', '暂不绑定'], ...pathOptions(list.path)], list.path ?? '', (path) => { list.path = path || null; delete list.legacyFolder; render() })),
            label('隐藏清单', check(list.hidden, (value) => { list.hidden = value; render() })))
          for (const group of list.groups) {
            const chosen = group.path === undefined ? '' : group.path === null ? 'none' : group.path
            block.append(label(`${group.name}${group.missing ? ' · 待核实' : ''}`, select([['', '继承清单目录'], ['none', '暂不绑定'], ...pathOptions(group.path)], chosen, (value) => {
              if (value === '') delete group.path
              else group.path = value === 'none' ? null : value
            })))
          }
          parts.push(block)
        }
      } else if (tab === '账号与范围') {
        const accountRow = element('div', 'form')
        if (data.profiles.length) accountRow.append(label('已有账号', select([['', '选择账号'], ...data.profiles.map((value): [string, string] => [value, value])], current.profile, (value) => void previewAccount(value))))
        accountRow.append(label('飞书 CLI profile', input(accountInput, (value) => { accountInput = value }, '输入已登录的 profile 名称')), button('打开账号设置', () => void previewAccount(accountInput)))
        accountRow.append(element('p', 'sub', '选择已有账号，或输入已知的飞书 CLI profile 后打开账号设置。随后在「项目目录」刷新清单。目录来自 Antumi 已使用的项目。'))
        parts.push(accountRow)
        if (data.legacy?.profile === current.profile) {
          parts.push(element('p', 'sub', '0.3 配置预览。保存后沿用原账号、清单目录、关联字段、智能体和领取偏好。可在「领取与会话」切换此账号新建会话使用的智能体。'), element('p', 'sub', '请在下方选择需要继续跨项目显示的清单。'))
        }
        if (current.profile) {
          parts.push(label('截止时间时区', input(current.prefs.zone, (value) => { current.prefs.zone = value.trim() }, '留空跟随系统')))
          for (const list of current.lists) parts.push(label(`跨项目显示 · ${list.name}`, check(current.prefs.extra.includes(list.id), (value) => {
            current.prefs.extra = value ? [...new Set([...current.prefs.extra, list.id])] : current.prefs.extra.filter((id) => id !== list.id)
          })))
        }
      } else if (tab === '领取与会话') {
        const pref = current.prefs
        if (!agents && !loadingAgents) queueMicrotask(() => { if (popup.node.open && !agents && tab === '领取与会话') void refreshAgents() })
        parts.push(label('新会话使用', agentSelect(current)), button(loadingAgents ? '读取智能体…' : '刷新智能体', () => void refreshAgents(), 'bare'),
          element('p', 'sub', agents?.error || '使用 Antumi 提供的选项。保存后应用于此账号的新会话。已建或待核实的会话使用原配置。'),
          label('自动开工', check(pref.start, (value) => { pref.start = value })), label('会话名随任务进度更新', check(pref.prefix, (value) => { pref.prefix = value })),
          label('领取成功后发送通知', check(pref.notify, (value) => { pref.notify = value })),
          label('自动归档', select([['0', '关闭'], ['7', '7 天'], ['14', '14 天'], ['30', '30 天']], String(pref.archive), (value) => { pref.archive = Number(value) as typeof pref.archive })),
          label('最近完成范围', select([['7', '7 天'], ['30', '30 天'], ['90', '90 天']], String(pref.recent), (value) => { pref.recent = Number(value) as typeof pref.recent })))
        if (pref.archive && data.archiveProblem) parts.push(element('p', 'sub late', data.archiveProblem))
        parts.push(element('p', 'sub', current.sessionField ? '已找到「Antumi 会话」字段' : '尚未找到「Antumi 会话」字段'),
          button('查找会话字段', () => void discoverSession(current)))
        const allow = button('确认关联字段', () => {
          if (current.profile !== data?.active || isDirty(current, 'session')) { popup.status.textContent = '请先保存此账号的设置'; return }
          verify('把会话标题和 ID 写入「Antumi 会话」字段。有权查看该字段的人可见关联信息。', async () => {
            await host.call('confirm_session', { profile: current.profile, confirm: true })
            popup.status.textContent = '已确认会话关联字段'
          })
        })
        if (current.sessionField) parts.push(allow)
        parts.push(...current.lists.filter((list) => !list.hidden && !list.missing).map((list) => fieldButton(current, list, 'session')))
      } else if (tab === '工作指引') {
        const template = current.prefs.guide === guides.align ? 'align' : current.prefs.guide === guides.direct ? 'direct' : 'custom'
        const editor = textarea(current.prefs.guide, (text) => { current.prefs.guide = text })
        parts.push(label('全局指引模板', select([['direct', '直接开工'], ['align', '先对齐再开工'], ['custom', '自己写']], template, (value) => {
          current.prefs.guide = guides[value as keyof typeof guides]
          editor.value = current.prefs.guide
        })), label('全局工作指引', editor))
        for (const list of current.lists) {
          const block = element('section', 'directory')
          block.append(element('h3', '', list.name), label('继承全局指引', check(list.guide === undefined, (inherit) => {
            if (inherit) delete list.guide
            else list.guide = current.prefs.guide
            render()
          })))
          if (list.guide !== undefined) block.append(label('清单工作指引', textarea(list.guide, (text) => { list.guide = text })))
          parts.push(block)
        }
      } else {
        const pref = current.prefs
        for (const item of data.numberingProblems) parts.push(element('p', 'late', [item.task, item.reason].filter(Boolean).join(' ')))
        parts.push(label('启用清单编号', check(pref.numbering, (value) => { pref.numbering = value; render() })),
          label('跨清单时评论记录旧编号', check(pref.oldNumberComment, (value) => { pref.oldNumberComment = value })),
          label('定时补号', select([['0', '仅手动'], ['30', '每 30 分钟'], ['120', '每 2 小时'], ['1440', '每天']], String(pref.interval), (value) => { pref.interval = Number(value) as typeof pref.interval })))
        for (const list of current.lists.filter((item) => !item.hidden && !item.missing)) {
          parts.push(label(`${list.name} · 数字字段 GUID`, input(list.numberField, (value) => { list.numberField = value })))
          if (pref.numbering) parts.push(fieldButton(current, list, 'number'))
        }
        if (pref.numbering) parts.push(button('补号', () => {
          if (current.profile !== data?.active || isDirty(current)) { popup.status.textContent = '请先保存此账号的设置'; return }
          verify('为符合条件的待办补写已配置的飞书数字字段，并授权相同字段按当前设置定时补号。', async () => {
            const result = await host.call<{ written: number; errors: { task: string; reason: string }[] }>('number_tasks', { profile: current.profile, confirm: true })
            popup.status.textContent = `已补号 ${result.written} 条。${result.errors.map(({ task, reason }) => `${task} ${reason}`).join('。')}`
            void refresh()
          })
        }))
      }
      projectList.replaceChildren(...parts)
    }
    function fieldButton(current: Account, list: Directory, kind: 'session' | 'number') {
      const name = kind === 'session' ? 'Antumi 会话' : 'Antumi 编号'
      return button(`${list.name} · 准备${name}字段`, () => {
        if (current.profile !== data?.active || isDirty(current, kind)) { popup.status.textContent = '请先保存此账号的设置'; return }
        verify(`在飞书清单「${list.name}」核对或创建「${name}」字段。已有会话字段会加入此清单。`, async () => {
          const named = current.profile
          const requestIsCurrent = fieldRequests.begin(JSON.stringify([named, list.id, kind]))
          const before = list.numberField
          const result = await host.call<{ account?: Account; guid?: string }>('setup_field', { profile: named, list: list.id, kind, confirm: true })
          if (!requestIsCurrent() || !popup.node.open) return
          const latest = drafts.get(named)
          if (!latest) return
          if (kind === 'session' && result.account?.profile === named && result.account.revision >= latest.revision) {
            const merged = mergeDraft(latest, result.account)
            drafts.set(named, merged)
            baseline.set(named, JSON.stringify(result.account))
            if (draft?.profile === named) {
              draft = merged
              if (!merged.onboarded && tab === '领取与会话') tab = '工作指引'
            }
          } else if (result.guid) {
            const target = latest.lists.find((item) => item.id === list.id)
            if (target && target.numberField === before) target.numberField = result.guid
          }
          if (draft?.profile !== named) return
          popup.status.textContent = kind === 'session' ? '已准备会话字段' : '已准备编号字段，保存后生效'
          render()
        })
      })
    }
  }

  document.addEventListener('visibilitychange', () => {
    clearTimeout(debounce)
    if (document.visibilityState === 'visible') debounce = setTimeout(() => void refresh(), 250)
  })
  void refresh()
}

const root = document.getElementById('app')
if (root) connect().then((host) => start(host, root), (error: unknown) => { root.textContent = reason(error) })
