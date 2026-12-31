import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { promisify } from 'node:util'
import { AgentError, ensure } from '../../agent/errors'

export type Listener = {
  pid: number
  uid: number
  pgid: number
  start: string
  cwd: string
  name: string
  port: number
  executable?: string
}
type Hit = { pid: number; name: string; port: number }

const LSOF = '/usr/sbin/lsof'
const PS = '/bin/ps'
const run = promisify(execFile)
const TCP = ['-nP', '-w', '-a', '-iTCP', '-sTCP:LISTEN', '-F0pcn']
const CWD = ['-nP', '-w', '-a', '-d', 'cwd', '-F0pn']
const PS_ARGS = ['-ww', '-o', 'pid=,uid=,pgid=,lstart=']
const COMM_ARGS = ['-ww', '-o', 'pid=,comm=']
const PORT = /:(\d+)$/
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/
const COMM_LINE = /^\s*(\d+)\s+(.+?)\s*$/
const DARWIN_MSG = '当前系统不支持进程发现'
const MAX_NAME = 256
const MAX_CWD = 4096
const CTRL = /[\p{Cc}\p{Cf}]/u

function ctl(p: string): boolean {
  return CTRL.test(p)
}

const validName = (name: string): boolean => name.length > 0 && name.length <= MAX_NAME && !ctl(name)
const validCwd = (cwd: string): boolean => cwd.length > 0 && cwd.length <= MAX_CWD && cwd.startsWith('/') && !ctl(cwd)
const stripNl = (raw: string): string => (raw.startsWith('\n') ? raw.slice(1) : raw)

async function exec(file: string, args: string[], signal: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  ensure(!signal.aborted, '操作已取消')
  const options = { env: { LC_ALL: file === LSOF ? 'en_US.UTF-8' : 'C' }, signal, timeout: 3500, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' as const }
  try {
    const { stdout, stderr } = await run(file, args, options)
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { code?: string | number; stdout?: string; stderr?: string }
    if (e.name === 'AbortError' || e.code === 'ABORT_ERR') throw new AgentError('操作已取消')
    if (typeof e.code === 'number') return { code: e.code, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') }
    throw new AgentError('系统命令执行失败')
  }
}

// 按 NUL 拆分，仅去掉字段开头的首个换行；保持当前 pid 到下一个 p 字段。
function parseTcp(stdout: string): Hit[] {
  const out: Hit[] = []
  let pid = 0
  let name = ''
  for (const raw of stdout.split('\0')) {
    const field = stripNl(raw)
    if (field.length === 0) continue
    const v = field.slice(1)
    if (field[0] === 'p') {
      pid = /^\d+$/.test(v) ? Number(v) : 0
    } else if (field[0] === 'c') {
      name = v
    } else if (field[0] === 'n' && pid > 0) {
      const m = PORT.exec(v)
      if (m !== null) {
        const port = Number(m[1])
        if (port > 0 && port <= 65535) out.push({ pid, name, port })
      }
    }
  }
  return out
}

async function lsofTcp(args: string[], signal: AbortSignal): Promise<Hit[]> {
  const r = await exec(LSOF, args, signal)
  if (r.code === 0) {
    const hits = parseTcp(r.stdout)
    ensure(hits.length > 0, '无法解析端口监听进程')
    return hits
  }
  ensure(r.code === 1 && r.stdout === '' && r.stderr === '', '系统命令失败，已拒绝操作')
  return []
}

export function parseCwd(stdout: string): Map<number, string> {
  const map = new Map<number, string>()
  let pid = 0
  for (const raw of stdout.split('\0')) {
    const field = stripNl(raw)
    if (field.length === 0) continue
    if (field[0] === 'p') pid = /^\d+$/.test(field.slice(1)) ? Number(field.slice(1)) : 0
    else if (field[0] === 'n' && pid > 0) {
      const cwd = field.slice(1)
      if (cwd.length > 0) map.set(pid, cwd)
    }
  }
  return map
}

type Proc = { uid: number; pgid: number; start: string }

function parsePs(stdout: string): Map<number, Proc> {
  const map = new Map<number, Proc>()
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const m = PS_LINE.exec(line)
    ensure(m !== null, '无法解析系统进程信息')
    const pid = Number(m[1])
    const uid = Number(m[2])
    const pgid = Number(m[3])
    const start = m[4] ?? ''
    ensure(pid > 0 && pgid >= 0 && start.length > 0, '无法解析系统进程信息')
    map.set(pid, { uid, pgid, start })
  }
  return map
}

async function resolve(p: string): Promise<string | undefined> {
  if (p.length === 0) return undefined
  return realpath(p).catch(() => undefined)
}

const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`)

function parseComm(stdout: string): Map<number, string> {
  const map = new Map<number, string>()
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const m = COMM_LINE.exec(line)
    ensure(m !== null, '无法解析进程信息')
    const pid = Number(m[1])
    const executable = m[2] ?? ''
    ensure(pid > 0, '无法解析进程信息')
    if (executable.length > 0 && !ctl(executable)) map.set(pid, executable)
  }
  return map
}

export async function discover(root: string, signal: AbortSignal): Promise<Listener[]> {
  ensure(process.platform === 'darwin', DARWIN_MSG)
  ensure(!signal.aborted, '操作已取消')
  const realRoot = await resolve(root)
  ensure(realRoot !== undefined, '项目目录无效')
  const uid = process.getuid?.()
  ensure(uid !== undefined, '无法确定当前用户')
  const self = process.pid
  const parent = process.ppid
  const hits = (await lsofTcp([...TCP, '-u', String(uid)], signal)).filter(
    (h) => h.pid > 0 && h.pid !== self && h.pid !== parent && h.port > 0 && validName(h.name),
  )
  const pids = [...new Set(hits.map((h) => h.pid))]
  if (pids.length === 0) return []
  const list = pids.join(',')
  const [cRes, pRes, eRes] = await Promise.all([
    exec(LSOF, [...CWD, '-p', list], signal),
    exec(PS, [...PS_ARGS, '-p', list], signal),
    exec(PS, [...COMM_ARGS, '-p', list], signal),
  ])
  const cwds = cRes.code === 0 ? parseCwd(cRes.stdout) : new Map<number, string>()
  const procs = pRes.code === 0 ? parsePs(pRes.stdout) : new Map<number, Proc>()
  const exes = eRes.code === 0 ? parseComm(eRes.stdout) : new Map<number, string>()
  const out: Listener[] = []
  for (const h of hits) {
    if (h.pid === self || h.pid === parent) continue
    if (!validName(h.name)) continue
    const proc = procs.get(h.pid)
    const raw = cwds.get(h.pid)
    if (proc === undefined || raw === undefined) continue
    if (proc.uid !== uid) continue
    if (!validCwd(raw)) continue
    const cwd = await resolve(raw)
    if (cwd === undefined || !validCwd(cwd) || !inside(realRoot, cwd)) continue
    const executable = exes.get(h.pid)
    out.push({
      pid: h.pid,
      uid: proc.uid,
      pgid: proc.pgid,
      start: proc.start,
      cwd,
      name: h.name,
      port: h.port,
      ...(executable !== undefined ? { executable } : {}),
    })
  }
  return out
}

export async function currentListener(port: number, signal: AbortSignal): Promise<Listener | undefined> {
  ensure(process.platform === 'darwin', DARWIN_MSG)
  ensure(!signal.aborted, '操作已取消')
  ensure(Number.isInteger(port) && port > 0 && port <= 65535, '端口号无效')
  const hits = await lsofTcp(TCP.map((a) => (a === '-iTCP' ? `-iTCP:${port}` : a)), signal)
  if (hits.length === 0) return undefined
  const matched = hits.filter((h) => h.port === port)
  if (matched.length === 0) throw new AgentError('无法解析端口监听进程')
  const allPids = new Set([...hits, ...matched].map((h) => h.pid))
  ensure(allPids.size === 1, '端口被多个进程监听，已拒绝操作')
  const pid = [...allPids][0] ?? 0
  ensure(pid > 1 && pid !== process.pid && pid !== process.ppid, '拒绝对本进程执行此操作')
  const names = new Set(matched.map((h) => h.name))
  ensure(names.size === 1, '无法确认进程信息，已拒绝操作')
  const name = [...names][0] ?? ''
  ensure(validName(name), '无法确认进程信息，已拒绝操作')
  const [pidStr] = [...allPids]
  const others = await lsofTcp([...TCP, '-p', String(pidStr)], signal)
  const ports = new Set(others.filter((h) => h.pid === pid).map((h) => h.port))
  ensure(ports.size === 1 && ports.has(port), '该进程监听多个端口，已拒绝操作')
  const p = String(pid)
  const [cRes, pRes] = await Promise.all([exec(LSOF, [...CWD, '-p', p], signal), exec(PS, [...PS_ARGS, '-p', p], signal)])
  ensure(cRes.code === 0 && pRes.code === 0, '无法确认进程信息，已拒绝操作')
  const raw = parseCwd(cRes.stdout).get(pid)
  const proc = parsePs(pRes.stdout).get(pid)
  ensure(raw !== undefined && proc !== undefined && validCwd(raw), '无法读取进程工作目录')
  ensure(proc.uid === process.getuid?.(), '无法确认进程信息，已拒绝操作')
  ensure(proc.start.length > 0, '无法确认进程信息，已拒绝操作')
  const cwd = await resolve(raw)
  ensure(cwd !== undefined && validCwd(cwd), '无法读取进程工作目录')
  return { pid, uid: proc.uid, pgid: proc.pgid, start: proc.start, cwd, name, port }
}

export function sameListener(a: Listener, b: Listener): boolean {
  return a.pid === b.pid && a.uid === b.uid && a.start === b.start && a.cwd === b.cwd && a.port === b.port && a.pgid === b.pgid && a.name === b.name
}

export async function originalAlive(identity: Listener, signal: AbortSignal): Promise<boolean> {
  const r = await exec(PS, [...PS_ARGS, '-p', String(identity.pid)], signal)
  if (r.code === 1 && r.stdout.trim() === '' && r.stderr.trim() === '') return false
  ensure(r.code === 0, '系统命令失败，已拒绝操作')
  const proc = parsePs(r.stdout).get(identity.pid)
  ensure(proc !== undefined, '无法确认进程信息，已拒绝操作')
  return proc.uid === identity.uid && proc.start === identity.start
}

export function runPs(args: string[], signal: AbortSignal) {
  return exec(PS, args, signal)
}

export function runLsof(args: string[], signal: AbortSignal) {
  return exec(LSOF, args, signal)
}
