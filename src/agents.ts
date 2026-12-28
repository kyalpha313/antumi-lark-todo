import type { PluginHostParams } from '@antumi/plugin-sdk'
import type { Context } from './config.js'
import type { AgentCatalog, AgentChoice } from './row.js'

type CreateTarget = Pick<PluginHostParams<'conversations.create'>, 'agent' | 'profileId'>

export async function agentCatalog({ host }: Context): Promise<AgentCatalog> {
  try {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    const { agents, saved } = await host.call('agents.list', {})
    const choices: AgentChoice[] = agents.map((agent) => ({ key: agent.kind, kind: agent.kind, label: agent.label || agent.kind,
      issue: agent.disabled ? '已停用' : agent.ready ? '' : '未就绪' }))
    for (const profile of saved) {
      const engine = choices.find(({ kind, profileId }) => kind === profile.agent && !profileId)
      choices.push({ key: `profile:${profile.id}`, kind: profile.agent, profileId: profile.id, profileName: profile.name,
        label: profile.name, model: profile.model, capability: profile.capability, issue: !uuid.test(profile.id) ? '智能体配置 ID 无法识别' : engine ? engine.issue : '智能体引擎不可用' })
    }
    return { choices, error: '' }
  } catch (error) {
    return { choices: [], error: '无法读取 Antumi 智能体清单：' + (error instanceof Error ? error.message : String(error)) }
  }
}

export function chooseAgent(catalog: AgentCatalog, selected: string) {
  if (catalog.error) return { choice: null, error: catalog.error }
  const available = catalog.choices.filter(({ issue }) => !issue)
  const choice = catalog.choices.find(({ key }) => key === selected)
  if (choice && !choice.issue) return { choice, error: '' }
  return { choice: null, error: choice ? `${choice.label} ${choice.issue}` : selected ? '已保存的智能体在 Antumi 中不可用或已删除' :
    available.length ? '请选择并保存新会话使用的智能体' : 'Antumi 暂无可用的新会话智能体' }
}

export const createTarget = (choice: AgentChoice): CreateTarget => choice.profileId ? { profileId: choice.profileId } :
  // The effective kind is returned by the host. The SDK validates it against its protocol before dispatch.
  { agent: choice.kind as CreateTarget['agent'] }
