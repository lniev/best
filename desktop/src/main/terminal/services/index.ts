import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { DevService, DevServiceRequest, DevServiceResult } from '@best/contracts'
import type { ServicePresentation } from '../../local-host/prompt'
import { AgentError, ensure } from '../../agent/errors'
import { currentListener, discover, sameListener, type Listener } from './discovery'
import { launch, retireExternal, waitForReady, type Running } from './runner'
import { directoryId, registry, type Row } from './registry'

interface Scope {
  root: string
  signal: AbortSignal
  check(): void
  confirm(title: string, detail: string, signal: AbortSignal, service: ServicePresentation): Promise<boolean>
}
type Managed = { run: Running; listener?: Listener; failed: boolean }
type Project = { project: AbortController; managed: Map<string, Managed>; ids: Map<string, Listener>; rows: Row[] }
type Ctx = { scope: Scope; root: string; signal: AbortSignal; id: string; p: Project; rows: Row[]; check(): void }

export function createTerminalServices({ directory }: { directory: string }) {
  const store = registry(directory)
  const projects = new Map<string, Project>()
  const closed = new AbortController()
  let tail: Promise<unknown> = Promise.resolve()
  const asError = (e: unknown) => e instanceof AgentError ? e : new AgentError('服务操作失败', { cause: e })
  const guard = (ctx: Pick<Ctx, 'scope' | 'signal'>) => {
    ctx.scope.check()
    ensure(!ctx.scope.signal.aborted && !ctx.signal.aborted, '操作已取消')
  }
  const inRoot = (cwd: string, root: string) => cwd === root || cwd.startsWith(`${root}/`)
  const view = (row: Row, state: DevService['state'], canReadLogs: boolean): DevService =>
    ({ id: row.id, port: row.port, name: row.name, cwd: row.cwd, command: row.command, source: 'managed', state, canReadLogs })
  const get = (projectId: string): Project => {
    let p = projects.get(projectId)
    if (!p) projects.set(projectId, p = { project: new AbortController(), managed: new Map(), ids: new Map(), rows: [] })
    return p
  }
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn)
    tail = next.catch(() => {})
    return next
  }
  const list = async (c: Ctx): Promise<DevServiceResult> => {
    const oldIds = c.p.ids
    const ids = new Map<string, Listener>()
    try {
      const found = await discover(c.root, c.signal)
      guard(c)
      const seen = new Map<number, Listener>()
      for (const l of found) if (!seen.has(l.port)) seen.set(l.port, l)
      const out: DevService[] = []
      for (const row of c.rows) {
        const m = c.p.managed.get(row.id)
        const cur = await currentListener(row.port, c.signal).catch(() => null)
        guard(c)
        const expected = m?.listener ?? row.firstOriginal
        let state: DevService['state']
        if (cur === null) state = 'occupied'
        else if (cur !== undefined) state = expected !== undefined && sameListener(cur, expected) ? 'running' : 'occupied'
        else if (m?.failed) state = 'failed'
        else if (!m?.listener && m?.run.alive()) state = 'starting'
        else state = 'stopped'
        out.push(view(row, state, m !== undefined))
      }
      for (const l of seen.values()) {
        if (c.rows.some(r => r.port === l.port)) continue
        const extId = Array.from(oldIds).find(([, item]) => sameListener(item, l))?.[0] ?? randomUUID()
        ids.set(extId, l)
        out.push({ id: extId, port: l.port, name: l.name, cwd: l.cwd, command: l.executable, source: 'external', state: 'running', canReadLogs: false })
      }
      const services: DevService[] = []
      let size = 2
      for (const s of out) {
        const n = JSON.stringify(s).length + 1
        if (services.length >= 100 || size + n > 32768) break
        size += n
        services.push(s)
      }
      return { services }
    } finally { c.p.ids = ids }
  }
  const register = async (c: Ctx, id: string, cmd: string): Promise<DevServiceResult> => {
    const orig = c.p.ids.get(id)
    ensure(orig, '未找到已发现的服务，请刷新列表')
    const cur = await currentListener(orig.port, c.signal)
    guard(c)
    ensure(cur && sameListener(cur, orig), '服务已变化，请刷新后重试')
    ensure(c.p.rows.every(r => r.port !== cur.port), '该端口已登记')
    const cwd = realpathSync(cur.cwd)
    ensure(inRoot(cwd, c.root), '服务目录不在本项目内')
    ensure(cmd.trim().length > 0 && cmd.length <= 4096 && !/[\p{Cc}\p{Cf}]/u.test(cmd), '服务启动命令无效')
    const rootId = directoryId(c.root)
    const cwdId = directoryId(cwd)
    c.check()
    const ok = await c.scope.confirm(
      '允许 Agent 重启此服务？',
      '本次仅登记，不会重启。此后本项目的 Agent 可用你的 macOS 登录 Shell 在上述目录重启服务。',
      c.signal,
      { name: cur.name, port: cur.port, cwd, command: cmd },
    )
    guard(c)
    ensure(ok, '已取消登记')
    const again = await currentListener(cur.port, c.signal)
    guard(c)
    ensure(again && sameListener(again, cur), '服务已变化，请刷新后重试')
    ensure(realpathSync(again.cwd) === cwd, '服务目录已变化')
    ensure(directoryId(c.root) === rootId && directoryId(cwd) === cwdId, '目录身份已变化')
    ensure(c.p.rows.every(r => r.port !== again.port), '该端口已登记')
    const row: Row = { id, name: again.name, port: again.port, cwd, command: cmd, rootId, cwdId, firstOriginal: again }
    const rows = [...c.rows, row]
    store.save(c.id, rows)
    c.rows = rows
    c.p.ids.delete(id)
    return { service: view(row, 'running', false) }
  }
  const restart = async (c: Ctx, id: string): Promise<DevServiceResult> => {
    const row = c.rows.find(r => r.id === id)
    ensure(row, '未找到该服务')
    const check = () => {
      guard(c)
      ensure(inRoot(row.cwd, c.root) && realpathSync(row.cwd) === row.cwd && directoryId(c.root) === row.rootId && directoryId(row.cwd) === row.cwdId, '服务目录已变化')
    }
    check()
    const m = c.p.managed.get(id)
    const cur = await currentListener(row.port, c.signal)
    guard(c)
    if (cur) {
      const owned = (row.firstOriginal && sameListener(cur, row.firstOriginal)) || (!!m && m.run.alive() && !!m.listener && sameListener(cur, m.listener))
      ensure(owned, '端口被占用，无法重启')
      if (!m) {
        ensure(!!row.firstOriginal && sameListener(cur, row.firstOriginal), '端口已被占用，无法重启')
        await retireExternal(cur, c.signal, check)
        guard(c)
      }
    }
    else if (row.firstOriginal) {
      await retireExternal(row.firstOriginal, c.signal, check)
      check()
    }
    if (m) {
      check()
      await m.run.stop()
      guard(c)
    }
    ensure(!(await currentListener(row.port, c.signal)), '端口仍被占用，无法重启')
    check()
    delete row.firstOriginal
    store.save(c.id, c.rows)
    const record: Managed = { run: undefined!, failed: false }
    record.run = launch(row.cwd, row.command, ended => { if (record.run === ended) record.failed = true })
    c.p.managed.set(id, record)
    try {
      record.listener = await waitForReady(record.run, row.port, c.signal, check)
      guard(c)
      check()
      ensure(record.listener.port === row.port && inRoot(record.listener.cwd, c.root), '服务目录已变化')
      return { service: view(row, 'running', true) }
    } catch (e) {
      record.failed = true
      await record.run.stop()
      throw e
    }
  }
  const drain = async (p: Project, extra: () => void): Promise<void> => {
    const all = [...p.managed.values()]
    p.managed.clear()
    p.ids.clear()
    let first: unknown
    for (const m of all) try { await m.run.stop() } catch (e) { first ??= e }
    try { extra() } catch (e) { first ??= e }
    if (first) throw first
  }
  const request = (req: DevServiceRequest, scope: Scope): Promise<DevServiceResult> => {
    const p = get(req.projectId)
    const signal = AbortSignal.any([scope.signal, p.project.signal, closed.signal])
    return enqueue(async () => {
      try {
        const root = realpathSync(scope.root)
        const c: Ctx = { scope, root, signal, id: req.projectId, p, rows: [], check() { guard(c); ensure(realpathSync(scope.root) === root, '项目目录已变化') } }
        c.check()
        c.rows = p.rows = store.read(req.projectId)
        if (req.op === 'list') return await list(c)
        if (req.op === 'register') return await register(c, req.serviceId, req.command)
        if (req.op === 'restart') return await restart(c, req.serviceId)
        if (req.op === 'logs') {
          const m = p.managed.get(req.serviceId)
          const output = m?.run.output()
          return { output: output !== undefined ? output : '该服务由外部进程提供，尚未由本应用托管，暂无法读取日志' }
        }
        ensure(req.op === 'forget', '不支持的服务操作')
        const m = p.managed.get(req.serviceId)
        p.ids.delete(req.serviceId)
        if (m) {
          p.managed.delete(req.serviceId)
          await m.run.stop()
          guard(c)
        }
        const was = c.rows.some(r => r.id === req.serviceId)
        c.rows = c.rows.filter(r => r.id !== req.serviceId)
        p.rows = c.rows
        if (!was) return {}
        store.save(req.projectId, c.rows)
        return {}
      } catch (e) { throw asError(e) }
    })
  }
  const createListenerMatcher = (projectId: string) => {
    const initial = projects.get(projectId)?.project
    let rows: Row[] | undefined
    return (listener: Listener): string | undefined => {
      try {
        if (closed.signal.aborted || initial?.signal.aborted) return undefined
        const p = projects.get(projectId)
        if (p?.project.signal.aborted) return undefined
        rows ??= store.read(projectId)
        if (p) {
          for (const [id, item] of p.ids) {
            if (rows.some(row => row.port === item.port)) p.ids.delete(id)
          }
        }
        for (const row of rows) {
          const expected = p?.managed.get(row.id)?.listener ?? row.firstOriginal
          if (expected && sameListener(expected, listener)) return row.id
        }
        if (rows.some(row => row.port === listener.port)) return undefined
        const target = p ?? get(projectId)
        for (const [id, item] of target.ids) {
          if (item.port === listener.port && !sameListener(item, listener)) target.ids.delete(id)
        }
        for (const [id, item] of target.ids) if (sameListener(item, listener)) return id
        const id = randomUUID()
        target.ids.set(id, listener)
        while (target.ids.size > 100) {
          const oldest = target.ids.keys().next().value
          if (oldest === undefined) break
          target.ids.delete(oldest)
        }
        return id
      } catch {
        return undefined
      }
    }
  }
  const revoke = (projectId: string) => {
    const p = get(projectId)
    p.project.abort()
    return enqueue(async () => {
      try { await drain(p, () => { store.save(projectId, []); p.rows = [] }) } catch (e) { throw asError(e) }
      projects.delete(projectId)
    })
  }
  const stop = (): Promise<void> => {
    closed.abort()
    return enqueue(async () => {
      let first: unknown
      for (const p of projects.values()) {
        p.project.abort()
        await drain(p, () => {}).catch(e => { first ??= e })
      }
      if (first) throw asError(first)
    })
  }
  return { request, revoke, stop, createListenerMatcher }
}
