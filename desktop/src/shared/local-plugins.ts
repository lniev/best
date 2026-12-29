// Dedicated main-frame port. Row numbers have meaning only on this port.
export type LocalCommand =
  | { n: number; action: 'read' | 'install' | 'leave' }
  | { n: number; action: 'enable' | 'disable' | 'revoke' | 'remove' | 'compare'; row: number }
  | { n: number; action: 'installWeb' }
  | { n: number; action: 'openWeb' | 'stopWeb'; row: number }
  | { n: number; action: 'pins'; rows: number[] }
  | { n: number; action: 'cancel' | 'clear' | 'view'; task: number }

export type LocalIssue =
  | 'offline'
  | 'platform'
  | 'native'
  | 'storage'
  | 'issuer'
  | 'picker'
  | 'launcher'
  | 'save'
  | 'blocked'
  | 'denied'
  | 'busy'
  | 'stale'
  | 'cancelled'
export type LocalWebState = 'idle' | 'opening' | 'open' | 'stopping' | 'blocked'

export type LocalReply =
  | { n: number; issue: LocalIssue }
  | {
      n: number
      items: {
        row: number
        name: string
        version: string
        enabled: boolean
        sidebar: boolean
        kind?: 'local-reader' | 'local-web'
        webState?: LocalWebState
      }[]
      webInstall?: LocalIssue | null
      webOpen?: LocalIssue | null
      pins: number[]
      tasks: { task: number; row: number; state: string; seq: number; completed: number; total: number }[]
      install: LocalIssue | null
      compare: LocalIssue | null
      save: LocalIssue | null
    }
  | { focus: number }
