import { PluginError, type PluginCallFields } from '@antumi/plugin-sdk'

export class BudgetError extends PluginError {
  constructor(public readonly notDispatched = false) { super('本次操作接近插件时限，请继续处理剩余任务') }
}

const deadlines = new WeakMap<object, number>()
export function withBudget<T extends PluginCallFields>(context: T, milliseconds: number): T {
  const scoped = { ...context, signal: AbortSignal.any([context.signal, AbortSignal.timeout(milliseconds)]) }
  deadlines.set(scoped, Date.now() + milliseconds)
  return scoped
}

export const deadlineOf = (context: PluginCallFields) => deadlines.get(context) ?? Infinity
export function requireTime(context: PluginCallFields, reserve = 0) {
  if (Date.now() + reserve >= deadlineOf(context) || context.signal.reason?.name === 'TimeoutError') throw new BudgetError()
  context.signal.throwIfAborted()
}
