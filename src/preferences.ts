import { guides } from './guides.js'
import type { Preferences } from './row.js'

export const defaults = (): Preferences => ({
  agent: '', start: false, prefix: false, notify: false, archive: 0, recent: 30, extra: [], zone: '',
  numbering: false, interval: 0, oldNumberComment: false, guide: guides.align
})

export const archiveEnabled = (value: unknown): value is 7 | 14 | 30 => value === 7 || value === 14 || value === 30
export const periodicNumbering = (value: unknown): value is 30 | 120 | 1440 => value === 30 || value === 120 || value === 1440
const string = (value: unknown): value is string => typeof value === 'string'
const boolean = (value: unknown): value is boolean => typeof value === 'boolean'
const timeZone = (value: unknown): value is string => {
  if (!string(value)) return false
  if (!value) return true
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: value }); return true } catch { return false }
}

export function readPreferences(value: unknown): { prefs: Preferences; invalid: (keyof Preferences)[] } {
  const fallback = defaults()
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { prefs: fallback, invalid: Object.keys(fallback) as (keyof Preferences)[] }
  }
  const raw = value as Record<string, unknown>
  const invalid: (keyof Preferences)[] = []
  function read<K extends keyof Preferences>(key: K, accepts: (value: unknown) => value is Preferences[K]): Preferences[K] {
    if (!Object.hasOwn(raw, key)) return fallback[key]
    const item = raw[key]
    if (accepts(item)) return item
    invalid.push(key)
    return fallback[key]
  }
  return { invalid, prefs: {
    agent: read('agent', string), start: read('start', boolean), prefix: read('prefix', boolean), notify: read('notify', boolean),
    archive: read('archive', (item): item is Preferences['archive'] => item === 0 || archiveEnabled(item)),
    recent: read('recent', (item): item is Preferences['recent'] => item === 7 || item === 30 || item === 90),
    extra: read('extra', (item): item is string[] => Array.isArray(item) && item.every((id) => string(id) && id.trim().length > 0)),
    zone: read('zone', timeZone), numbering: read('numbering', boolean),
    interval: read('interval', (item): item is Preferences['interval'] => item === 0 || periodicNumbering(item)),
    oldNumberComment: read('oldNumberComment', boolean), guide: read('guide', string)
  } }
}
