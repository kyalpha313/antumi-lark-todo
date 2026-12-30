import { PluginError } from '@antumi/plugin-sdk'
import type { Lark } from './lark.js'
import { rateLimit } from './rate.js'

export class WindowEnd extends PluginError {
  constructor() { super('本轮读取已暂停') }
}

export function transient(error: unknown) {
  return /1470500|Failed to list tasklist|\b5\d\d\b|timeout|timed out|network|fetch failed|socket|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|offline|超时|网络|无法连接|未能连接|没有及时响应/i.test(String(error))
}

export function retryTime(error: unknown, failures: number) {
  const limit = rateLimit(error)
  const delay = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(5, failures) * (1 + Math.random() * 0.3))
  return limit?.retryAt ?? Date.now() + (limit?.waitMs ?? delay)
}

// Below the transport so retries, pagination and concurrent branches share a single allowance.
export function readWindow(run: Lark, maximum: number) {
  let count = 0
  let stage = 'list'
  let code = ''
  let failedStage = ''
  const start = Date.now()
  const read: Lark = async (args, signal) => {
    if (count >= maximum) throw new WindowEnd()
    count++
    stage = args.slice(0, 3).join(' ') === 'task tasklists list' ? 'catalog' :
      args[1] === 'sections' ? 'groups' : args[1] === 'tasklists' ? 'list' :
      args[1] === 'tasks' ? 'detail' : args[1] === 'subtasks' ? 'children' : 'fields'
    try { return await run(args, signal) } catch (e) {
      failedStage = stage
      code = rateLimit(e) ? '429' : String(e).match(/\b(?:1470500|[45]\d\d)\b/)?.[0] ?? (transient(e) ? 'transient' : 'other')
      throw e
    }
  }
  return { read, left: () => maximum - count, stats: () => ({ count, stage: failedStage || stage, code, elapsed: Date.now() - start }) }
}
