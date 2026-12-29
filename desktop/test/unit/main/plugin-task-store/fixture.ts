import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import type { TaskRecord } from '@best/workspace/plugin-tasks'
import { openDesktopTaskStore, type DesktopTaskOptions } from '../../../../src/main/plugin-task-store'

export const signal = new AbortController().signal
export const target = {
  userId: 23, installationId: randomUUID(), revisionId: randomUUID(),
  version: 1, packageDigest: 'f'.repeat(64), viewId: 'main',
}

export function queued(): TaskRecord {
  return {
    key: randomBytes(32).toString('hex'), fingerprint: randomBytes(32).toString('hex'),
    target, createdAt: Date.now(), snapshot: { taskId: randomUUID(), state: 'queued', seq: 1 },
    anchor: { conversationId: randomUUID(), messageId: randomUUID() },
  }
}

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'best-task-test-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const controller = new AbortController()
  const secrets = new Map<string, string>()
  const login = { userId: target.userId, sessionId: randomUUID(), expiresAt: Date.now() + 300_000 }
  const options: DesktopTaskOptions = {
    app: { isReady: () => true, hasSingleInstanceLock: () => true, getPath: () => root },
    api: 'http://127.0.0.1:4310', currentLogin: () => login, signal: controller.signal,
    protection: {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      async encryptStringAsync(value) {
        const handle = randomBytes(32)
        secrets.set(handle.toString('hex'), value)
        return handle
      },
      async decryptStringAsync(handle) {
        const result = secrets.get(handle.toString('hex'))
        if (!result) throw new Error('synthetic profile mismatch')
        return { result, shouldReEncrypt: false }
      },
    },
  }
  return {
    root, login, options, controller, secrets, open: () => openDesktopTaskStore(options),
    directory: async () => join(root, (await readdir(root))[0]),
  }
}
