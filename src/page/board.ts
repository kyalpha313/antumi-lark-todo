import type { Board, Row } from '../row.js'

// The page's logic without the DOM, so it is tested without a browser.
export type Section = { list: string; claimable: boolean; groups: { name: string | null; rows: Row[] }[] }

// Lists and groups in the configured order, empty ones left out, tasks in no group first.
export function sections({ lists, rows }: Board): Section[] {
  return lists.map((list) => ({
    list: list.name, claimable: list.claimable,
    groups: [null, ...list.groups].map((name) => ({ name, rows: rows.filter((row) => row.list === list.name && row.group === name) })).filter((group) => group.rows.length > 0)
  })).filter((section) => section.groups.length > 0)
}

const day = (at: number): string => new Date(at + 8 * 3600_000).toISOString().slice(0, 10)

export function when(row: Row, now: number): { text: string; late: boolean } {
  if (row.completedAt) return { text: `${day(row.completedAt)} 完成`, late: false }
  if (!row.due) return { text: '未定截止时间', late: false }
  const date = row.due.slice(0, 10)
  if (date < day(now)) return { text: `${row.due} 截止，已过期`, late: true }
  return { text: `${row.due} 截止${date === day(now) ? '，今天' : ''}`, late: false }
}

export const doneFrom = (state: unknown): boolean => typeof state === 'object' && state !== null && 'done' in state && state.done === true
