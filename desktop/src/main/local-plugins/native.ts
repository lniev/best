import type { LocalCommand } from '../../shared/local-plugins'
import type { Stop } from '../reader'
import type { DiffSave } from '../reader/diff-view'
import type { MacPairSource } from '../reader/mac-pair'
import type { DiffLimits } from '../reader/projection'
import type { WebPrograms } from './mac-web'
import type { LocalItem, LocalPreview, ReaderContext, WebItem } from './installations'
import type { PersistentHost, Snapshot } from './persistent'
import type { LocalIntent } from './tasks'

export type LocalBinding = Readonly<{ userId: number; realm: string; loginScope: string; signal: AbortSignal }>
export type NativeAction = Readonly<{
  owner: Electron.BrowserWindow
  frame: Electron.WebFrameMain
  signal: AbortSignal
}>
export type NativeComparison = Pick<LocalIntent, 'grant' | 'approve' | 'launch' | 'accepts' | 'discard'> & {
  source(): MacPairSource | null
  save(action: NativeAction): DiffSave | null
  release(): Promise<Stop>
}

export type NativeWeb = {
  programs: WebPrograms
  current(): boolean
  choose(action: NativeAction): Promise<Snapshot | null>
  approve(action: NativeAction, item: WebItem, signal: AbortSignal): Promise<boolean>
}

// Only a verified Main implementation can issue capabilities. The page
// supplies no approval bits, paths, file handles, identities or launch options.
export type NativeWorkspace = Pick<PersistentHost, 'storage' | 'custody' | 'verify' | 'recover'> & {
  web?: NativeWeb
  readerAvailable?: boolean
  deviceScope: string
  limits: DiffLimits
  availability(action: 'install' | 'compare' | 'save'): 'issuer' | 'picker' | 'launcher' | 'save' | null
  claim(
    action: NativeAction,
    intent: Exclude<LocalCommand['action'], 'read' | 'leave'>,
    target?: LocalItem | readonly LocalItem[] | { context: ReaderContext; taskId: string },
  ): boolean
  choose(action: NativeAction): Promise<Snapshot | null>
  confirm(action: NativeAction, preview: LocalPreview): Promise<boolean>
  comparison(action: NativeAction, context: ReaderContext): NativeComparison | null
  close(): Promise<Stop>
}

export type LocalProvider = { open(binding: LocalBinding): Promise<NativeWorkspace | null> }
