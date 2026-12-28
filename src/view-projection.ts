import type { Directory, Membership, Row } from './row.js'
import { attribute, holder, type Task } from './todos.js'

export const problemText = (error: unknown): string => error instanceof Error ? error.message : String(error)

export function sessionEvidence(task: Task, field: string): string | null | undefined {
  const value = attribute(task, field)?.text_value
  if (value === '' || (value === null && task.exact)) return null
  return typeof value === 'string' && holder(value) ? value : undefined
}

export function needsDetail(task: Task, field: string): boolean {
  return !task.titleKnown || !task.urlKnown || !task.completionKnown ||
    (task.where.length > 0 && !task.groupKnown) || Boolean(field && sessionEvidence(task, field) === undefined)
}

export function matchesDetailVersion(summary: Task, detail: Task, field: string): boolean {
  if (!summary.version || summary.version !== detail.version || needsDetail(detail, field) ||
      !detail.membershipsKnown || !detail.parentKnown) return false
  const session = sessionEvidence(summary, field)
  return (session === undefined || session === sessionEvidence(detail, field)) &&
    (!summary.titleKnown || summary.title === detail.title) &&
    (!summary.urlKnown || summary.url === detail.url) &&
    (!summary.completionKnown || summary.completedAt === detail.completedAt) &&
    (!summary.parentKnown || summary.parent === detail.parent) &&
    (summary.children === null || summary.children === detail.children) &&
    (!summary.membershipsKnown || summary.where.length === detail.where.length) &&
    summary.where.every(({ list, group }) => detail.where.some((at) =>
      at.list === list && (!summary.knownGroups.includes(list) || at.group === group)))
}

export function mergeDetail(summary: Task, detail: Task): Task {
  const where = detail.membershipsKnown || detail.where.length ? detail.where : summary.where
  const knownGroups = detail.membershipsKnown || detail.where.length ? detail.knownGroups : []
  return { ...detail, where, knownGroups, groupKnown: where.length ? knownGroups.length === where.length : detail.groupKnown,
    ...(detail.titleKnown ? {} : { title: summary.title, titleKnown: summary.titleKnown }),
    ...(detail.completionKnown ? {} : { completedAt: summary.completedAt }),
    children: detail.children ?? summary.children,
    parent: detail.parentKnown ? detail.parent : summary.parent }
}

export function visibleLocation(task: Task, lists: Directory[], parents?: Map<string, Task>): { at: Membership | null; known: boolean } {
  const visited = new Set([task.guid])
  while (!task.where.length && task.parent && !visited.has(task.parent)) {
    const parent = parents?.get(task.parent)
    if (!parent) break
    visited.add(task.parent)
    task = parent
  }
  const locations = task.where.filter((at) => lists.some((list) => list.id === at.list && !list.hidden && !list.missing))
    .sort((a, b) => a.list.localeCompare(b.list))
  const at = locations[0]
  if (!at) return { at: null, known: task.groupKnown && !task.where.length }
  const list = lists.find(({ id }) => id === at.list)!
  const group = list.groups.find(({ id, missing }) => id === at.group && !missing)
  return {
    at: group?.default ? { ...at, group: null } : at,
    known: task.knownGroups.includes(at.list) && (!at.group || Boolean(group))
  }
}

export const accessibleInView = (task: Task, lists: Directory[]) =>
  !task.where.length || task.where.some((at) => lists.some((list) => list.id === at.list && !list.hidden && !list.missing))

export const rowStage = (task: Task, field: string, sessionStage: Row['stage']): Row['stage'] =>
  task.completedAt ? '已完成' : !task.completionKnown || sessionEvidence(task, field) === undefined ? '待核实' : sessionStage
