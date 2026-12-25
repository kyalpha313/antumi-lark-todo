// What the backend hands the page. Shared by both, so it imports nothing.
export type Row = {
  guid: string; title: string; url: string | null; due: string | null; completedAt: number | null
  list: string; group: string | null; stage: '待领取' | '进行中' | '待验收' | '已完成'
  // The Antumi conversation that holds it; gone when it is not in this Antumi any more.
  conversation: { id: string; title: string; waiting: boolean; gone: boolean } | null
}
// Lists in the order of the configuration; one without a project folder cannot be claimed from.
export type Board = { lists: { name: string; groups: string[]; claimable: boolean }[]; rows: Row[] }
export type Claimed = { conversation: string; title: string; problem: string | null }
