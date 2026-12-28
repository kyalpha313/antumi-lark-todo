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

// A continuation contains fresh rows plus summaries that haven't reached their
// detail batch yet. Keep only matching, previously resolved rows until it ends.
export function duringRefresh(previous: Board | undefined, next: Board): Board {
  if (!next.nextBatch || next.stale || next.warning || !previous?.scope ||
      previous.scope !== next.scope || previous.profile !== next.profile) return next
  const byId = new Map(previous.rows.map(row => [row.guid, row]))
  const rows = next.rows.map(row => {
    const prior = byId.get(row.guid)
    if (row.stage !== '待核实' || row.pending || row.claimFeedback || row.conversation || row.statusReason ||
        !prior?.verified || prior.pending || prior.ignored || prior.claimFeedback ||
        prior.claimVersion !== row.claimVersion || prior.parent !== row.parent ||
        prior.location?.list !== row.location?.list || prior.completedAt !== row.completedAt ||
        (row.groupKnown && row.location?.group !== prior.location?.group)) return row
    return prior
  })
  return { ...next, rows }
}
