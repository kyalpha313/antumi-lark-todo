import { describe, expect, it } from 'vitest'
import { reason } from './lark.js'
import { config, setup, T } from './test-setup.js'
import { folderOf } from './todos.js'

describe('stages', () => {
  it('goes from claiming to finishing, in Feishu and in the name', async () => {
    const { task, names, call } = setup()
    await call('claim_todo', { task: T })
    await call('submit_todo', { task: `https://x.test/todo?guid=${T}`, summary: '成果在 a.md' })
    await call('claim_todo', { task: T })
    await call('submit_todo', { task: T, summary: '改好了' })
    await call('finish_todo', { task: T })
    expect(names).toEqual(['[进行中] 整理规则', '[待验收] 整理规则', '[进行中] 整理规则', '[待验收] 整理规则', '[已完成] 整理规则'])
    expect(task).toMatchObject({ session: '[已完成] 整理规则｜c1', done: true, comments: ['成果在 a.md', '改好了'] })
  })
  it('gives a task back', async () => {
    const { task, names, call } = setup({ session: '旧名｜c1' })
    await call('release_todo', { task: T })
    expect([task.session, names]).toEqual(['', ['整理规则']])
  })
  it.each(['claim_todo', 'finish_todo', 'release_todo'])('%s leaves a task another conversation holds alone', async (tool) => {
    const { task, names, call } = setup({ session: '[进行中] 整理规则｜c2' })
    await expect(call(tool, { task: T })).rejects.toThrow('已被别的会话领取')
    expect([task.session, task.done, names]).toEqual(['[进行中] 整理规则｜c2', false, []])
  })
  it('needs a claim and a summary before review', async () => {
    await expect(setup().call('submit_todo', { task: T, summary: 'x' })).rejects.toThrow('先领取')
    await expect(setup({ session: 'x｜c1' }).call('submit_todo', { task: T })).rejects.toThrow('缺少 summary')
  })
  it('finishes again only to repair the name', async () => {
    const { calls, names, call } = setup({ session: 'x｜c1', done: true })
    await call('finish_todo', { task: T })
    expect([names, calls.length]).toEqual([['[已完成] 整理规则'], 1])
    await expect(call('claim_todo', { task: T })).rejects.toThrow('已经完成')
  })
  it('says so when Feishu changed but the name did not', async () => {
    expect(await setup({ refuse: true }).call('claim_todo', { task: T })).toContain('飞书已更新，但会话改名失败：会话正忙')
  })
  it('refuses what is not a task, or is in none of the lists', async () => {
    await expect(setup().call('claim_todo', { task: 'x' })).rejects.toThrow('GUID')
    await expect(setup({ lists: [] }).call('claim_todo', { task: T })).rejects.toThrow('不在配置的清单里')
  })
})

describe('reading and moving', () => {
  it('lists every page of the project’s list and the inbox, as the configured user', async () => {
    const { calls, call } = setup({ lists: ['L2'] })
    expect(JSON.parse(await call('list_todos')).tasks).toMatchObject([{ guid: T, due: '2026-12-28', where: [{ list: '其他任务' }] }])
    expect(calls.filter((args) => args[1] === 'tasklists')).toHaveLength(3)
    expect(calls.every((args) => args.slice(-4).join(' ') === '--profile work --as user')).toBe(true)
  })
  it('says when the project has no list, and when there is no project', async () => {
    expect(JSON.parse(await setup({ projects: ['/work/other'] }).call('list_todos')).note).toContain('没有对应的清单')
    await expect(setup({ projects: [] }).call('list_todos')).rejects.toThrow('没有选项目')
  })
  it('reads the text and the comments', async () => {
    const { call } = setup()
    await call('comment_todo', { task: T, text: '受阻' })
    expect(JSON.parse(await call('read_todo', { task: T }))).toMatchObject({ description: 'a\nb', comments: ['受阻'] })
  })
  it('moves to one list, and names the choices when it cannot', async () => {
    const { task, call } = setup({ lists: ['L2'] })
    await call('move_todo', { task: T, list: 'CMDB', group: '日常运营' })
    expect(task.lists).toEqual(['L1'])
    await expect(call('move_todo', { task: T, list: 'CMDB', group: '没有' })).rejects.toThrow('日常运营')
    await expect(call('move_todo', { task: T, list: '没有' })).rejects.toThrow('CMDB、其他任务')
  })
  it('finds the innermost folder with a list', () => {
    expect([folderOf('/a/cmdb', config), folderOf('/a/cmdb/x/y', config), folderOf('/a/b', config)]).toEqual(['cmdb', 'cmdb', null])
  })
})

it('quotes only the message of a lark-cli error', () => {
  expect(reason('note\n{"ok":false,"error":{"message":"no permission","log_id":"1"}}')).toBe('no permission')
  expect(reason('plain failure')).toBe('plain failure')
})
