import type { PackageTarget, PluginHostStatus } from '@best/workspace'

export type PageEvent = PluginHostStatus | 'return'
export type PluginBridge = {
  open(key: string, id: string, version: number, user: number, notify: (status: PageEvent) => void): void
  openPackage(key: string, target: PackageTarget, notify: (status: PageEvent) => void): void
  // Only the view lifecycle crosses worlds. Main and the isolated preload own all actions.
  openApp?(
    key: string,
    target: PackageTarget,
    notify: (status: 'displayed' | 'read-ended' | 'return' | 'expired' | 'failed' | 'blocked') => void,
  ): void
  endAppRead?(key: string): void
  close(key: string): void
  focus(key: string): void
  external(key: string): Promise<boolean>
  cancel(key: string): void
}
