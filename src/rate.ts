import { PluginError } from '@antumi/plugin-sdk'
import { setTimeout } from 'node:timers/promises'
import type { Context } from './config.js'
import type { Json, Lark } from './lark.js'
import { BudgetError, deadlineOf } from './budget.js'
import { serial, storage } from './storage.js'

const pattern = /request trigger frequency limit|too many requests|rate[ _-]?limit(?:ed|ing)?|frequency limit|(?:\bHTTP\s*|\bstatus(?: code)?\s*[:=]?\s*)429\b/i
export class LimitError extends PluginError {
  constructor(public readonly source: string, public readonly waitMs?: number, public readonly retryAt?: number, public readonly notDispatched = false) {
    super(retryAt === undefined ? source : `${source}。数据未刷新，${new Date(retryAt).toLocaleTimeString('zh-CN', { hour12: false })} 后可重试。`)
  }
}

export function rateLimit(value: unknown, now = Date.now()): LimitError | null {
  if (value instanceof LimitError) return value
  let message = value instanceof Error ? value.message : typeof value === 'string' ? value : ''
  let parsed = (typeof value === 'object' && value !== null ? value : {}) as Json
  if (message.includes('{')) {
    try { parsed = JSON.parse(message.slice(message.indexOf('{'))) as Json } catch { /* 仍可识别原始文字 */ }
  }
  if (!parsed || typeof parsed !== 'object') parsed = {}
  const error = parsed.error ?? parsed
  const details = error.details ?? error.data ?? parsed.data ?? {}
  const signals = [error.message, error.msg, error.type, error.subtype, error.code, error.status, error.statusCode, error.status_code, parsed.status, parsed.code]
  if (typeof error.message === 'string') message = error.message
  else if (typeof error.msg === 'string') message = error.msg
  if (!signals.some((item) => [429, 99991400].includes(Number(item))) && !pattern.test([message, ...signals].join(' ')) && message.trim() !== '429') return null
  const headers = error.headers ?? details.headers ?? parsed.headers ?? {}
  const header = Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1]
  const textHeader = message.match(/^\s*Retry-After\s*:\s*([^\r\n]+)/im)?.[1]?.trim()
  const seconds = error.retry_after ?? error.retryAfter ?? details.retry_after ?? parsed.retry_after ?? header ?? textHeader
  const milliseconds = Number(error.retry_after_ms ?? details.retry_after_ms ?? parsed.retry_after_ms)
  const waitMs = Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : seconds == null ? undefined :
    Number.isFinite(Number(seconds)) ? Math.max(0, Number(seconds) * 1000) : /^\d+(?:\.\d+)?s$/i.test(String(seconds)) ? parseFloat(String(seconds)) * 1000 :
      Math.max(0, Date.parse(String(seconds)) - now)
  return new LimitError(message || '飞书操作失败：HTTP 429', waitMs !== undefined && Number.isFinite(waitMs) ? waitMs : undefined)
}

export function coolingOff(context: Context, profile: string, now = Date.now()): LimitError | undefined {
  const gate = storage(context).get('v4:rate:' + encodeURIComponent(profile)) as { retryAt?: number; message?: string } | undefined
  return gate?.retryAt && gate.retryAt > now && gate.message ? new LimitError(gate.message, undefined, gate.retryAt) : undefined
}

export const isLimit = (error: unknown): error is LimitError => error instanceof LimitError
export function retainLimit<T>(fallback: T): (error: unknown) => T {
  return (error) => { if (isLimit(error) || error instanceof BudgetError || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw error; return fallback }
}

export type Transport = (context: Context, profile: string, run: Lark, options?: TransportOptions) => Lark
export type OperationGuard = (signal?: AbortSignal) => Promise<void>

export class OperationGuardError extends PluginError {
  constructor(error: unknown, public readonly notDispatched: boolean) {
    const reason = error instanceof Error ? error.message : String(error)
    super(notDispatched ? reason : '飞书写入结果待核实。' + reason)
  }
}

export type RateClock = { now(): number; pause(ms: number, signal: AbortSignal): Promise<void>; jitter(): number; spacing: number; duration: number }
type TransportOptions = { clock?: RateClock | undefined; beforeDispatch?: OperationGuard }
const wall: RateClock = { now: Date.now, pause: (ms, signal) => setTimeout(ms, undefined, { signal }), jitter: Math.random, spacing: 320, duration: 50_000 }
const readCall = ([command, resource, method]: string[]) => command === 'api' ? resource === 'GET' :
  command === 'task' && (method === 'get' || method === 'list' || method === 'tasks')

export function guardedLark(context: Context, profile: string, run: Lark, transport: Transport, check?: OperationGuard): Lark {
  if (!check) return transport(context, profile, run)
  const checked = new WeakSet<AbortSignal>()
  const beforeDispatch = async (signal?: AbortSignal) => {
    await check(signal)
    if (signal) checked.add(signal)
  }
  const regulated = transport(context, profile, async (args, signal) => {
    // Injected transports may call the raw transport without the rate limiter's hook.
    if (!checked.delete(signal)) {
      await beforeDispatch(signal)
      checked.delete(signal)
    }
    return run(args, signal)
  }, { beforeDispatch })
  return async (args, signal) => {
    const result = await regulated(args, signal)
    try { await check(signal) } catch (error) { throw new OperationGuardError(error, readCall(args)) }
    return result
  }
}

export function regulatedLark(context: Context, profile: string, run: Lark, { clock = wall, beforeDispatch }: TransportOptions = {}): Lark {
  const local = storage(context)
  const namespace = `v4:rate:${encodeURIComponent(profile)}`
  const duration = Math.max(1, Math.min(clock.duration, deadlineOf(context) - Date.now()))
  const expires = clock.now() + duration
  const budget = AbortSignal.timeout(duration)
  let exhausted: LimitError | undefined
  return async (args, caller) => {
    const signal = AbortSignal.any([context.signal, caller, budget])
    const scoped = { dataDir: context.dataDir, signal }
    const read = readCall(args)
    const attempts = read ? 3 : 1
    let dispatched = false
    try {
      return await serial(scoped, namespace, async () => {
        if (exhausted) throw new LimitError(exhausted.source, exhausted.waitMs, exhausted.retryAt, true)
        for (let attempt = 0; attempt < attempts; attempt++) {
          const gate = local.get(namespace) as { next?: number; retryAt?: number; message?: string } | undefined
          const retryAt = gate?.retryAt ?? 0
          const due = Math.max(gate?.next ?? 0, retryAt)
          if (due >= expires) {
            if (retryAt > clock.now() && gate?.message) {
              exhausted = new LimitError(gate.message, undefined, retryAt, true)
              throw exhausted
            }
            throw new BudgetError(!dispatched)
          }
          if (due > clock.now()) await clock.pause(due - clock.now(), signal)
          signal.throwIfAborted()
          // Check after lock and cooldown, before setting the dispatch timestamp.
          if (beforeDispatch) {
            await beforeDispatch(signal)
            signal.throwIfAborted()
          }
          local.set(namespace, { next: clock.now() + clock.spacing, ...(retryAt > clock.now() ? { retryAt, message: gate?.message ?? '' } : {}) })
          dispatched = true
          try { return await run(args, signal) } catch (error) {
            const limit = rateLimit(error, clock.now())
            if (!limit) throw error
            const wait = Math.max(clock.spacing, limit.waitMs ?? (1200 * 2 ** attempt + Math.round(clock.jitter() * 400)))
            const retry = clock.now() + wait
            const next = new LimitError(limit.source, limit.waitMs, retry)
            local.set(namespace, { next: retry, retryAt: retry, message: limit.source })
            if (!read || attempt === attempts - 1 || retry >= expires) {
              exhausted = next
              throw next
            }
          }
        }
        throw new PluginError('飞书读取未能完成，请重试')
      })
    } catch (error) {
      if ((budget.aborted || Date.now() >= deadlineOf(context) || context.signal.reason?.name === 'TimeoutError') && !(error instanceof LimitError || error instanceof OperationGuardError)) {
        const gate = local.get(namespace) as { retryAt?: number; message?: string } | undefined
        if (gate?.retryAt && gate.retryAt > clock.now()) throw new LimitError(gate.message ?? '飞书请求正在冷却', undefined, gate.retryAt, !dispatched)
        throw new BudgetError(!dispatched)
      }
      throw error
    }
  }
}
