export const LEGACY_SOURCE_CHANGED = '0.3 配置自上次预览后已变化或不可读取。请重新打开账号设置，核对后保存。'
export const WRITE_ACCESS = {
  legacy_import_required: {
    reason: 'legacy_import_required', message: '旧版设置尚未保存，当前只读。',
    next: '请打开飞书待办 → 设置 → 连接，核对后点击「确认导入并保存」，再在原会话重新发起操作。'
  },
  account_not_saved: {
    reason: 'account_not_saved', message: '这个账号尚未保存，当前只读。',
    next: '请在飞书待办 → 设置 → 连接打开此账号并保存，随后重新发起操作。'
  },
  settings_changed: {
    reason: 'settings_changed', message: '此账号的设置已在其他窗口更新。',
    next: '请在飞书待办重新载入并核对最新设置，再决定是否重新发起原操作。'
  }
} as const

export type WriteAccess = typeof WRITE_ACCESS[keyof typeof WRITE_ACCESS]
export const accessMessage = ({ message, next }: WriteAccess) => message + next

export const authFailure = (error: unknown) => {
  const message = String(error)
  if (/(?:^|HTTP\s+|status(?:\s+code)?\s*[:=]?\s*|[：:]\s*)403\b/i.test(message)) return false
  return /(?:^|HTTP\s+|status(?:\s+code)?\s*[:=]?\s*|[：:]\s*)401\b|\b9999166[348]\b|access[ _-]?token.*(?:invalid|expired)|(?:invalid|expired).*access[ _-]?token|unauthori[sz]ed|登录.*(?:失效|过期)|请重新登录|身份或目录已变化|登录状态不可用/i.test(message)
}
