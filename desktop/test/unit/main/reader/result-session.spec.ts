import { getEventListeners } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import {
  createDiffSession,
  type DiffAuthority,
  type DiffCandidate,
  type DiffSession,
} from '../../../../src/main/reader/projection'
import type { Span } from '../../../../src/main/reader'

const limits = { fileBytes: 8388608, inputBytes: 8388608, ttlMs: 1000, cleanupMs: 300 }
const closed = { state: 'closed' } as const

function stage(a = '', b = '🙂\r\n', spans?: Span[]) {
  const owner = new AbortController(),
    task = new AbortController()
  const viewer = new AbortController(),
    writer = new AbortController()
  let current = true
  const views = new Set<DiffSession>([viewer])
  const permits = vi.fn((s: DiffSession, action: 'view' | 'save') => (action === 'view' ? views.has(s) : s === writer))
  const authority: DiffAuthority = { signal: owner.signal, current: vi.fn(() => current), permits }
  const session = createDiffSession(limits, authority)
  const pair = Object.freeze([Buffer.from(a), Buffer.from(b)] as const)
  expect(session.policy.accepts(pair)).toBe(true)
  const evidence = {
    changed: a !== b,
    spans:
      spans ?? (a === b ? [] : [{ leftStart: 0, leftEnd: pair[0].length, rightStart: 0, rightEnd: pair[1].length }]),
  }
  const value = session.policy.project(evidence, pair)
  for (const bytes of pair) bytes.fill(0)
  return {
    owner,
    task,
    viewer,
    writer,
    views,
    authority,
    permits,
    session,
    value,
    evidence,
    expire() {
      current = false
    },
    commit: () => session.commit(value, closed, task.signal),
  }
}

function deep() {
  return stage(
    'a\n'.repeat(4095),
    'x\na\n'.repeat(4095) + 'x\n',
    Array.from({ length: 4096 }, (_, i) => ({
      leftStart: 2 * i,
      leftEnd: 2 * i,
      rightStart: 4 * i,
      rightEnd: 4 * i + 2,
    })),
  )
}

it('hands B3 an opaque non-Promise, consumes once, and uses the original independent snapshots', async () => {
  const f = stage('甲\n尾\n', '甲\n🙂\n尾\n', [{ leftStart: 4, leftEnd: 4, rightStart: 4, rightEnd: 9 }])
  expect(f.value).not.toBeInstanceOf(Promise)
  expect(Reflect.ownKeys(f.value)).toEqual([])
  expect(Object.getPrototypeOf(f.value)).toBeNull()
  expect(Object.isFrozen(f.value)).toBe(true)
  f.evidence.spans.length = 0
  f.evidence.changed = false
  const first = f.commit()
  await expect(f.commit()).rejects.toThrow()
  const result = await first
  expect(JSON.stringify(result)).toBe('{}')
  await expect(f.commit()).rejects.toThrow()
  expect((await result.page(f.viewer)).rows).toEqual([
    {
      change: 1,
      kind: 'insert',
      original: { after: 1, count: 0 },
      revision: { after: 1, count: 1 },
      side: 'revision',
      line: 2,
      continued: false,
      text: '🙂',
      ending: 'LF',
    },
  ])
  const saved = await result.save(f.writer)
  expect(saved.text).toContain('新版第 2 行　🙂　〔LF〕')
  expect(saved.text).not.toMatch(/[甲尾]/)
  await f.session.close()
})

it('rejects a fabricated or foreign receipt without accepting another pair', async () => {
  const a = stage(),
    b = stage()
  for (const token of [b.value, Object.freeze({}) as DiffCandidate])
    await expect(a.session.commit(token, closed, a.task.signal)).rejects.toThrow()
  await Promise.all([a.session.close(), b.session.close()])
  await expect(a.commit()).rejects.toThrow()
})

it('never publishes after blocked cleanup, expired owner or cancelled task', async () => {
  for (const mode of ['blocked', 'owner', 'task', 'expired']) {
    const f = stage()
    if (mode === 'owner') f.owner.abort()
    if (mode === 'task') f.task.abort()
    if (mode === 'expired') f.expire()
    await expect(
      f.session.commit(f.value, mode === 'blocked' ? { state: 'blocked' } : closed, f.task.signal),
    ).rejects.toThrow()
    await f.session.closed
    expect(f.permits).not.toHaveBeenCalled()
    expect(getEventListeners(f.task.signal, 'abort')).toHaveLength(0)
  }
})

it('detects a hidden equal line during final verification even after input and evidence were changed', async () => {
  const f = stage('a\nb\nc', 'A\nb\nC')
  f.evidence.spans.length = 0
  await expect(f.commit()).rejects.toThrow('文档对比不可用')
  await f.session.closed
})

it('checks deterministic ties and line-comparison budgets before issuing any read methods', async () => {
  const wrong = stage('a\nb\n', 'b\na\n', [
    { leftStart: 0, leftEnd: 0, rightStart: 0, rightEnd: 2 },
    { leftStart: 2, leftEnd: 4, rightStart: 4, rightEnd: 4 },
  ])
  const work = stage(('x'.repeat(16382) + 'a\n').repeat(256), ('x'.repeat(16382) + 'b\n').repeat(256))
  for (const f of [wrong, work]) {
    await expect(f.commit()).rejects.toThrow()
    await f.session.closed
    expect(f.permits).not.toHaveBeenCalled()
  }
})

it.each(['close', 'task', 'owner', 'expired'])(
  'stops during deep validation and drains all scheduled work on %s',
  async (mode) => {
    const f = deep()
    let complete = false
    const result = f.commit().finally(() => {
      complete = true
    })
    await tick()
    await tick()
    expect(complete).toBe(false)
    if (mode === 'close') void f.session.close()
    if (mode === 'task') f.task.abort()
    if (mode === 'owner') f.owner.abort()
    if (mode === 'expired') f.expire()
    await expect(result).rejects.toThrow()
    await f.session.closed
    expect(f.session.close()).toBe(f.session.closed)
    const checks = vi.mocked(f.authority.current).mock.calls.length
    await tick()
    await tick()
    expect(f.authority.current).toHaveBeenCalledTimes(checks)
    expect(f.permits).not.toHaveBeenCalled()
    expect(getEventListeners(f.owner.signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(f.task.signal, 'abort')).toHaveLength(0)
  },
)

it('wipes the staged bytes on abandonment and on success, then the independent change bytes on close', async () => {
  for (const abandoned of [true, false]) {
    const alloc = vi.spyOn(Buffer, 'alloc')
    try {
      const f = stage('', 'w'.repeat(5271))
      const copies = () =>
        alloc.mock.results.filter((e) => e.type === 'return' && e.value.length === 5271).map((e) => e.value as Buffer)
      expect(copies()).toHaveLength(1)
      expect(copies()[0][0]).toBe(119)
      if (!abandoned) {
        await f.commit()
        expect(copies()).toHaveLength(2)
        expect(copies()[0].every((b) => b === 0)).toBe(true)
        expect(copies()[1][0]).toBe(119)
      }
      await f.session.close()
      expect(copies().every((buf) => buf.every((b) => b === 0))).toBe(true)
    } finally {
      alloc.mockRestore()
    }
  }
})

it('yields each page and save chunk, separates purposes and permits only one pull of each kind', async () => {
  const f = stage('', '\n'.repeat(128) + '🙂'.repeat(2200) + '\r\n')
  const r = await f.commit()
  let ticks = 0
  const marker = () =>
    setImmediate(() => {
      ticks++
    })
  marker()
  const first = r.page(f.viewer),
    save = r.save(f.writer)
  await expect(r.page(f.viewer)).rejects.toThrow()
  await expect(r.save(f.writer)).rejects.toThrow()
  const [a, b] = await Promise.all([first, save])
  expect(ticks).toBe(1)
  expect(a.rows).toHaveLength(64)
  await expect(r.page(f.viewer, b.next!)).rejects.toThrow()
  await expect(r.save(f.writer, a.next!)).rejects.toThrow()
  marker()
  expect((await r.page(f.viewer, a.next!)).rows[0].line).toBe(65)
  expect(ticks).toBe(2)
  marker()
  expect((await r.save(f.writer, b.next!)).text).toContain('新版第 65 行')
  expect(ticks).toBe(3)
  await f.session.close()
})

it('withdraws both scheduled reads on owner revocation before returning their data', async () => {
  const f = stage(),
    r = await f.commit()
  const page = r.page(f.viewer),
    chunk = r.save(f.writer)
  f.owner.abort()
  const outcomes = await Promise.allSettled([page, chunk])
  expect(outcomes.map((x) => x.status)).toEqual(['rejected', 'rejected'])
  await f.session.closed
  await expect(r.page(f.viewer)).rejects.toThrow()
})

it('rechecks live authority and action permission across the yield, with no exception text leakage', async () => {
  const f = stage(),
    r = await f.commit()
  const denied = r.save(f.writer)
  f.permits.mockImplementationOnce(() => {
    throw new Error('private')
  })
  await expect(denied).rejects.toThrow('文档对比不可用')
  const page = r.page(f.viewer)
  f.expire()
  await expect(page).rejects.toThrow()
  await f.session.closed
})

it('closing a view drops its pending delivery, not the other session or a fresh trusted view', async () => {
  const f = stage('', 'z'.repeat(4200)),
    r = await f.commit()
  const first = await r.page(f.viewer)
  const page = r.page(f.viewer, first.next!)
  f.viewer.abort()
  await expect(page).rejects.toThrow()
  await expect(r.save(f.writer)).resolves.toMatchObject({ next: expect.anything() })
  const next = new AbortController()
  f.views.add(next)
  await expect(r.page(next, first.next!)).rejects.toThrow()
  expect((await r.page(next)).rows[0].text).toBe('z'.repeat(4096))
  f.writer.abort()
  await expect(r.save(f.writer)).rejects.toThrow()
  await f.session.close()
})

it('retains a confirmed empty result after the temporary commit signal ends', async () => {
  const f = stage('', '')
  const r = await f.commit()
  f.task.abort()
  expect((await r.page(f.viewer)).header.changes).toBe(0)
  expect((await r.save(f.writer)).text).toContain('未发现差异')
  await f.session.close()
})
