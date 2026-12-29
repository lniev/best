import type { AgentAdapter } from '@best/agent-core'
import type { AcpTurn } from './adapters/acp-sessions'
import type { LocalAgentInfo } from '@best/contracts'
import { acpLaunch, assertProgramCurrent, discoveryPath, findProgram, type Program } from './adapters/process'
import { acpModels, runAcp } from './adapters/acp'
import { claudeModels, runClaude } from './adapters/claude'
import { codexModels, runCodex } from './adapters/codex'
import { ensure } from './errors'
import { catalogInputStamp } from './inventory/catalog-inputs'
import { probeAgent, type ProbeResult } from './inventory/probe'

export type HostTurn = AcpTurn
export type HostAdapter = AgentAdapter<HostTurn> & {
  executable?: string
  codexHome?: string
  fingerprint?: string
  modelInputStamp?(): string
  requireModelConfirmation?: boolean
  probe?(signal: AbortSignal): Promise<ProbeResult>
}

function programLabel(program: Program, custom: boolean) {
  const path = (program.source ?? program.file).replaceAll('\\', '/')
  if (custom) return '自选路径'
  if (path.includes('/.nvm/')) return 'nvm'
  if (path.includes('.app/Contents/')) return '应用内置'
  if (path.includes('/.local/bin/')) return '用户程序目录'
  if (path.includes('/opt/homebrew/')) return 'Homebrew'
  return '系统路径'
}

export function adapters(paths: Partial<Record<LocalAgentInfo['id'], string>> = {}): HostAdapter[] {
  const path = discoveryPath()
  const runners = { codex: runCodex, claude: runClaude }
  const names = { codex: 'Codex', claude: 'Claude Code', acp: 'ACP' }
  function external(id: Exclude<LocalAgentInfo['id'], 'best-local'>): HostAdapter {
    const customPath = paths[id] !== undefined
    const program = findProgram(id, process.env, paths[id], path)
    const list = id === 'codex' ? codexModels : id === 'claude' ? claudeModels : acpModels
    const requireModelConfirmation =
      customPath || id === 'acp' || !!process.env['BEST_' + id.toUpperCase() + '_PATH']
    const command = id === 'codex' || id === 'claude' || id === 'acp' ? id : acpLaunch[id].command
    const info: LocalAgentInfo = {
      id,
      name: id === 'codex' || id === 'claude' || id === 'acp' ? names[id] : acpLaunch[id].name,
      available: !!program,
      customPath,
      login: 'unknown',
      canListModels: !!program,
      autoListModels: !!program && !requireModelConfirmation,
      ...(program && { pathLabel: command + ' · ' + programLabel(program, customPath) }),
      resume: true,
      models: [{ id: 'default', name: '默认' }],
      ...(!program && {
        reason: customPath
          ? '自选路径不可用，请重新选择对应的可执行程序'
          : id === 'acp'
            ? '请选择 ACP 可执行程序或设置 BEST_ACP_PATH'
            : '未找到可执行程序，请检查安装或 PATH',
      }),
    }
    return {
      info,
      ...(id === 'codex' && program?.env?.CODEX_HOME && { codexHome: program.env.CODEX_HOME }),
      requireModelConfirmation,
      executable: program && [program.file, ...program.args].map((s) => JSON.stringify(s)).join(' '),
      fingerprint: program?.identity,
      modelInputStamp: program ? () => catalogInputStamp(id, program.env ?? {}) : undefined,
      probe:
        program && (id === 'codex' || id === 'claude')
          ? (signal) => probeAgent(id, program, signal)
          : undefined,
      models: program
        ? async (root, signal, forModel) => {
            const models = forModel && id === 'kimi'
              ? await acpModels(program, root, signal, forModel)
              : await list(program, root, signal)
            signal.throwIfAborted()
            assertProgramCurrent(program)
            return models
          }
        : undefined,
      async run(turn) {
        ensure(program)
        turn.active()
        if (id === 'codex' || id === 'claude') await runners[id](program, turn)
        else
          await runAcp(program, turn, (resume) => {
            info.resume = resume
          })
      },
    }
  }
  const presets = (Object.keys(acpLaunch) as (keyof typeof acpLaunch)[]).map(external)
  return [external('codex'), external('claude'), ...presets, external('acp')]
}
