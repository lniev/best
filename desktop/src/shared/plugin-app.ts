import type { AppPanel, AppSources, AppTarget } from '@best/workspace/plugin-app-host'
import type { PreparePluginAppRead } from '@best/contracts'

// Only the isolated Best preload and Main exchange these messages.
export type AppBox = [number, number, number, number]
export type AppConnect = { target: AppTarget; viewport: AppBox }
export type AppProof = { button: AppBox; via: 'mouse' | 'Enter' | ' ' }
export type AppCommand = { n: number } & (
  | { action: 'layout'; viewport: AppBox; controls: AppBox | null }
  | { action: 'end-read' }
  | { action: 'obscure' }
  | { action: 'resume'; viewport: AppBox }
  | { action: 'close' }
  | { action: 'focus' }
  | { action: 'cancel'; source: number }
  | { action: 'sources'; proof: AppProof }
  | { action: 'input'; proof: AppProof; source: number; index: number }
  | { action: 'prepare'; proof: AppProof; key: string; args: PreparePluginAppRead['args'] }
  | { action: 'allow' | 'deny'; proof: AppProof; key: string }
)
export type AppReply =
  | { kind: 'displayed' }
  | { kind: 'read-ended' }
  | { kind: 'layout'; n: number }
  | { kind: 'sources'; n: number; data: Pick<AppSources, 'at' | 'sidebarView' | 'tools'> }
  | { kind: 'unavailable' | 'expired'; n: number }
  | { kind: 'clear' }
  | { kind: 'done'; n: number; panel: AppPanel | null }
  | { kind: 'closed'; status: 'failed' | 'blocked' | 'expired' | 'return' }
