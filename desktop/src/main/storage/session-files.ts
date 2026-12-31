import { createHmac, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { ensure } from '../agent/errors'
import { archiveIndex } from '../tasks/conversation-archive'
import { recordCipher, type Persistence, type StoredState } from './persistence'
import type { openPrivateProfile } from './private-profile'

type Profile = ReturnType<typeof openPrivateProfile>
type Task = StoredState['tasks'][number]
type Branch = NonNullable<StoredState['branches']>[number]
type Session = { branch?: Branch; tasks: Task[] }
const indexRow = z.strictObject({
  id: z.uuid(), path: z.string(), updated_at: z.string(),
  turns: z.int().nonnegative(), revision: z.string(), stamp: z.string(), signature: z.string(),
})
type Entry = z.infer<typeof indexRow>

const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW

// UTC keeps a rollout in one location when the device changes time zones.
function location(id: string, timestamp: string, archived: boolean) {
  const date = timestamp.slice(0, 10).replaceAll('-', '/')
  const time = timestamp.slice(0, 19).replaceAll(':', '-')
  const folder = archived ? 'archived_sessions' : 'sessions/' + date
  return folder + '/rollout-' + time + '-' + id + '.jsonl'
}

function folder(home: string, relative: string) {
  let path = home
  for (const name of relative.split('/')) {
    ensure(/^(sessions|archived_sessions|[0-9]{2,4})$/.test(name))
    path = join(path, name)
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 })
    const stat = lstatSync(path)
    ensure(stat.isDirectory() && stat.uid === process.getuid!() && (stat.mode & 0o7777) === 0o700)
  }
  ensure(realpathSync.native(path) === path)
}

function stamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  ensure(stat.isFile() && stat.nlink === 1n && stat.uid === BigInt(process.getuid!()) &&
    (stat.mode & 0o7777n) === 0o600n)
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(':')
}

// Replace a complete JSONL snapshot atomically. In-flight turns are mutable,
// so appending a copy on every token checkpoint would duplicate conversations.
function replace(path: string, lines: Iterable<string>) {
  const before = stamp(path)
  const temp = join(dirname(path), '.' + randomUUID() + '.tmp')
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600)
  try {
    try {
      for (const line of lines) writeFileSync(fd, line + '\n')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    ensure(stamp(path) === before)
    renameSync(temp, path)
  } catch (error) {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp)
    throw error
  }
}

// Append only when the complete previous prefix is unchanged. A partial
// append cannot match the indexed file stamp and is rebuilt on the next open.
function append(path: string, expected: string, lines: Iterable<string>) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | noFollow)
  try {
    const stat = fstatSync(fd, { bigint: true })
    ensure([stat.dev, stat.ino, stat.size, stat.ctimeNs].join(':') === expected && stamp(path) === expected)
    for (const line of lines) writeFileSync(fd, line + '\n')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function groupSessions(state: StoredState) {
  const sessions = new Map<string, Session>()
  for (const branch of state.branches ?? [])
    sessions.set(branch.id, { branch, tasks: [] })
  for (const task of state.tasks) {
    ensure(task.agentId !== 'best-local')
    const session = sessions.get(task.conversationId) ?? { tasks: [] }
    session.tasks.push(task)
    sessions.set(task.conversationId, session)
  }
  return sessions
}

// SQLite commits first and remains authoritative for recovery, native handles
// and assets. JSONL contains only session metadata and encrypted turn records.
// No account preference, private project path or device credential is exported.
export function openSessionFiles(files: Profile, store: Persistence) {
  const home = dirname(files.path)
  const index = join(home, 'session_index.jsonl')
  const { seal } = recordCipher(files)
  const sign = (domain: string, value: unknown) =>
    createHmac('sha256', files.key).update('everon/' + domain + '/1/').update(JSON.stringify(value)).digest('hex')
  let entries: Map<string, Entry> | undefined
  let repairIndex = false
  let lastWrite = 0
  let pending: StoredState | undefined

  function loadIndex() {
    const known = new Map<string, Entry>()
    if (!stamp(index)) return known
    const fd = openSync(index, constants.O_RDONLY | noFollow)
    try {
      ensure(fstatSync(fd).size <= 4 * 1024 * 1024)
      for (const line of readFileSync(fd, 'utf8').split('\n')) {
        if (!line) continue
        // A torn or edited index is recoverable from committed history.
        // Never treat its paths as deletion authority without a valid signature.
        let row: unknown
        try {
          row = JSON.parse(line)
        } catch {
          repairIndex = true
          continue
        }
        const parsed = indexRow.safeParse(row)
        if (!parsed.success) {
          repairIndex = true
          continue
        }
        const { signature, ...entry } = parsed.data
        if (signature === sign('entry', entry)) known.set(entry.id, parsed.data)
        else repairIndex = true
      }
    } finally {
      closeSync(fd)
    }
    return known
  }

  function line(id: string, timestamp: string, type: 'session_meta' | 'turn', ref: string, data: unknown) {
    const aad = ['rollout', id, timestamp, type, ref].join('/')
    const encrypted = seal(aad, JSON.stringify(data)).toString('base64')
    return JSON.stringify({ timestamp, type, payload: { id: ref, encrypted } })
  }

  function sync(state: StoredState) {
    files.check()
    entries ??= loadIndex()
    const next = new Map<string, Entry>()
    const archived = new Map(state.archives?.map(row => [row.conversationId, row.archivedAt]))
    const view = archiveIndex(state.tasks, state.branches ?? [], archived)
    const choices = new Map(state.agentChoices?.map(row => [row.conversationId, row.agentId]))
    const membership = new Map(state.workspaces?.flatMap(group =>
      group.folderIds.map(folder => [folder, group.id] as const)))
    const projectless = state.projects.find(row => row.projectless)?.id
    const checked = new Set<string>()
    function resolve(relative: string) {
      const dir = dirname(relative)
      if (!checked.has(dir)) {
        folder(home, dir)
        checked.add(dir)
      }
      return join(home, relative)
    }
    for (const [id, { branch, tasks }] of groupSessions(state)) {
      const started = branch?.createdAt ?? tasks[0].createdAt
      const timestamp = new Date(started).toISOString()
      const relative = location(id, timestamp, view.hidden.has(id))
      const directory = view.projectOf(id)
      const meta = {
        version: 2,
        projectId: directory && directory !== projectless ? membership.get(directory) ?? directory : null,
        folderId: directory === projectless ? null : directory,
        branch, agentId: choices.get(id),
        archivedAt: archived.get(id), title: view.titleOf(id),
      }
      const hashes = tasks.map(task => {
        const hash = store.taskDigest?.(task.id)
        ensure(hash)
        return hash
      })
      const revision = sign('rollout', [relative, meta, hashes])
      const previous = entries.get(id)
      if (previous?.revision === revision && previous.path === relative &&
          (lastWrite || stamp(resolve(relative)) === previous.stamp)) {
        next.set(id, previous)
        continue
      }
      const path = resolve(relative)
      function* lines(from?: number) {
        if (from === undefined) yield line(id, timestamp, 'session_meta', id, meta)
        for (const task of tasks.slice(from))
          yield line(id, new Date(task.createdAt).toISOString(), 'turn', task.id, task)
      }
      if (previous && previous.path === relative && previous.turns < tasks.length &&
          previous.revision === sign('rollout', [relative, meta, hashes.slice(0, previous.turns)]) &&
          stamp(path) === previous.stamp)
        append(path, previous.stamp, lines(previous.turns))
      else replace(path, lines())
      const updated = tasks.reduce((time, task) => Math.max(time, task.createdAt), started)
      const row = {
        id, path: relative, updated_at: new Date(updated).toISOString(),
        turns: tasks.length, revision, stamp: stamp(path)!,
      }
      next.set(id, { ...row, signature: sign('entry', row) })
    }
    // Only retire files referenced by our authenticated index. Never enumerate
    // or remove arbitrary files under the user's sessions directory.
    for (const [id, old] of entries) {
      if (next.get(id)?.path === old.path) continue
      const path = resolve(old.path)
      if (stamp(path) === old.stamp) unlinkSync(path)
    }
    if (repairIndex || next.size !== entries.size || [...next].some(([id, row]) => row !== entries!.get(id)) || !stamp(index))
      replace(index, [...next.values()].map(entry => JSON.stringify(entry)))
    entries = next
    repairIndex = false
    lastWrite = Date.now()
    pending = undefined
  }

  return {
    sync,
    checkpoint(state: StoredState) {
      pending = state
      if (Date.now() - lastWrite >= 5000) sync(state)
    },
    flush() {
      if (pending) sync(pending)
    },
  }
}
