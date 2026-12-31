// Adapted from Orca primary-state-write-worker.ts and streamed-text-checkpoint-gate.ts (c) 2026 Lovecast Inc., MIT, desktop/third-party/orca-LICENSE.txt
import type { MessagePort } from 'node:worker_threads'
import type { ExecutionImageVariant } from '@best/contracts'
import type { PreviewSnapshot, StoredState } from './persistence'

export type Row = StoredState['tasks'][number]
export type Control =
  | { op: 'open'; root: string; api: string; userId: number; sessionsHome?: string }
  | { op: 'save'; state: StoredState; previews?: PreviewSnapshot[] }
  | { op: 'readPreview'; taskId: string; index: number }
  | { op: 'load' }
  | { op: 'close' }
  | { op: 'saveExecutionImage'; taskId: string; id: string; original: Uint8Array; thumbnail: Uint8Array }
  | { op: 'readExecutionImage'; taskId: string; id: string; variant: ExecutionImageVariant }
export type Request =
  | { type: 'stream'; id: number; tasks: readonly Row[] }
  | { type: 'control'; command: Control; pending?: Row[]; port: MessagePort; status: Int32Array }
export type Ack = { id: number; ok: boolean }
export type Reply =
  | { ok: false; openError?: 'busy' }
  | { ok: true; state?: StoredState; directory?: string; html?: string; image?: Uint8Array; imageError?: 'readExecutionImage' | 'saveExecutionImage' }
