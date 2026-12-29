import type { Account, Board, Family, Mode, Row } from '../row.js'

export function sections({ lists, rows }: Board) {
  const placed = new Set<Row>()
  const sections = lists.flatMap((list) => {
    const entries = rows.filter((row) => row.location?.list === list.id)
    if (!entries.length) return []
    entries.forEach((row) => placed.add(row))
    const groups = [{ id: null, name: '' }, ...list.groups].map((group) => ({
      id: group.id, name: group.name, rows: entries.filter((row) => row.location?.group === group.id && row.groupKnown)
    })).filter((group) => group.rows.length)
    const unmatched = entries.filter((row) => !row.groupKnown || (row.location?.group && !list.groups.some((group) => group.id === row.location?.group)))
    if (unmatched.length) groups.push({ id: null, name: '分组待核实', rows: unmatched })
    return [{ id: list.id, name: list.name, groups }]
  })
  const unplaced = rows.filter((row) => !placed.has(row))
  if (unplaced.length) sections.push({ id: '', name: '无清单', groups: [{ id: null, name: '', rows: unplaced }] })
  return sections
}

const day = (at: number, zone: string): string => {
  const parts = new Intl.DateTimeFormat('en-CA', { ...(zone ? { timeZone: zone } : {}), year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at)
  return ['year', 'month', 'day'].map((part) => parts.find(({ type }) => part === type)?.value).join('-')
}

export function when(row: Row, now: number, zone = ''): { text: string; late: boolean } {
  if (row.completedAt) return { text: `${day(row.completedAt, zone)} 完成`, late: false }
  if (!row.due) return { text: '—', late: false }
  const date = row.due.slice(0, 10)
  const today = day(now, zone)
  return { text: `${row.due} 截止${date < today ? '，已逾期' : date === today ? '，今天' : ''}`, late: date < today }
}

export function viewFrom(state: unknown): Mode {
  if (typeof state !== 'object' || state === null) return 'open'
  if ('mode' in state && (state.mode === 'done' || state.mode === 'ignored')) return state.mode
  return 'done' in state && state.done === true ? 'done' : 'open'
}

export function mergeDraft(current: Account, server: Account): Account {
  if (current.profile !== server.profile) return server
  return {
    ...server, prefs: current.prefs,
    lists: server.lists.map((list) => {
      const draft = current.lists.find((item) => item.id === list.id)
      if (!draft) return list
      const { legacyFolder: _, guide: _guide, ...metadata } = list
      return { ...metadata, ...(draft.legacyFolder ? { legacyFolder: draft.legacyFolder } : {}), ...(draft.guide === undefined ? {} : { guide: draft.guide }), path: draft.path, hidden: draft.hidden, numberField: draft.numberField,
        groups: list.groups.map((group) => {
          const old = draft.groups.find((item) => item.id === group.id)
          if (!old) return group
          const { path: _, ...rest } = group
          return old.path === undefined ? rest : { ...rest, path: old.path }
        }) }
    })
  }
}

export function openableTaskUrl(value: string | null): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch { return null }
}

export function rowFeedback(row: Row, pending?: Row['claimFeedback']): Row['claimFeedback'] {
  if (row.ignored) return
  const current = row.claimFeedback
  if ((pending?.version ?? 0) < (row.claimVersion ?? 0) || (current?.version ?? 0) > (pending?.version ?? 0)) return current
  if ((pending?.version ?? 0) > (row.claimVersion ?? 0)) return pending
  if ((current?.sequence ?? 0) > (pending?.sequence ?? 0)) return current
  if (current?.cleanup && current.attempt !== pending?.attempt) return current
  if (row.claimOwner && (pending?.conversation !== row.claimOwner || !['linked', 'conflict'].includes(pending.kind))) return current
  return pending ?? current
}

export function requestVersions() {
  let version = 0
  const current = new Map<string, number>()
  return {
    begin(key: string) {
      const id = ++version
      current.set(key, id)
      return () => current.get(key) === id
    },
    invalidate() { current.clear() }
  }
}

// Completed and ignored boards remain flat on the wire for older clients.
// Only an explicit batch root joins two ignored records. Shared old undo IDs
// alone say nothing about their relationship.
export function groupedRows(rows: Row[], mode: Mode, families: Map<string, Family>) {
  families.clear()
  if (mode === 'open') return rows
  const byId = new Map(rows.map(row => [row.guid, row]))
  return rows.filter(row => {
    let parent = row.parent
    if (mode === 'ignored') {
      const root = row.ignoreRoot && byId.get(row.ignoreRoot)
      if (!root || root === row || !row.ignoreUndo || root.ignoreUndo !== row.ignoreUndo) return true
      if (!parent || byId.get(parent)?.ignoreUndo !== row.ignoreUndo) parent = root.guid
    }
    if (!parent || !byId.has(parent) || parent === row.guid) return true
    const branch = families.get(parent) ?? { rows: [] as Row[], total: 0, done: 0, complete: true }
    branch.rows.push(row)
    branch.total++
    if (row.completedAt) branch.done++
    families.set(parent, branch)
    return false
  })
}

// A promoted item can carry an authorized ignored root. Never resolve a
// missing parent through a guessed GUID, even if several rows share it.
export function readerGroups(visible: Row[]) {
  const roots = new Map<string, Row>()
  const families = new Map<string, Family>()
  for (const item of visible) {
    const parent = item.parentContext
    if (!parent) { roots.set(item.guid, item); continue }
    if (!roots.has(parent.guid)) roots.set(parent.guid, {
      ...parent, where: [parent.location], groupKnown: true, ignored: true, parent: null, children: 0,
      stage: '待核实', due: null, completedAt: null, verified: false, pending: false, number: null, conversation: null
    })
    const family = families.get(parent.guid) ?? { rows: [] as Row[], complete: true, done: 0, total: 0 }
    family.rows.push(item)
    family.total++
    families.set(parent.guid, family)
  }
  return { roots: [...roots.values()], families }
}

export function inboxDate(row: Row, now: number, zone = '') {
  const date = when(row, now, zone)
  if (!row.due || row.completedAt) return date
  const today = day(now, zone)
  const due = row.due.slice(0, 10)
  const time = row.due.slice(10)
  if (date.late) return { text: '已逾期 ' + Math.round((Date.parse(today) - Date.parse(due)) / 86400000) + ' 天', late: true }
  if (due === today) return { text: '今天' + time + '截止', late: false }
  const [year, month, dayOfMonth] = due.split('-')
  return { text: (today.startsWith(year!) ? '' : year + ' 年 ') + Number(month) + ' 月 ' + Number(dayOfMonth) + ' 日' + time, late: false }
}
