import { realpath } from 'node:fs/promises'
import { AgentError, ensure } from '../../agent/errors'
import { discover, parseCwd, runLsof, runPs } from '../services/discovery'
import type { Listener } from '../services/discovery'
import { redactTerminalLine } from './output'

// Process table parsing and foreground pgrp / descendant matching adapted from Orca
// src/main/pty/process-retirement/pty-process-table-parser.ts and
// src/main/providers/foreground/posix-pane-fingerprint.ts
// (MIT, desktop/third-party/orca-LICENSE.txt).

type Inspection = {
  cwd?: string
  command?: string
  state: 'idle' | 'running' | 'unknown'
  ports: number[]
  serviceIds?: string[]
}
type ProcessRow = {
  pid: number
  ppid: number
  pgid: number
  tpgid: number
  uid: number
  stat: string
  startedAt: string
}

const PS_TREE_ARGS = ['-ax', '-o', 'pid=,ppid=,pgid=,tpgid=,uid=,stat=,lstart=']
const PS_COMMAND_ARGS = ['-ww', '-o', 'pid=,uid=,pgid=,lstart=,command=']
const LSOF_CWD_ARGS = ['-nP', '-w', '-b', '-O', '-a', '-d', 'cwd', '-F0pn']
const TREE_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\d+)\s+(\S+)\s+(\D.*?)\s*$/
const COMMAND_LINE =
  /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\S+\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/
const MAX_SHELL_PIDS = 32
const MAX_ROWS = 8192
const MAX_COMMAND = 4096
const MAX_CWD = 4096
const CTRL = /[\p{Cc}\p{Cf}]/u
const SENSITIVE_FLAG =
  /(^|\s)(--?[-\w]*(?:pass(?:word|wd)?|secret|token|api[-_]?key|credential|authorization)[-\w]*)(?=\s|=|:|$)/i

const normalizeStart = (value: string): string => value.replace(/\s+/g, ' ').trim()
const isZombie = (row: ProcessRow): boolean => row.stat.startsWith('Z')
const validPath = (value: string): boolean =>
  value.length > 0 && value.length <= MAX_CWD && value.startsWith('/') && !CTRL.test(value)
const inside = (root: string, value: string): boolean =>
  value === root || value.startsWith(root.endsWith('/') ? root : `${root}/`)

function isCancelled(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (error instanceof Error &&
      (error.name === 'AbortError' || error.message === '操作已取消'))
  )
}

function parseProcessTable(output: string): ProcessRow[] | null {
  const rows: ProcessRow[] = []
  const seen = new Set<number>()
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = TREE_LINE.exec(line)
    if (!match || rows.length >= MAX_ROWS) return null
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const pgid = Number(match[3])
    const tpgid = Number(match[4])
    const uid = Number(match[5])
    const stat = match[6] ?? ''
    const startedAt = normalizeStart(match[7] ?? '')
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(ppid) ||
      ppid < 0 ||
      !Number.isSafeInteger(pgid) ||
      pgid < 0 ||
      !Number.isSafeInteger(tpgid) ||
      tpgid < -1 ||
      !Number.isSafeInteger(uid) ||
      uid < 0 ||
      stat.length === 0 ||
      !/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s/.test(startedAt) ||
      !Number.isFinite(Date.parse(startedAt)) ||
      seen.has(pid)
    ) {
      return null
    }
    seen.add(pid)
    rows.push({ pid, ppid, pgid, tpgid, uid, stat, startedAt })
  }
  return rows
}

type CommandRow = { uid: number; pgid: number; startedAt: string; command: string }

function parseCommands(stdout: string): Map<number, CommandRow> {
  const commands = new Map<number, CommandRow>()
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = COMMAND_LINE.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const uid = Number(match[2])
    const pgid = Number(match[3])
    const startedAt = normalizeStart(match[4] ?? '')
    const command = match[5] ?? ''
    if (
      !Number.isSafeInteger(pid) ||
      !Number.isSafeInteger(uid) ||
      !Number.isSafeInteger(pgid) ||
      !command
    ) {
      continue
    }
    if (!commands.has(pid)) commands.set(pid, { uid, pgid, startedAt, command })
  }
  return commands
}

function clipText(text: string, limit: number): string {
  return text.slice(0, limit).toWellFormed()
}

function cleanCommand(raw: string): string {
  const clean = raw
    .slice(0, MAX_COMMAND * 2)
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const match = SENSITIVE_FLAG.exec(clean)
  if (!match) return clipText(redactTerminalLine(clean), MAX_COMMAND)
  const flagStart = match.index + (match[1]?.length ?? 0)
  const prefix = redactTerminalLine(clean.slice(0, match.index))
  return clipText(`${prefix}${clean.slice(match.index, flagStart)}${match[2] ?? ''} [REDACTED]`, MAX_COMMAND)
}

async function projectCwd(raw: string | undefined, realRoot: string | undefined): Promise<string | undefined> {
  if (!raw || !realRoot || !validPath(raw)) return undefined
  const resolved = await realpath(raw).catch(() => undefined)
  if (!resolved || !validPath(resolved) || !inside(realRoot, resolved)) return undefined
  return resolved
}

function validListener(listener: Listener, uid: number): boolean {
  return (
    Number.isSafeInteger(listener.pid) &&
    listener.pid > 0 &&
    listener.uid === uid &&
    Number.isSafeInteger(listener.pgid) &&
    listener.pgid > 0 &&
    Number.isSafeInteger(listener.port) &&
    listener.port > 0 &&
    listener.port <= 65535 &&
    typeof listener.start === 'string'
  )
}

export async function inspectTerminals(
  root: string,
  shellPids: number[],
  signal: AbortSignal,
  match?: (listener: Listener) => string | undefined,
): Promise<Map<number, Inspection>> {
  ensure(!signal.aborted, '操作已取消')
  const pids: number[] = []
  const seenPids = new Set<number>()
  for (const pid of shellPids) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || seenPids.has(pid)) continue
    seenPids.add(pid)
    pids.push(pid)
  }
  const result = new Map<number, Inspection>()
  for (const pid of pids) result.set(pid, { state: 'unknown', ports: [] })
  if (pids.length === 0) return result

  const activePids = pids.slice(0, MAX_SHELL_PIDS)
  const uid = process.getuid?.()
  const canInspectTree = process.platform === 'darwin' && uid !== undefined
  const listenersPromise: Promise<Listener[]> = discover(root, signal).catch((error: unknown) => {
    if (isCancelled(error, signal)) throw new AgentError('操作已取消')
    return []
  })
  const treePromise: Promise<ProcessRow[] | null> = canInspectTree
    ? runPs(PS_TREE_ARGS, signal)
        .then((output) => (output.code === 0 ? parseProcessTable(output.stdout) : null))
        .catch((error: unknown) => {
          if (isCancelled(error, signal)) throw new AgentError('操作已取消')
          return null
        })
    : Promise.resolve(null)
  const rootPromise = realpath(root).catch(() => undefined)
  const [listeners, rows, realRoot] = await Promise.all([listenersPromise, treePromise, rootPromise])
  ensure(!signal.aborted, '操作已取消')
  if (!rows || !realRoot || uid === undefined) return result

  const byPid = new Map<number, ProcessRow>()
  const children = new Map<number, ProcessRow[]>()
  for (const row of rows) {
    byPid.set(row.pid, row)
    const siblings = children.get(row.ppid)
    if (siblings) siblings.push(row)
    else children.set(row.ppid, [row])
  }
  const trustedListener = (listener: Listener): boolean => {
    if (!validListener(listener, uid)) return false
    const row = byPid.get(listener.pid)
    return (
      !!row &&
      row.uid === uid &&
      !isZombie(row) &&
      row.pgid === listener.pgid &&
      normalizeStart(row.startedAt) === normalizeStart(listener.start)
    )
  }
  const portProcesses = new Map<number, Set<string>>()
  for (const listener of listeners) {
    if (!trustedListener(listener)) continue
    const key = `${listener.pid}:${normalizeStart(listener.start)}`
    const processes = portProcesses.get(listener.port)
    if (processes) processes.add(key)
    else portProcesses.set(listener.port, new Set([key]))
  }

  const candidateByShell = new Map<number, number>()
  const cwdTargetByShell = new Map<number, number>()
  for (const pid of activePids) {
    const entry = result.get(pid)!
    const rootRow = byPid.get(pid)
    if (
      !rootRow ||
      rootRow.uid !== uid ||
      rootRow.pgid <= 0 ||
      rootRow.tpgid <= 0 ||
      isZombie(rootRow)
    ) {
      continue
    }

    const subtree = new Map<number, number>()
    subtree.set(rootRow.pid, 0)
    const queue: ProcessRow[] = [rootRow]
    for (let index = 0; index < queue.length; index++) {
      const current = queue[index]!
      const depth = subtree.get(current.pid)!
      for (const child of children.get(current.pid) ?? []) {
        if (subtree.has(child.pid)) continue
        subtree.set(child.pid, depth + 1)
        queue.push(child)
      }
    }
    const descendants = queue.slice(1)
    const foreground = descendants.filter(
      (row) => !isZombie(row) && row.pgid === rootRow.tpgid,
    )
    const trustedForeground = foreground.filter((row) => row.uid === uid)
    const untrustedForeground = trustedForeground.length !== foreground.length

    let state: Inspection['state'] = 'unknown'
    if (!untrustedForeground && trustedForeground.length > 0) {
      state = 'running'
      const leader = trustedForeground.find((row) => row.pid === rootRow.tpgid)
      const candidate =
        leader ??
        trustedForeground
          .slice()
          .sort((a, b) => (subtree.get(a.pid)! - subtree.get(b.pid)!) || a.pid - b.pid)[0]
      if (candidate) {
        candidateByShell.set(pid, candidate.pid)
        cwdTargetByShell.set(pid, candidate.pid)
      }
    } else if (!untrustedForeground && rootRow.tpgid === rootRow.pgid) {
      state = 'idle'
      cwdTargetByShell.set(pid, rootRow.pid)
    }
    entry.state = state

    const ports = new Set<number>()
    const serviceIds = new Map<number, string>()
    const matchedPorts = new Set<number>()
    for (const listener of listeners) {
      if (!trustedListener(listener) || !subtree.has(listener.pid)) continue
      ports.add(listener.port)
      if (
        !match ||
        matchedPorts.has(listener.port) ||
        portProcesses.get(listener.port)?.size !== 1
      ) {
        continue
      }
      matchedPorts.add(listener.port)
      try {
        const serviceId = match(listener)
        if (serviceId && serviceId.length <= 128) serviceIds.set(listener.port, serviceId)
      } catch {
        /* 无法关联服务时仅保留端口 */
      }
    }
    if (ports.size > 0) entry.ports = [...ports].sort((a, b) => a - b)
    if (serviceIds.size > 0) {
      const ids = new Set<string>()
      for (const [, id] of [...serviceIds].sort((a, b) => a[0] - b[0])) ids.add(id)
      entry.serviceIds = [...ids].slice(0, 100)
    }
  }

  const cwdPids = [...new Set(cwdTargetByShell.values())]
  ensure(!signal.aborted, '操作已取消')

  const cwds: Map<number, string> =
    cwdPids.length === 0
      ? new Map<number, string>()
      : await runLsof([...LSOF_CWD_ARGS, '-p', cwdPids.join(',')], signal)
          .then((output) =>
            output.code === 0 || output.stdout.length > 0
              ? parseCwd(output.stdout)
              : new Map<number, string>(),
          )
          .catch((error: unknown) => {
            if (isCancelled(error, signal)) throw new AgentError('操作已取消')
            return new Map<number, string>()
          })
  ensure(!signal.aborted, '操作已取消')
  const rawPaths = new Map<string, Promise<string | undefined>>()
  const resolved = await Promise.all(
    [...cwdTargetByShell].map(async ([shellPid, targetPid]) => {
      const raw = cwds.get(targetPid)
      if (!raw) return [shellPid, undefined] as const
      let pending = rawPaths.get(raw)
      if (!pending) {
        pending = projectCwd(raw, realRoot)
        rawPaths.set(raw, pending)
      }
      return [shellPid, await pending] as const
    }),
  )
  ensure(!signal.aborted, '操作已取消')
  const commandTargets = new Map<number, number>()
  for (const [shellPid, cwd] of resolved) {
    if (!cwd) continue
    result.get(shellPid)!.cwd = cwd
    const candidatePid = candidateByShell.get(shellPid)
    if (candidatePid !== undefined) commandTargets.set(shellPid, candidatePid)
  }
  const commandPids = [...new Set(commandTargets.values())]
  if (commandPids.length > 0) {
    const commands = await runPs([...PS_COMMAND_ARGS, '-p', commandPids.join(',')], signal)
      .then((output) => parseCommands(output.stdout))
      .catch((error: unknown) => {
        if (isCancelled(error, signal)) throw new AgentError('操作已取消')
        return new Map<number, CommandRow>()
      })
    ensure(!signal.aborted, '操作已取消')
    for (const [shellPid, candidatePid] of commandTargets) {
      const fresh = commands.get(candidatePid)
      const initial = byPid.get(candidatePid)
      if (
        !fresh ||
        !initial ||
        fresh.uid !== initial.uid ||
        fresh.uid !== uid ||
        fresh.pgid !== initial.pgid ||
        fresh.startedAt !== initial.startedAt
      ) {
        continue
      }
      const command = cleanCommand(fresh.command)
      if (command) result.get(shellPid)!.command = command
    }
  }
  return result
}
