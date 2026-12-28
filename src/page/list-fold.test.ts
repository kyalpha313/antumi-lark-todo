import { describe, expect, it } from 'vitest'
import type { Board, ClaimFeedback, Directory, Mode, Row } from '../row.js'
import { rowFeedback, viewFrom } from './board.js'
import { listFolds, listSections } from './list-fold.js'

const directory = (id: string): Directory => ({
  id, name: '同名清单', path: null, hidden: false, missing: false, numberField: '',
  groups: [{ id: 'group', name: '分组', missing: false }]
})
const row = (guid: string, location: Row['location'], extra: Partial<Row> = {}): Row => ({
  guid, location, title: guid, url: null, due: null, completedAt: null, where: [], parent: null, children: 0,
  stage: '待领取', verified: true, groupKnown: true, ignored: false, pending: false, number: null, conversation: null,
  ...extra
})
const parent = row('parent', { list: 'one', group: 'group' }, { children: 3 })
const other = row('other', { list: 'one', group: null })
const board: Board = {
  profile: 'alpha', lists: [directory('one'), directory('two')], recent: 30, zone: '',
  rows: [parent, other, row('unknown', { list: 'two', group: null }, { groupKnown: false })]
}
const limit = 32 * 1024
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
const profile = '工作档案'.repeat(5)
const taskKey = (index: number) => JSON.stringify([profile, `11111111-2222-4333-8444-${String(index).padStart(12, '0')}`])
const feedbackState = (message = '错'.repeat(400)) => ({
  mode: 'open' as Mode,
  claimFeedback: Array.from({ length: 24 }, (_, index): [string, ClaimFeedback] => [
    taskKey(index), { kind: 'failed', stage: '预览领取', message, version: 1 }
  ])
})
const reopen = (state: ReturnType<typeof feedbackState> & { collapsedLists?: string[] }) => {
  if (bytes(state) > limit) throw new Error('Page JSON exceeds 32768 bytes')
  return JSON.parse(JSON.stringify(state)) as typeof state
}

describe('清单折叠和计数', () => {
  it('按当前结果中的清单和分组统计顶层行，父项的子任务总数不参与', () => {
    const [first, second] = listSections(board, 'open')
    expect(first).toMatchObject({ count: 2, groups: [{ rows: [other] }, { rows: [parent] }] })
    expect(second).toMatchObject({ count: 1, groups: [{ name: '分组待核实' }] })
    expect(listSections({ ...board, rows: [other] }, 'open')).toMatchObject([{ count: 1 }])
  })

  it('完成及忽略视图分别使用自身的结果，保留可恢复的无归属忽略项', () => {
    const done = { ...board, rows: [{ ...parent, stage: '已完成' as const, completedAt: 1 }] }
    const ignored = { ...board, rows: [row('ignored', null, { ignored: true })] }
    expect(listSections(done, 'done')).toMatchObject([{ count: 1 }])
    expect(listSections(ignored, 'ignored')).toMatchObject([{ name: '已忽略', count: 1 }])
    expect(listSections(ignored, 'ignored')[0]?.key).not.toBe(listSections(ignored, 'open')[0]?.key)
  })

  it('部分结果保留已加载的行且没有总数，完整结果恢复计数', () => {
    expect(listSections({ ...board, partial: true }, 'open')).toMatchObject([{ count: null }, { count: null }])
    expect(listSections({ ...board, partial: false }, 'open')).toMatchObject([{ count: 2 }, { count: 1 }])
  })

  it('默认展开，按账号与 ID 恢复，同名及不同账号互不影响', () => {
    const [first, second] = listSections(board, 'open')
    const folds = listFolds(null)
    expect(folds.has(first!.key)).toBe(false)
    folds.toggle(first!.key)
    const current = { ...feedbackState('待核实'), mode: 'done' as const }
    const state = JSON.parse(JSON.stringify(folds.withState(current)))
    const reopened = listFolds(state)
    const renamed = { ...board, lists: [{ ...directory('one'), name: '更名后' }, directory('two')] }
    expect(state).toEqual({ ...current, collapsedLists: [first!.key] })
    expect(reopened.has(listSections(renamed, 'done')[0]!.key)).toBe(true)
    expect(reopened.has(second!.key)).toBe(false)
    expect(reopened.has(listSections({ ...board, profile: 'beta' }, 'open')[0]!.key)).toBe(false)
    reopened.toggle(first!.key)
    expect(listFolds(reopened.withState(current)).has(first!.key)).toBe(false)
  })

  it('按最终 UTF-8 JSON 字节计算临界值，刚好装下时原样保存', () => {
    const folds = listFolds({ collapsedLists: [null, 1, '旧清单'] })
    const newest = JSON.stringify([profile, '最近"\\📋'])
    folds.toggle(newest)
    const current = feedbackState('📋"\\'.repeat(100))
    const expected = { ...current, collapsedLists: [newest] }
    const message = current.claimFeedback[0]![1]
    message.message += 'a'.repeat(limit - bytes(expected))
    expect(bytes(expected)).toBe(limit)
    expect(reopen(folds.withState(current))).toEqual(expected)
    expect(reopen(listFolds(null).withState(current))).toEqual(current)
  })

  it.each([false, true])('已超限的 24 项回执可保存和重开（折叠=%s）', (collapsed) => {
    const current = feedbackState()
    expect(bytes(current)).toBe(33105)
    const folds = listFolds(null)
    const key = JSON.stringify([profile, '最近清单'])
    if (collapsed) folds.toggle(key)
    const saved = reopen(folds.withState(current))
    expect(saved.mode).toBe('open')
    expect(saved.claimFeedback).toHaveLength(24)
    expect(saved.claimFeedback.map(([id, { message: _message, ...note }]) => [id, note])).toEqual(
      current.claimFeedback.map(([id, { message: _message, ...note }]) => [id, note])
    )
    expect(saved.claimFeedback[0]![1].message).not.toBe(current.claimFeedback[0]![1].message)
    expect(bytes(current)).toBe(33105)
    expect(listFolds(saved).has(key)).toBe(collapsed)
  })

  it('回执本身可装下但折叠会溢出时，重开后仍保留领取恢复数据', () => {
    const current = feedbackState('🧪"\\'.repeat(100))
    const recovery = current.claimFeedback[0]![1]
    Object.assign(recovery, {
      kind: 'conflict', stage: '归属冲突', resume: true, cleanup: true, startRetry: true, chooseAgent: true,
      attempt: 'existing-attempt', conversation: 'existing-conversation', sequence: 2, retryAt: 123, terminal: true,
      title: '原会话标题📋'.repeat(150)
    })
    recovery.message += 'a'.repeat(limit - bytes(current))
    expect(bytes(current)).toBe(limit)
    expect(reopen(listFolds(null).withState(current))).toEqual(current)
    const previous = structuredClone(current)
    const folds = listFolds(null)
    const key = JSON.stringify([profile, '最近清单'])
    folds.toggle(key)
    const saved = reopen(folds.withState(current))
    const notes = new Map(saved.claimFeedback)
    const outcome = rowFeedback(row('task', null, { claimVersion: 1, claimOwner: 'existing-conversation' }), notes.get(taskKey(0)))
    expect(outcome).toMatchObject({
      kind: 'conflict', stage: '归属冲突', version: 1, sequence: 2, conversation: 'existing-conversation',
      attempt: 'existing-attempt', retryAt: 123, resume: true, cleanup: true, startRetry: true, chooseAgent: true, terminal: true
    })
    expect(saved.claimFeedback).toHaveLength(24)
    expect(current).toEqual(previous)
    expect(viewFrom(saved)).toBe('open')
    expect(listFolds(saved).has(key)).toBe(true)
  })

  it('回执键占满空间后保留最近可装下的完整键，跳过无法单独保存的项', () => {
    const current = feedbackState()
    const note = current.claimFeedback[0]![1]
    current.claimFeedback = [
      ['旧回执'.repeat(3000), note],
      ['新回执'.repeat(3000), note],
      ['最近但过长'.repeat(3000), note]
    ]
    const key = JSON.stringify([profile, '最近清单'])
    const folds = listFolds(null)
    folds.toggle(key)
    const saved = reopen(folds.withState(current))
    expect(saved.claimFeedback.map(([id]) => id)).toEqual([current.claimFeedback[1]![0]])
    expect(saved.claimFeedback[0]![1]).toMatchObject({ kind: 'failed', stage: '预览领取', version: 1 })
    expect(saved.collapsedLists).toEqual([key])
  })

  it('单个异常大的折叠键无法和任何回执共存时，保留回执及能装下的其他折叠键', () => {
    const current = feedbackState('可继续领取')
    const folds = listFolds(null)
    const usual = JSON.stringify([profile, '普通清单'])
    const huge = 'a'.repeat(limit - bytes({ mode: 'open', claimFeedback: [], collapsedLists: [''] }))
    folds.toggle(usual)
    folds.toggle(huge)
    expect(reopen(folds.withState(current))).toEqual({ ...current, collapsedLists: [usual] })
  })
})
