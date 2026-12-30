import type { WriteAccess } from './access.js'

export type Directory = {
  id: string; name: string; path: string | null; legacyFolder?: string; hidden: boolean; missing: boolean
  groups: Group[]; numberField: string; guide?: string
}
export type Group = { id: string; name: string; missing: boolean; path?: string | null; default?: boolean }
export type Preferences = {
  agent: string; start: boolean; prefix: boolean; notify: boolean
  archive: 0 | 7 | 14 | 30; recent: 7 | 30 | 90; extra: string[]; zone: string
  numbering: boolean; interval: 0 | 30 | 120 | 1440; oldNumberComment: boolean; guide: string
}
export type Account = { profile: string; profileIdentity?: string; sessionField: string; prefs: Preferences; lists: Directory[]; revision: number; legacy?: true; legacySource?: string; onboarded?: true }
export type ProfileMetadata = { profile: string; identity: string; label: string; active: boolean; tokenStatus: 'valid' | 'expired' | 'missing' | 'unknown' }
export type ProfileCatalog =
  | { available: true; entries: ProfileMetadata[]; problem: '' }
  | { available: false; entries: ProfileMetadata[]; problem: string; reason: 'unsupported' | 'failed' }
export type NumberFieldChoice = { id: string; name: string }
export type Membership = { list: string; group: string | null }
export type Mode = 'open' | 'done' | 'ignored'
export type ClaimFeedback = {
  kind: 'failed' | 'unknown' | 'linked' | 'conflict'
  stage: string; message: string; retryAt?: number
  conversation?: string; title?: string; startRetry?: boolean; resume?: boolean
  version?: number; sequence?: number; attempt?: string; cleanup?: boolean; chooseAgent?: boolean; terminal?: boolean
}
export type Row = {
  parentContext?: { guid: string; title: string; url: string | null; location: Membership }
  ignoreRoot?: string; ignoreUndo?: string; parentIgnored?: boolean; version?: string | null
  statusReason?: string
  statusDelayed?: boolean
  prepareField?: boolean
  ignoreOnly?: boolean
  release?: { holder: string; version: string }
  guid: string; title: string; url: string | null; due: string | null; completedAt: number | null
  where: Membership[]; location: Membership | null; parent: string | null; children: number | null
  observed?: number
  claimVersion?: number; claimOwner?: string | null; claimExact?: boolean; titleNotice?: string
  stage: '待核实' | '待领取' | '进行中' | '待验收' | '已完成'; verified: boolean; groupKnown: boolean; ignored: boolean; pending: boolean; startRetry?: boolean; claimFeedback?: ClaimFeedback; number: number | null
  conversation: { id: string; title: string; waiting: boolean; gone: boolean } | null
}
export type SyncInfo = { canRefresh?: boolean; pending: boolean; error: boolean; failures: number; paused?: boolean; retryAt?: number; message?: string }
export type Board = { dataVersion?: string; sync?: SyncInfo; nextBatch?: string; profile: string; lists: Directory[]; rows: Row[]; recent: number; zone: string; writeAccess?: WriteAccess; partial?: boolean; familyRevision?: number; syncedAt?: number; scope?: string; visibility?: string; warning?: { message: string; retryAt?: number }; stale?: { message: string; retryAt?: number } }
export type BoardReply = Board | { profile: string; writeAccess?: WriteAccess; loadError: string }
export type Family = { rows: Row[]; total: number; done: number; complete: boolean }
export type AgentChoice = {
  key: string; kind: string; label: string; issue: string; profileId?: string; profileName?: string
  model?: string | null; capability?: 'readOnly' | 'develop'
}
export type AgentCatalog = { choices: AgentChoice[]; error: string }
export type Settings = { discoveries?: { id: string; groupOf?: string }[]; active: string; profiles: string[]; account: Account; projects: string[]; legacy: Account | null; legacyProblem: string; preferencesProblem?: string; archiveProblem?: string; numberingProblems: { task: string; reason: string }[] }
export type ClaimPreview = {
  needsList?: boolean
  inferredVersion?: string
  token: string; path: string | null; agent: string; agentLabel: string; agentError: string; start: boolean
  original: Membership[]; source: Membership | null; target: Membership | null
  pending: boolean; firstWrite: boolean; sessionReady: boolean; numberWrite: boolean; oldNumberComment: string | null
  recovery: { id: string; title: string; createdAt: number }[] | null; conflict: string | null
  attempt?: string; holder?: string; retryBinding?: boolean; recoveryBlocked?: boolean
}
export type Claimed = { conversation: string; title: string; problem: string | null; feedback?: ClaimFeedback }

export type InboxDetail = { row: Row; description: string; family?: Family; summaries?: Record<string, string>; familyError?: string }
export type IgnoreResult = { tasks: string[]; undo: string; kept: Record<string, number> } | { nextBatch: string }
