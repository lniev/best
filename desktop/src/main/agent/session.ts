import { randomBytes, randomUUID } from 'node:crypto'
import { openHistoryClient } from '../storage/history-client'
import { AgentManager, type ManagerOptions } from '../tasks/manager'
import { createTerminalServices } from '../terminal/services'
import { createPluginTools } from '../plugins/agent-tools'
import { AgentError } from './errors'
import { adapters } from './registry'
import type { CloudConnection } from '../computer-use/cloud-client'

function openTerminalServices(directory: string | undefined) {
  if (process.platform !== 'darwin' || !directory) return
  try {
    return createTerminalServices({ directory })
  } catch {
    console.warn('开发服务登记目录不可用')
  }
}

export function openAgentSession(
  profile: string,
  api: string,
  token: () => string,
  options: Omit<ManagerOptions, 'engines' | 'refreshEngines' | 'persistence' | 'terminalServices' | 'pluginTools' | 'cloud'>,
) {
  // Keep the previous in-memory lifecycle where POSIX permissions are unavailable.
  const store = process.platform === 'win32' ? undefined : openHistoryClient(profile, api, options.userId)
  try {
    const persistence = store && { store, state: store.load() }
    const device = persistence?.state.device ?? {
      deviceId: randomUUID(),
      deviceSecret: randomBytes(32).toString('hex'),
    }
    const terminalServices = openTerminalServices(store?.directory)
    const pluginTools = createPluginTools(api, token, device)
    const refreshEngines: NonNullable<ManagerOptions['refreshEngines']> = adapters
    const cloud: CloudConnection = { api, token }
    return new AgentManager({
      ...options,
      cloud,
      engines: refreshEngines(persistence?.state.agentPreferences?.paths ?? {}),
      refreshEngines,
      persistence,
      terminalServices,
      pluginTools,
    })
  } catch (error) {
    store?.close()
    if (error instanceof AgentError) throw error
    throw new AgentError('打开本机历史失败，原始记录已保留，请检查存储权限和应用版本')
  }
}
