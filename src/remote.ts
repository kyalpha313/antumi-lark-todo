import { spawn } from 'node:child_process'
import { PluginError } from '@antumi/plugin-sdk'

export type Remote = (target: string, args: string[], input: string, signal: AbortSignal) => Promise<string>

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

// user@host[:port]. The shape is checked so that a setting can never become an ssh option.
export function sshArgs(target: string, args: string[]): string[] {
  const match = /^([\w][\w.-]*@[\w][\w.-]*)(?::(\d{1,5}))?$/.exec(target.trim())
  if (!match?.[1]) throw new PluginError('请先在「设置 → 插件 → 飞书待办」里填写 SSH 主机，格式是 用户@主机:端口')
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=10',
    '-p', match[2] ?? '22', match[1], `python3 "$HOME"/todo-flow/tasks.py ${args.map(quote).join(' ')}`]
}

export const overSsh: Remote = (target, args, input, signal) => new Promise((resolve, reject) => {
  const child = spawn('ssh', sshArgs(target, args), { signal, stdio: ['pipe', 'pipe', 'pipe'] })
  const out: Buffer[] = []
  const err: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
  child.stdin.on('error', () => {}) // The host may exit without reading; its exit code says why.
  child.on('error', (error) => reject(new PluginError(signal.aborted ? '飞书主机没有及时响应，操作可能只完成了一部分，先读取待办确认' : `无法运行 ssh：${error.message}`)))
  child.on('close', (code) => {
    if (code === 0) return resolve(Buffer.concat(out).toString('utf8'))
    const said = Buffer.concat(err).toString('utf8').trim().slice(-600)
    reject(new PluginError(code === 255 ? `连不上飞书主机：${said}` : said || `飞书操作失败，退出码 ${code}`))
  })
  child.stdin.end(input)
})
