import { PluginError } from '@antumi/plugin-sdk'
import { profileName, type Context } from './config.js'
import { OperationGuardError, type OperationGuard } from './rate.js'
import type { Account, ProfileCatalog, ProfileMetadata } from './row.js'

// Only an authorized host metadata provider may implement this port.
export type ProfileReader = (signal: AbortSignal) => Promise<readonly ProfileMetadata[]>

export async function profileCatalog(context: Context, read?: ProfileReader): Promise<ProfileCatalog> {
  if (!read) return { available: false, reason: 'unsupported', entries: [], problem: '当前 Antumi 不提供飞书档案发现。可按名称添加已有档案，登录状态需自行核实。' }
  try {
    const entries: ProfileMetadata[] = []
    const seen = new Set<string>()
    for (const entry of await read(context.signal)) {
      const profile = profileName(entry.profile)
      if (seen.has(profile) || typeof entry.identity !== 'string' || !entry.identity.trim() || entry.identity.length > 256 ||
          typeof entry.label !== 'string' || typeof entry.active !== 'boolean' || !['valid', 'expired', 'missing', 'unknown'].includes(entry.tokenStatus)) {
        throw new Error('invalid profile metadata')
      }
      seen.add(profile)
      entries.push({ profile, identity: entry.identity, label: entry.label.trim() || profile, active: entry.active, tokenStatus: entry.tokenStatus })
    }
    return { available: true, entries, problem: '' }
  } catch {
    return { available: false, reason: 'failed', entries: [], problem: '飞书档案未能刷新。已选档案和草稿仍保留，请重试。' }
  }
}

export function profileByName(value: unknown, read?: ProfileReader): string {
  if (read) throw new PluginError('当前宿主提供档案发现，请在「连接」刷新并选择已有档案。')
  const name = profileName(value)
  if (/[\\/:]/.test(name) || name === '.' || name === '..') throw new PluginError('请输入已有的飞书档案名称')
  return name
}

export async function verifyProfileSelection(context: Context, account: Account, selected: unknown, read?: ProfileReader) {
  const bound = account.profileIdentity
  if (bound && selected !== undefined && selected !== bound)
    throw new PluginError('此档案的身份与已保存档案不一致，请在「连接」重新核对。')
  if (!read) {
    if (bound || selected !== undefined)
      throw new PluginError('当前 Antumi 不提供飞书档案发现，无法核对已选择的档案身份。')
    return undefined
  }
  const catalog = await profileCatalog(context, read)
  if (!catalog.available) throw new PluginError(catalog.problem)
  const current = catalog.entries.find((entry) => entry.profile === account.profile)
  if (!current) throw new PluginError('飞书档案身份或目录已变化。请在「连接」刷新后重新选择。')
  if (current.tokenStatus !== 'valid') throw new PluginError('飞书档案登录状态不可用。请在受信环境核实后刷新选项。')
  const expected = bound ?? selected
  if (typeof expected !== 'string' || !expected) throw new PluginError('请先在「连接」核对并选择飞书档案')
  if (current.identity !== expected) throw new PluginError('飞书档案身份或目录已变化。请在「连接」刷新后重新选择。')
  return current.identity
}

// Task operations use the saved binding. Accounts configured by name have no identity to recheck.
export function profileGuard(context: Context, account: Account, read?: ProfileReader, assertCurrent?: () => void): OperationGuard | undefined {
  if (!account.profileIdentity && !assertCurrent) return
  let failed: OperationGuardError | undefined
  return async (signal = context.signal) => {
    if (failed) throw failed
    try {
      signal.throwIfAborted()
      if (account.profileIdentity) {
        // Bound provider waits so one stalled identity check cannot take the whole schedule budget.
        const scoped = AbortSignal.any([signal, AbortSignal.timeout(2_000)])
        let onAbort: () => void = () => {}
        try {
          const timeout = new Promise<never>((_, reject) => {
            onAbort = () => reject(new PluginError('飞书档案核对超时，请刷新档案后重试。'))
            scoped.addEventListener('abort', onAbort, { once: true })
          })
          await Promise.race([verifyProfileSelection({ ...context, signal: scoped }, account, undefined, read), timeout])
        } finally { scoped.removeEventListener('abort', onAbort) }
      }
      if (failed) throw failed
      signal.throwIfAborted()
      assertCurrent?.()
    } catch (error) {
      failed ??= new OperationGuardError(error, true)
      throw failed
    }
  }
}
