import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { PluginError } from '@antumi/plugin-sdk'
import { rateLimit } from './rate.js'

export type Json = Record<string, any>
export type Lark = (args: string[], signal: AbortSignal) => Promise<Json>
export type Legacy = {
  profile: string; session_field: string; crossProjectList?: string
  lists: Record<string, { guid: string; folder: string | null; path?: string; sections: Record<string, string> }>
}

const CONFIG = path.join(homedir(), '.config', 'todo-flow', 'config.json')
const dictionary = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const identifier = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/.test(value)
export function validLegacy(old: unknown): old is Legacy {
  if (!dictionary(old) || !identifier(old.profile) || old.profile.trim().startsWith('-') || !identifier(old.session_field) ||
      !dictionary(old.lists) || old.crossProjectList != null && typeof old.crossProjectList !== 'string') return false
  const ids = new Set<string>()
  for (const [name, list] of Object.entries(old.lists)) {
    if (!identifier(name) || !dictionary(list) || !identifier(list.guid) || ids.has(list.guid) ||
        !dictionary(list.sections) || (list.folder != null && typeof list.folder !== 'string') ||
        (list.path !== undefined && (typeof list.path !== 'string' || !path.isAbsolute(list.path)))) return false
    if (!Object.entries(list.sections).every(([key, id]) => identifier(key) && identifier(id))) return false
    ids.add(list.guid)
  }
  return true
}

export async function readLegacy(file = CONFIG): Promise<Legacy | null> {
  let text: string
  try { text = await readFile(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new PluginError('无法读取 0.3 配置 ~/.config/todo-flow/config.json')
  }
  try {
    const old: unknown = JSON.parse(text)
    if (validLegacy(old)) return old
  } catch { /* 报告配置格式错误 */ }
  throw new PluginError('0.3 配置 ~/.config/todo-flow/config.json 格式不对，需要有效的 profile、session_field、lists 和 sections')
}

export function reason(output: string): string {
  try {
    const error = (JSON.parse(output.slice(output.indexOf('{'))) as Json).error
    if (error?.message) {
      const code = Number(error.status ?? error.status_code ?? error.code)
      const prefix = [401, 403, 404].includes(code) || code >= 500 && code <= 599 ? 'HTTP ' + code + ' ' :
        Number(error.code) === 1470500 ? '1470500 ' : ''
      return prefix + String(error.message).slice(0, 400)
    }
  } catch { /* 非 JSON 输出 */ }
  return output.trim().slice(-400)
}

// A permission or validated parameter rejection is evidence that the server refused the write.
export function rejectedWrite(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  const message = error instanceof Error ? error.message : String(error)
  return (error as { notDispatched?: boolean } | null)?.notDispatched === true || code === 'invalid-params' || code === 'access-denied' ||
    /^(?:飞书操作失败：\s*)?(?:HTTP\s+)?(?:403\b|forbidden\b|permission denied\b|access denied\b|[a-z_]+ denied$)|权限不足|无写入权限/i.test(message)
}

export function taskCommand(args: string[]): boolean {
  const [command, method, url] = args
  const [profileFlag, profile, asFlag, identity] = args.slice(-4)
  return profileFlag === '--profile' && Boolean(profile && !profile.startsWith('-') && !/[\u0000-\u001f\u007f]/.test(profile)) && asFlag === '--as' && identity === 'user' &&
    (command === 'task' || (command === 'api' && (method === 'GET' || method === 'POST') && Boolean(url?.startsWith('/open-apis/task/') && !url.includes('..'))))
}

export const runLark: Lark = (args, signal) => new Promise((resolve, reject) => {
  if (!taskCommand(args)) return reject(new PluginError('只支持以明确 profile 执行飞书任务请求'))
  // Antumi 从 Dock 打开时可能没有 Homebrew 的 PATH。
  const env = { ...process.env, PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1' }
  execFile('lark-cli', args, { signal, env, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) {
      if (signal.aborted) return reject(new PluginError('飞书没有及时响应，操作可能只完成了一部分，先读取待办确认'))
      if (error.code === 'ENOENT') return reject(new PluginError('本机没有找到 lark-cli'))
      const rate = rateLimit(stderr) ?? rateLimit(stdout)
      return reject(rate ?? new PluginError(`飞书操作失败：${reason(stderr) || reason(stdout) || '命令执行失败'}`))
    }
    try {
      const result = JSON.parse(stdout) as Json
      if (result.ok === false) reject(rateLimit(result) ?? new PluginError(`飞书操作失败：${reason(stdout)}`))
      else if (rateLimit(result.data)) reject(rateLimit(result.data))
      else resolve((result.data ?? {}) as Json)
    } catch { reject(new PluginError('看不懂 lark-cli 的返回')) }
  })
})
