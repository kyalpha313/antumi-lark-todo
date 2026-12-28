import { mergeCatalog, scope, type Context } from './config.js'
import type { listBatch } from './list-batch.js'
import { problemText } from './view-projection.js'
import { isLimit } from './rate.js'
import type { Account, Directory } from './row.js'
import { storage } from './storage.js'
import { limited, type Task, type taskApi } from './todos.js'

export async function readCatalog(context: Context, account: Account, api: ReturnType<typeof taskApi>, tasks: Task[], refresh: boolean, batch?: ReturnType<typeof listBatch>) {
  const { lists, profile, revision, legacySource } = account
  const local = storage(context)
  const key = scope(profile) + 'read-groups:'
  type Live = Awaited<ReturnType<typeof api.groups>>
  type Entry = { revision: number; legacySource?: string; at: number; groups: Live }
  const groupIds = new Map<string, Set<string>>()
  for (const task of tasks) for (const { list, group } of task.where) if (group) {
    if (!groupIds.has(list)) groupIds.set(list, new Set())
    groupIds.get(list)!.add(group)
  }
  const problems: { message: string; retryAt?: number }[] = []
  const catalog = await limited(lists, async (list): Promise<Directory> => {
    if (list.hidden || list.missing) return list
    const entry = local.get(key + list.id) as Entry | undefined
    const previous = entry?.revision === revision && entry.legacySource === legacySource ? entry : undefined
    const known = previous ? previous.groups : list.groups.filter((group) => !group.missing)
    const missing = [...groupIds.get(list.id) ?? []].some((id) => !known.some((group) => group.id === id))
    let groups = previous?.groups
    const fetched = previous && batch?.groups.includes(list.id)
    if (!fetched && (refresh || missing && (!previous || Date.now() - previous.at >= 2500))) {
      if (batch && !batch.reserve()) return list
      try {
        const at = Date.now()
        groups = await api.groups(list.id)
        batch?.groups.push(list.id)
        const loaded = { revision, ...(legacySource ? { legacySource } : {}), at, groups }
        const newest = local.update(key + list.id, (value) => {
          const prior = value as Entry | undefined
          return prior && (prior.revision > revision || prior.revision === revision && prior.at > at)
            ? { revision: prior.revision, at: prior.at, groups: prior.groups, ...(prior.legacySource ? { legacySource: prior.legacySource } : {}) }
            : loaded
        }) as Entry
        if (newest.revision === revision && newest.legacySource === legacySource) groups = newest.groups
      } catch (error) {
        if (context.signal.aborted) throw error
        problems.push({ message: problemText(error), ...(isLimit(error) && error.retryAt ? { retryAt: error.retryAt } : {}) })
      }
    }
    return groups ? { ...list, groups: mergeCatalog(list.groups, groups, (group, old) => ({ ...old, ...group, missing: false })) } : list
  })
  return { lists: catalog, problem: problems.find(({ retryAt }) => retryAt) ?? problems[0] }
}
