import { scope, type Context } from './config.js'
import type { Account } from './row.js'
import { storage } from './storage.js'
import { attribute, type Task } from './todos.js'

export const generationKey = (profile: string) => scope(profile) + 'view-generation'
const DETAIL_TTL = 10 * 60_000
const DETAIL_LIMIT = 512

export function invalidateViews(context: Context, profile: string, localOnly = false): void {
  if (!localOnly) storage(context).update(scope(profile) + 'detail-generation', value => Number(value ?? 0) + 1)
  storage(context).update(generationKey(profile), (value) => Number(value ?? 0) + 1)
}

export function viewScope(context: Context, account: Account, visibilityOnly = false): string {
  const generation = visibilityOnly ? null : Number(storage(context).get(generationKey(account.profile)) ?? 0)
  return JSON.stringify([3, account.profile, account.revision, account.legacySource, account.sessionField, account.prefs.recent, account.prefs.zone, generation, ...(account.profileIdentity ? [account.profileIdentity] : [])])
}

function displayEvidence(task: Task, account: Account) {
  const { guid, version, exact, detail, where, knownGroups, membershipsKnown, groupKnown, hasFields, fieldsReported,
    completionKnown, titleKnown, title, completedAt, url, urlKnown, parent, parentKnown, children } = task
  const timestamp = Number(task.due?.timestamp)
  const due = Number.isFinite(timestamp) ? { timestamp, is_all_day: task.due?.is_all_day === true } : null
  const session = attribute(task, account.sessionField)
  const value = session?.text_value
  const fields: Task['fields'] = []
  if (account.sessionField && (typeof value === 'string' || value === null)) fields.push({ guid: account.sessionField, text_value: value })
  if (account.prefs.numbering === true) {
    const ids = new Set(account.lists.filter((list) => !list.hidden && !list.missing && (!where.length || where.some(({ list: id }) => id === list.id))).map(({ numberField }) => numberField))
    for (const id of ids) {
      const number = Number(attribute(task, id)?.number_value)
      if (id && Number.isSafeInteger(number) && number > 0) fields.push({ guid: id, number_value: number })
    }
  }
  // Dropping a malformed field from the compact cache must never turn it into an unset value.
  const validFieldSource = task.validFieldSource && (!session || typeof value === 'string' || value === null)
  return { assigneesKnown: task.assigneesKnown, validFieldSource, guid, version, exact, detail, where,
    knownGroups, membershipsKnown, groupKnown, hasFields, fieldsReported,
    completionKnown, titleKnown, title, completedAt, url, urlKnown, parent, parentKnown, children, due, fields }
}

export function viewEvidence(context: Context, account: Account) {
  const local = storage(context)
  const namespace = scope(account.profile)
  const signature = viewScope(context, account)
  // Local ignore/restore changes board membership only, never the remote detail.
  const detailScope = JSON.stringify([account.profile, account.revision, account.legacySource, account.sessionField,
    account.profileIdentity, account.prefs.zone, account.prefs.recent, Number(local.get(namespace + 'detail-generation') ?? 0)])
  type Sample = { scope: string; at: number; order: number; task: ReturnType<typeof displayEvidence> }
  const prefix = namespace + 'view-detail:'
  const permissions = namespace + 'view-field:'
  const retention = (at: number) => ({ prefix, since: at - DETAIL_TTL, limit: DETAIL_LIMIT })
  return {
    // A newer detail can overlay an older board without making a network request.
    // Its display permission applies only to that exact read, list and view.
    noteField(list: string, order: number) {
      const at = Date.now()
      local.update(permissions + order + ':' + list, () => ({ scope: signature, at, order }),
        { ...retention(at), prefix: permissions })
    },
    sawField(list: string, order: number) {
      const proof = local.get(permissions + order + ':' + list) as { scope: string } | undefined
      return proof?.scope === signature
    },
    begin() {
      return Number(local.update(namespace + 'view-order', (value) => Number(value ?? 0) + 1, retention(Date.now())))
    },
    get(guid: string): { order: number; task: Task } | undefined {
      const item = local.get(prefix + guid) as Sample | undefined
      if (item?.scope !== detailScope || !item.at || Date.now() - item.at >= DETAIL_TTL) return
      return { order: item.order, task: { ...item.task, description: '', descriptionKnown: false, assignees: [] } }
    },
    remember(task: Task, order: number) {
      const at = Date.now()
      local.update(prefix + task.guid, (value) => {
        const previous = value as Sample | undefined
        if (previous && previous.order >= order && previous.at >= at - DETAIL_TTL) return previous
        return { scope: detailScope, order, at, task: displayEvidence(task, account) }
      }, retention(at))
    }
  }
}
