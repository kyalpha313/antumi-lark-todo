import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { PluginError } from '@antumi/plugin-sdk'

export type Json = Record<string, any>
export type Lark = (args: string[], signal: AbortSignal) => Promise<Json>
export type Config = {
  profile: string
  session_field: string
  lists: Record<string, { guid: string; folder: string | null; path?: string; sections: Record<string, string> }>
}

const CONFIG = path.join(homedir(), '.config', 'todo-flow', 'config.json')

export async function readConfig(): Promise<Config> {
  let text: string
  try { text = await readFile(CONFIG, 'utf8') } catch { throw new PluginError('找不到清单配置 ~/.config/todo-flow/config.json，格式见插件的 README') }
  try {
    const config = JSON.parse(text) as Config
    if (config.profile && config.session_field && config.lists) return config
  } catch { /* said below */ }
  throw new PluginError('清单配置 ~/.config/todo-flow/config.json 格式不对，要有 profile、session_field 和 lists')
}

// What lark-cli says went wrong, without the rest of its reply.
export function reason(output: string): string {
  try {
    const error = (JSON.parse(output.slice(output.indexOf('{'))) as Json).error
    if (error?.message) return String(error.message).slice(0, 400)
  } catch { /* not JSON */ }
  return output.trim().slice(-400)
}

export const runLark: Lark = (args, signal) => new Promise((resolve, reject) => {
  // Opened from the Dock, Antumi may not have Homebrew on its PATH.
  const env = { ...process.env, PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1' }
  execFile('lark-cli', args, { signal, env, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) {
      if (signal.aborted) return reject(new PluginError('飞书没有及时响应，操作可能只完成了一部分，先读取待办确认'))
      if (error.code === 'ENOENT') return reject(new PluginError('本机没有找到 lark-cli'))
      return reject(new PluginError(`飞书操作失败：${reason(stderr) || reason(stdout) || error.message}`))
    }
    try { resolve(((JSON.parse(stdout) as Json).data ?? {}) as Json) } catch { reject(new PluginError('看不懂 lark-cli 的返回')) }
  })
})
