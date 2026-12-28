import type { Board, Mode, Row } from '../row.js'

export function visibleRows(board: Board, mode: Mode, details: ReadonlyMap<string, Row>): Row[] {
  const visible = new Set(board.lists.filter((list) => !list.hidden && !list.missing).map(({ id }) => id))
  return board.rows.flatMap((item): Row[] => {
    const row = currentRow(item, details)
    if (row.ignored || row === item) return [item]
    if (mode === 'open' && row.completedAt || mode === 'done' && !row.completedAt) return []
    const where = row.where.filter(({ list }) => visible.has(list))
    if (!where.length && row.where.length) return []
    if (!row.location || visible.has(row.location.list)) return [{ ...row, where }]
    if (!where[0]) return []
    return [{ ...row, where, location: where[0], groupKnown: false }]
  })
}

export function currentRow(row: Row, details: ReadonlyMap<string, Row>): Row {
  const detail = details.get(row.guid)
  return !row.ignored && detail && (detail.observed ?? 0) >= (row.observed ?? 0) ? detail : row
}

export function needsFamilyRefresh(previous: Board | null | undefined, completed: Board): boolean {
  return !completed.stale && completed.familyRevision !== undefined && previous?.familyRevision !== completed.familyRevision
}

export function familyRequests<T>() {
  const active = new Map<string, { revision: number | undefined; pending: Promise<void> }>()
  const inFlight = (guid: string, revision: number | undefined) => {
    const request = active.get(guid)
    return request && request.revision === revision ? request.pending : undefined
  }
  return {
    clear: () => active.clear(),
    inFlight,
    load(guid: string, revision: number | undefined, current: () => boolean, load: () => Promise<T>,
      resolved: (value: T) => void, failed: (error: unknown) => void) {
      const existing = inFlight(guid, revision)
      if (existing) return existing
      const applies = () => active.get(guid) === request && current()
      const pending = Promise.resolve().then(load).then((value) => {
        if (applies()) resolved(value)
      }).catch((error: unknown) => {
        if (applies()) failed(error)
      }).finally(() => {
        if (active.get(guid) === request) active.delete(guid)
      })
      const request = { revision, pending }
      active.set(guid, request)
      return pending
    }
  }
}
