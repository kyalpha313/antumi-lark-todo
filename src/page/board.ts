import type { Account, Board, Mode, Row } from '../row.js'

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
