import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  canUpdatePluginTask, PLUGIN_SDK_LIMITS, pluginResourcesSchema, pluginTaskResultPageSchema,
  pluginTaskSnapshotSchema, type PluginTaskResultPage,
} from '@best/contracts'
import type { StoredTask, TaskChange } from '@best/workspace/plugin-tasks'
import { check } from '../device/channel'

export type Items = PluginTaskResultPage['items']
export type Entry = { value: StoredTask, result?: string }
export type Ledger = { loginScope: string, ended: boolean, entries: Entry[] }

const target = pluginResourcesSchema.omit({ files: true })
const anchorId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const receiptLimit = 512

export function isTag(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function record(value: StoredTask, userId: number): StoredTask {
  const { key, fingerprint } = value
  check(isTag(key) && isTag(fingerprint))
  if ('status' in value) {
    check(value.status === 'revoked' || value.status === 'not_accepted')
    return { key, fingerprint, status: value.status }
  }

  const { createdAt, anchor } = value
  const binding = target.parse(value.target)
  const snapshot = pluginTaskSnapshotSchema.parse(value.snapshot)
  check(binding.userId === userId && Number.isSafeInteger(createdAt) && createdAt >= 0)
  check((snapshot.seq === 1) === (snapshot.state === 'queued'))
  if (snapshot.state === 'succeeded') check(snapshot.progress)
  if (anchor !== undefined) {
    check(typeof anchor.conversationId === 'string' && anchorId.test(anchor.conversationId) &&
      typeof anchor.messageId === 'string' && anchorId.test(anchor.messageId))
  }
  return {
    key, fingerprint, target: binding, snapshot, createdAt,
    ...(anchor ? { anchor: { conversationId: anchor.conversationId, messageId: anchor.messageId } } : {}),
  }
}

export function validate(entries: Entry[], userId: number) {
  check(Array.isArray(entries) && entries.length <= receiptLimit)
  const keys = new Set<string>()
  const ids = new Set<string>()
  const files = new Set<string>()
  for (const entry of entries) {
    const value = record(entry.value, userId)
    check(isDeepStrictEqual(value, entry.value) && !keys.has(value.key))
    keys.add(value.key)
    if ('snapshot' in value) {
      check(!ids.has(value.snapshot.taskId))
      ids.add(value.snapshot.taskId)
      if (value.snapshot.state === 'succeeded' && value.snapshot.result === 'available') {
        check(isTag(entry.result) && !files.has(entry.result))
        files.add(entry.result)
        continue
      }
    }
    check(entry.result === undefined)
  }
}

function checkItems(items: Items, total: number) {
  check(Array.isArray(items) && items.length === total && total <= PLUGIN_SDK_LIMITS.count)
  for (let i = 0; i < total; i += PLUGIN_SDK_LIMITS.pageSize) {
    const page = pluginTaskResultPageSchema.parse({ items: items.slice(i, i + PLUGIN_SDK_LIMITS.pageSize) })
    check(page.items[0].index === i + 1)
  }
}

export function applyChange(entries: Entry[], change: Exclude<TaskChange, { kind: 'purge' }>,
  userId: number): { entries: Entry[], result?: { ref: string, items: Items } } {
  if (change.kind === 'revoke') {
    check(target.shape.installationId.safeParse(change.installationId).success)
    const next = entries.map<Entry>(entry => {
      const { value } = entry
      if ('status' in value || value.target.installationId !== change.installationId) return entry
      return { value: { key: value.key, fingerprint: value.fingerprint, status: 'revoked' } }
    })
    return { entries: next }
  }
  const value = record(change.value, userId)
  check(isDeepStrictEqual(value, change.value))
  const index = entries.findIndex(entry => entry.value.key === value.key)
  if (change.kind === 'create') {
    check(index === -1 && entries.length < receiptLimit)
    if ('snapshot' in value) {
      check(value.snapshot.state === 'queued' && !entries.some(({ value: saved }) =>
        'snapshot' in saved && saved.snapshot.taskId === value.snapshot.taskId))
    }
    return { entries: [...entries, { value }] }
  }

  const previous = entries[index]?.value
  check(previous && 'snapshot' in previous && 'snapshot' in value)
  const { snapshot } = value
  check(previous.snapshot.seq === change.expectedSeq && canUpdatePluginTask(previous.snapshot, snapshot))
  check(isDeepStrictEqual({ ...previous, snapshot }, value))
  const next = entries.slice()
  if (snapshot.state === 'succeeded' && snapshot.result === 'available') {
    check(snapshot.progress && change.items)
    checkItems(change.items, snapshot.progress.total)
    const ref = randomBytes(32).toString('hex')
    next[index] = { value, result: ref }
    return { entries: next, result: { ref, items: change.items } }
  }
  check(change.items === undefined)
  if (snapshot.state === 'succeeded') check(previous.snapshot.state === 'succeeded')
  next[index] = { value }
  return { entries: next }
}
