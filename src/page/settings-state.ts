import type { Account, ProfileCatalog } from '../row.js'

export function allowsProfileByName(catalog?: ProfileCatalog): boolean {
  return catalog?.available === false && catalog.reason === 'unsupported'
}

export function profileSelectionProblem(account: Account, catalog: ProfileCatalog | undefined, expected?: string): string {
  const identity = account.profileIdentity ?? expected
  if (!catalog?.available) {
    if (allowsProfileByName(catalog) && !identity) return ''
    return identity && allowsProfileByName(catalog)
      ? '当前 Antumi 不提供飞书档案发现，无法核对已绑定的档案身份。'
      : catalog?.problem || '正在核对档案来源。'
  }
  const entry = catalog.entries.find(({ profile }) => profile === account.profile)
  if (!entry || (identity && entry.identity !== identity)) return '档案身份或可用范围已变化，请重新核对档案。'
  if (entry.tokenStatus !== 'valid') return '登录状态不可用。请在受信环境核实登录后刷新选项。'
  return ''
}

export function acceptsFieldResult(request: Account, revision: number, current?: Account): boolean {
  return current === request && current.revision === revision
}
