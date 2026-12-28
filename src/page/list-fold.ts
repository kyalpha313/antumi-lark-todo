import type { Board, ClaimFeedback, Mode } from '../row.js'
import { sections } from './board.js'

export function listSections(board: Board, mode: Mode) {
  return sections(board).map((section) => {
    // Ignored entries without a location are their own bucket, separate from unlisted tasks.
    const ignored = mode === 'ignored' && section.id === ''
    return {
      ...section,
      key: JSON.stringify([board.profile, ignored ? null : section.id]),
      name: ignored ? '已忽略' : section.name,
      // Only rows rendered directly in the groups count. Expanded families are separate.
      count: board.partial === true ? null : section.groups.reduce((total, group) => total + group.rows.length, 0)
    }
  })
}

const MAX_PAGE_STATE_BYTES = 32 * 1024 // SDK PageHost.setState JSON limit.
const encoder = new TextEncoder()
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length

type FeedbackEntry = [string, ClaimFeedback]
type PageState = { mode: Mode; claimFeedback: FeedbackEntry[]; collapsedLists?: string[] }

function shorten(text: string) {
  const chars = [...text]
  return chars.length <= 120 ? text : chars.slice(0, 119).join('') + '…'
}

function shortenDisplay(note: ClaimFeedback): ClaimFeedback {
  return { ...note, message: shorten(note.message), ...(note.title === undefined ? {} : { title: shorten(note.title) }) }
}

function omitDisplay({ title: _, ...note }: ClaimFeedback): ClaimFeedback {
  return { ...note, message: '' }
}

function fitFeedback(feedback: FeedbackEntry[], budget: number): FeedbackEntry[] {
  let size = bytes(feedback)
  if (size <= budget) return feedback
  const entries = [...feedback]
  // Shorten the oldest display text first, then omit display text before dropping any receipts.
  for (const simplify of [shortenDisplay, omitDisplay]) {
    for (const [index, entry] of entries.entries()) {
      const [key, note] = entry
      const shortened: FeedbackEntry = [key, simplify(note)]
      const saving = bytes(entry) - bytes(shortened)
      if (saving <= 0) continue
      size -= saving
      entries[index] = shortened
      if (size <= budget) return entries
    }
  }
  const kept: FeedbackEntry[] = []
  let remaining = budget - 2 // The array brackets.
  for (const entry of entries.reverse()) {
    const cost = bytes(entry) + (kept.length ? 1 : 0)
    if (cost > remaining) continue
    kept.push(entry)
    remaining -= cost
  }
  return kept.reverse()
}

export function listFolds(state: unknown) {
  const saved = state && typeof state === 'object' && 'collapsedLists' in state ? state.collapsedLists : null
  const collapsed = new Set<string>(Array.isArray(saved) ? saved.filter((key) => typeof key === 'string') : [])
  return {
    has(key: string) { return collapsed.has(key) },
    toggle(key: string) {
      if (!collapsed.delete(key)) collapsed.add(key)
    },
    withState({ mode, claimFeedback }: Omit<PageState, 'collapsedLists'>): PageState {
      const newestFolds = [...collapsed].reverse()
      const empty: PageState = { mode, claimFeedback: [] }
      const latest = newestFolds.find((key) => bytes({ ...empty, collapsedLists: [key] }) <= MAX_PAGE_STATE_BYTES)
      const reserved = latest === undefined ? empty : { ...empty, collapsedLists: [latest] }
      // Replace the empty feedback array with the saved array within the same JSON budget.
      const budget = MAX_PAGE_STATE_BYTES - bytes(reserved) + 2
      let feedback = fitFeedback(claimFeedback, budget)
      if (!feedback.length && claimFeedback.length && latest !== undefined) {
        // An exceptionally large fold key must not crowd out all otherwise savable receipts.
        feedback = fitFeedback(claimFeedback, MAX_PAGE_STATE_BYTES - bytes(empty) + 2)
      }
      const next: PageState = { mode, claimFeedback: feedback }
      const collapsedLists: string[] = []
      let remaining = MAX_PAGE_STATE_BYTES - bytes({ ...next, collapsedLists })
      for (const key of newestFolds) {
        const size = bytes(key) + (collapsedLists.length ? 1 : 0)
        if (size > remaining) continue
        remaining -= size
        collapsedLists.push(key)
      }
      if (collapsedLists.length) next.collapsedLists = collapsedLists.reverse()
      return next
    }
  }
}
