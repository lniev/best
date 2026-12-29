import { createHash } from 'node:crypto'
import { setImmediate as turn } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { createDiffSession, type DiffSession } from '../../../../src/main/reader/projection'
import {
  saveDiff,
  type NativeSave,
  type Publication,
  type SaveAuthority,
  type SaveIdentity,
} from '../../../../src/main/reader/save-diff'

const id = (inode: bigint, device = 2n) => Object.freeze({ device, inode })
const originals = Object.freeze([id(1n), id(2n)] as const)
const closed = { state: 'closed' } as const
const blocked = { state: 'blocked' } as const
const saved = { state: 'saved', cleanup: closed }
const refused = { state: 'refused', cleanup: closed }
const cancelled = { state: 'cancelled', cleanup: closed }
const failed = { state: 'failed', cleanup: closed }
const unknown = { state: 'unknown', cleanup: blocked }

async function fixture(existing: SaveIdentity | null = null, text = '甲 🙂\n') {
  const login = new AbortController(),
    action = new AbortController()
  const session = Object.freeze({ signal: action.signal })
  const views = new Set<DiffSession>([session])
  let active = true,
    granted = true
  const owner = createDiffSession(
    { fileBytes: 8388608, inputBytes: 8388608, ttlMs: 500, cleanupMs: 500 },
    {
      signal: login.signal,
      current: () => active,
      permits: (s, a) => granted && a === 'save' && views.has(s),
    },
  )
  const pair = [Buffer.alloc(0), Buffer.from(text)] as const
  expect(owner.policy.accepts(pair)).toBe(true)
  const spans = text ? [{ leftStart: 0, leftEnd: 0, rightStart: 0, rightEnd: pair[1].length }] : []
  const receipt = owner.policy.project({ changed: !!text, spans }, pair)
  pair[1].fill(0)
  const result = await owner.commit(receipt, closed, new AbortController().signal)
  const request = Object.freeze({ result, session, originals })
  const target = Object.freeze({ existing }),
    approval = Object.freeze({})
  const writes: Buffer[] = [],
    loans: Uint8Array[] = [],
    positions: number[] = []
  const events: string[] = []
  const released: Publication[] = []
  const seals: { byteLength: number; sha256: string }[] = []
  let live = true
  const native: NativeSave = {
    async select() {
      events.push('select')
      return target
    },
    async confirm(t) {
      events.push('confirm')
      return t === target ? approval : null
    },
    current(t, p) {
      return live && target === t && (p === null || p === approval)
    },
    async stage(t, p) {
      events.push('stage')
      if (t !== target || p !== (existing ? approval : null)) throw new Error('wrong selection')
    },
    async write(bytes, position) {
      positions.push(position)
      loans.push(bytes)
      const n = Math.min(31, bytes.length)
      writes.push(Buffer.from(bytes.subarray(0, n)))
      return n
    },
    async seal(byteLength, sha256) {
      events.push('seal')
      seals.push({ byteLength, sha256 })
    },
    publish(t, p, authorize) {
      events.push('publish')
      if (t !== target || p !== (existing ? approval : null)) throw new Error('wrong target')
      return authorize() ? 'committed' : 'unchanged'
    },
    async release(status) {
      released.push(status)
      return closed
    },
  }
  const authority: SaveAuthority = {
    current: (r) => r === request && active && granted && !login.signal.aborted,
    claim: (r) => (r === request ? native : null),
    block: vi.fn(),
  }
  return {
    request,
    authority,
    owner,
    action,
    login,
    approval,
    target,
    views,
    native,
    events,
    writes,
    positions,
    seals,
    loans,
    released,
    run: () => saveDiff(request, authority),
    replace() {
      live = false
    },
    expire() {
      active = false
    },
    withdraw() {
      granted = false
    },
  }
}

it('writes actual X8 chunks with exact short UTF-8 writes, CRLF labels and one final newline', async () => {
  const f = await fixture(null, '\n'.repeat(128) + '甲🙂'.repeat(1400) + '\r\n尾')
  const expectedHash = createHash('sha256')
  let cursor,
    size = 0,
    pages = 0
  const comparison = Object.freeze({ signal: new AbortController().signal })
  f.views.add(comparison)
  do {
    const part = await f.request.result.save(comparison, cursor)
    expectedHash.update(part.text)
    size += Buffer.byteLength(part.text)
    pages++
    cursor = part.next ?? undefined
  } while (cursor)
  expect(pages).toBeGreaterThan(4)
  expect(await f.run()).toEqual(saved)
  const actual = Buffer.concat(f.writes)
  expect(actual.byteLength).toBe(size)
  expect(f.seals).toEqual([{ byteLength: size, sha256: expectedHash.digest('hex') }])
  expect(f.seals[0].sha256).toBe(createHash('sha256').update(actual).digest('hex'))
  expect(actual.toString()).toContain('甲🙂'.repeat(1400) + '　〔CRLF〕\n')
  expect(actual.toString().endsWith('尾　〔末尾无换行〕\n')).toBe(true)
  let offset = 0
  for (const [i, bytes] of f.writes.entries()) {
    expect(f.positions[i]).toBe(offset)
    offset += bytes.length
  }
  expect(f.loans.every((bytes) => bytes.every((b) => !b))).toBe(true)
  expect(f.events).toEqual(['select', 'stage', 'seal', 'publish'])
  expect(f.released).toEqual(['committed'])
  expect(await f.run()).toEqual(refused)
  await f.owner.close()
})

it('saves the verified zero-change report, with exact approval for an existing file', async () => {
  const f = await fixture(id(1n, 3n), '')
  expect(await f.run()).toEqual(saved)
  expect(Buffer.concat(f.writes).toString()).toContain('未发现差异')
  expect(f.events).toEqual(['select', 'confirm', 'stage', 'seal', 'publish'])
  await f.owner.close()
})

it('refuses paths, unbound gestures, missing native capabilities and reused sessions', async () => {
  const f = await fixture()
  expect(await saveDiff(f.request, null)).toEqual(refused)
  expect(await saveDiff({ ...f.request, session: { signal: f.action.signal } }, f.authority)).toEqual(refused)
  expect(await saveDiff(Object.freeze({ ...f.request, path: 'rejected' }), f.authority)).toEqual(refused)
  f.authority.claim = () => null
  expect(await f.run()).toEqual(refused)
  f.authority.claim = () => f.native
  expect(await f.run()).toEqual(refused)
  expect(f.events).toEqual([])
  await f.owner.close()
})

it.each([1n, 2n])('protects original object %s even when selected through a different name', async (n) => {
  const f = await fixture(id(n))
  expect(await f.run()).toEqual(refused)
  expect(f.events).toEqual(['select'])
  expect(f.released).toEqual(['unchanged'])
  await f.owner.close()
})

it.each(['picker', 'decline', 'unconfirmed', 'wrong approval', 'change before stage', 'blocked target'])(
  'never stages on %s',
  async (mode) => {
    const f = await fixture(id(3n))
    if (mode === 'picker') f.native.select = async () => null
    if (mode === 'decline') f.native.confirm = async () => null
    if (mode === 'unconfirmed') f.native.confirm = async () => true as unknown as object
    if (mode === 'wrong approval') f.native.confirm = async () => ({})
    if (mode === 'change before stage')
      f.native.confirm = async () => {
        f.replace()
        return f.approval
      }
    if (mode === 'blocked target') f.native.current = (() => Promise.resolve(true)) as unknown as NativeSave['current']
    expect(await f.run()).toEqual(mode === 'picker' || mode === 'decline' ? cancelled : refused)
    expect(f.events).not.toContain('stage')
    expect(f.writes).toHaveLength(0)
    expect(f.released).toEqual(['unchanged'])
    await f.owner.close()
  },
)

it.each([0, -1, 1.1, NaN, Infinity, 100000])('does not commit an impossible native write count %s', async (n) => {
  const f = await fixture()
  f.native.write = async (bytes) => {
    f.loans.push(bytes)
    return n
  }
  expect(await f.run()).toEqual(failed)
  expect(f.loans[0].every((b) => b === 0)).toBe(true)
  expect(f.events).not.toContain('seal')
  expect(f.released).toEqual(['unchanged'])
  await f.owner.close()
})

it.each(['switch', 'permission', 'expired', 'cancel', 'seal', 'write', 'replacement', 'x8 close'])(
  'does not publish after %s',
  async (mode) => {
    const f = await fixture(id(3n), '🙂'.repeat(4000))
    const original = f.native.write
    f.native.write = async (bytes, pos) => {
      const n = await original(bytes, pos)
      if (mode === 'switch') f.login.abort()
      if (mode === 'permission') f.withdraw()
      if (mode === 'expired') f.expire()
      if (mode === 'cancel') f.action.abort()
      if (mode === 'write') throw new Error('private detail')
      if (mode === 'replacement') f.replace()
      if (mode === 'x8 close') await f.owner.close()
      return n
    }
    if (mode === 'seal')
      f.native.seal = async () => {
        throw new Error('private detail')
      }
    const outcome = await f.run()
    expect(outcome.state).toBe(
      mode === 'cancel' ? 'cancelled' : ['seal', 'write', 'x8 close'].includes(mode) ? 'failed' : 'refused',
    )
    expect(f.events).not.toContain('publish')
    expect(f.released).toEqual(['unchanged'])
    expect(f.loans.every((bytes) => bytes.every((b) => b === 0))).toBe(true)
    await f.owner.close()
  },
)

it('prevents overlap, and cannot be reentered by a confirmation or host callback', async () => {
  const f = await fixture(id(3n))
  const other = Object.freeze({ ...f.request, session: Object.freeze({ signal: new AbortController().signal }) })
  const claim = vi.fn(() => f.native)
  const host = { ...f.authority, claim, current: () => true }
  f.native.confirm = async () => {
    expect(await saveDiff(other, host)).toEqual(refused)
    return f.approval
  }
  const first = saveDiff(f.request, host)
  expect(await f.run()).toEqual(refused)
  expect(await first).toEqual(saved)
  expect(claim).toHaveBeenCalledTimes(1)
  await f.owner.close()
})

it('guards at the publication point and invalidates retained callbacks', async () => {
  const f = await fixture()
  let late: () => boolean = () => true
  f.native.publish = (_t, _p, check) => {
    late = check
    f.expire()
    return check() ? 'committed' : 'unchanged'
  }
  expect(await f.run()).toEqual(refused)
  expect(late()).toBe(false)
  expect(f.released).toEqual(['unchanged'])
  await f.owner.close()
})

it('keeps a proven commit when authority ends immediately afterwards', async () => {
  const f = await fixture()
  f.native.publish = (_t, _p, check) => {
    if (!check()) return 'unchanged'
    f.action.abort()
    f.login.abort()
    return 'committed'
  }
  expect(await f.run()).toEqual(saved)
  expect(f.released).toEqual(['committed'])
  await f.owner.close()
})

it.each(['no gate', 'twice', 'lost', 'throw', 'unknown'])('fences an ambiguous publication after %s', async (mode) => {
  const f = await fixture()
  f.native.publish = (_t, _p, check) => {
    if (mode === 'no gate') return 'committed'
    if (mode === 'throw') throw new Error('owner data')
    check()
    if (mode === 'twice') check()
    if (mode === 'lost') {
      f.action.abort()
      throw new Error('owner data')
    }
    return mode === 'unknown' ? 'unknown' : 'committed'
  }
  expect(await f.run()).toEqual(unknown)
  expect(f.released).toEqual(['unknown'])
  expect(f.authority.block).toHaveBeenCalledTimes(1)
  const next = Object.freeze({ ...f.request, session: Object.freeze({ signal: new AbortController().signal }) })
  const claim = vi.fn(() => f.native)
  expect(await saveDiff(next, { ...f.authority, current: () => true, claim })).toEqual(refused)
  expect(claim).not.toHaveBeenCalled()
  await f.owner.close()
})

it.each(['blocked', 'throw'])('keeps commit and cleanup evidence independent when release is %s', async (mode) => {
  const f = await fixture()
  f.native.release = async () => {
    if (mode === 'throw') throw new Error('private')
    return blocked
  }
  expect(await f.run()).toEqual({ state: 'saved', cleanup: blocked })
  expect(f.authority.block).toHaveBeenCalledOnce()
  await f.owner.close()
})

it('fences a lost receipt before awaiting release, even if cleanup is delayed', async () => {
  const f = await fixture()
  let unblock!: () => void
  const waiting = new Promise<void>((resolve) => {
    unblock = resolve
  })
  const order: string[] = []
  f.authority.block = () => {
    order.push('block')
  }
  f.native.publish = (_t, _p, check) => {
    check()
    return 'unknown'
  }
  f.native.release = async (status) => {
    order.push(status)
    await waiting
    return closed
  }
  const pending = f.run()
  while (!order.includes('unknown')) await turn()
  expect(order).toEqual(['block', 'unknown'])
  unblock()
  expect(await pending).toEqual(unknown)
  await f.owner.close()
})

it('does not release the staging object under an in-flight write', async () => {
  const f = await fixture()
  let complete!: (n: number) => void
  const hold = new Promise<number>((resolve) => {
    complete = resolve
  })
  f.native.write = async () => hold
  const started = vi.spyOn(f.native, 'write')
  const pending = f.run()
  while (!started.mock.calls.length) await turn()
  f.action.abort()
  await turn()
  expect(f.released).toEqual([])
  complete(1)
  expect(await pending).toEqual(cancelled)
  expect(f.released).toEqual(['unchanged'])
  await f.owner.close()
})

it('does not reuse native transactions or approved targets across sessions', async () => {
  const a = await fixture(id(3n)),
    b = await fixture(id(4n)),
    c = await fixture(id(5n))
  expect(await a.run()).toEqual(saved)
  b.authority.claim = () => a.native
  expect(await b.run()).toEqual(refused)
  c.native.select = async () => a.target
  expect(await c.run()).toEqual(refused)
  expect(c.released).toEqual(['unchanged'])
  expect(a.released).toEqual(['committed'])
  await Promise.all([a.owner.close(), b.owner.close(), c.owner.close()])
})
