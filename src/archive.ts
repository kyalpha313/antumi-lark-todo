import { PluginHostError, type PluginSchedules } from '@antumi/plugin-sdk'

const PREFIX = 'finished:'
export const KEEP_MS = 7 * 24 * 3600_000
export const finishedKey = (conversation: string): string => PREFIX + conversation

export const schedules: PluginSchedules = {
  // Puts away the conversations finish_todo marked, once nobody has used them for a week.
  async archive({ host }) {
    for (const key of await host.storage.keys(PREFIX)) {
      const id = key.slice(PREFIX.length)
      let conversation
      try { ({ conversation } = await host.call('conversations.get', { id })) } catch (error) {
        if (error instanceof PluginHostError && error.code === 'not-found') await host.storage.delete(key)
        continue
      }
      // Archived already, or taken up again: no longer ours to put away.
      if (conversation.archived || !conversation.title.startsWith('[已完成] ')) { await host.storage.delete(key); continue }
      if (Date.now() - Math.max(Number(await host.storage.get(key)) || 0, conversation.updatedAt) < KEEP_MS) continue
      // Refused while it still runs something or keeps a worktree: asked again next time.
      if ((await host.call('conversations.archive', { id })).ok) await host.storage.delete(key)
    }
  }
}
