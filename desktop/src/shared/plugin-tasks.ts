import type { PluginTaskResultPage, PluginTaskTarget } from '@best/contracts'
import type { PluginTaskAnchor, PluginTaskCard, PluginTaskCommand, PluginTaskRow, PackageTarget } from '@best/workspace'
import type { PageEvent } from './plugins'

type ViewRef = Omit<PackageTarget, 'userId'>
export type OpenIntent =
  | { kind: 'sidebar'; target: ViewRef }
  | { kind: 'chat'; target: ViewRef; anchor: PluginTaskAnchor }
  | { kind: 'list'; taskId: string }
  | { kind: 'card'; taskId: string; anchor: PluginTaskAnchor }

export type TaskSnapshot = { rows: readonly PluginTaskRow[]; targets: readonly PluginTaskTarget[] }
export type TaskQuery = { taskId: string; cursor?: string; limit?: number }
export type TaskRequest =
  | { kind: 'verified' | 'list' }
  | { kind: 'cards'; anchor: PluginTaskAnchor }
  | { kind: 'command'; action: PluginTaskCommand }
  | { kind: 'result'; query: TaskQuery }
  | { kind: 'upgrade'; installationId: string }

export type TaskReply = TaskSnapshot | readonly PluginTaskCard[] | PluginTaskResultPage | true | null
export type TaskBridge = {
  request(key: string, request: TaskRequest): Promise<TaskReply>
  cancel(key: string): void
  watch(changed: () => void): () => void
  suspend(): void
  revoke(id: string): void
  open(key: string, intent: OpenIntent, notify: (status: PageEvent) => void): void
  close(key: string): void
  focus(key: string): void
}
