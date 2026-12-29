import { savedAccount, type Context } from './config.js'
import { boardSnapshot } from './reads.js'
import { serial, storage } from './storage.js'
import { syncInfo } from './sync.js'
import { viewScope } from './view-evidence.js'

// SDK 0.22 already negotiates host methods. Keep the optional extension local.
const method = 'ui.setPageBadge'
type Badge = number | 'error' | null
type BadgeHost = {
  has?(name: typeof method): boolean
  call(name: typeof method, params: { page: 'todos'; value: Badge }): Promise<unknown>
}

async function projection(context: Context): Promise<Badge> {
  const local = storage(context)
  const profile = local.get('v4:active')
  if (typeof profile !== 'string') return null
  const account = await savedAccount(context, profile)
  if (!account || account.legacySource) return null
  const signature = viewScope(context, account)
  const info = syncInfo(context, account)
  const board = info.error ? null : boardSnapshot(context, account, 'open')
  if (local.get('v4:active') !== profile || viewScope(context, account) !== signature) return null
  if (info.error) return 'error'
  // The open projection already excludes ignored/hidden rows and promotes
  // children. A progress-only board is not evidence of the total.
  if (!board?.syncedAt || board.partial || board.scope !== signature) return null
  return new Set(board.rows.filter(row => !row.completedAt).map(row => row.guid)).size || null
}

export async function pushPageBadge(context: Context, repairLate = true): Promise<void> {
  try {
    const host = context.host as unknown as BadgeHost
    if (!host.has?.(method)) return
    // Separate invocations run in separate processes. Resolve the active
    // projection inside the lock, never from a possibly late page/sync reply.
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(900)])
    await serial({ dataDir: context.dataDir, signal }, 'v4:todos-badge', async () => {
      const value = await projection(context)
      signal.throwIfAborted()
      let timer: NodeJS.Timeout | undefined
      let expired = false
      const sent = host.call(method, { page: 'todos', value }).then(async () => {
        // A stalled host must not hold the lock. If it finishes after a
        // newer change while this invocation is still alive, repair once.
        if (expired && repairLate && !context.signal.aborted && value !== await projection(context))
          await pushPageBadge(context, false)
      })
      try {
        await Promise.race([sent, new Promise<void>(resolve => {
          timer = setTimeout(() => { expired = true; resolve() }, 350)
        })])
      } finally { clearTimeout(timer) }
    })
  } catch { /* Badge delivery is optional. The next sync can republish it. */ }
}
