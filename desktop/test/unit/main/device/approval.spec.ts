import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { LocalHandshake } from '../../../../src/main/device/approval'

function prepare() {
  const callId = randomUUID()
  const challenge = randomUUID()
  const notify = vi.fn()
  const handshake = new LocalHandshake(callId, challenge, notify)
  const controller = new AbortController()
  const ack = [callId, challenge, 'invoke', randomUUID(), Date.now() + 1000]
  function wait() {
    handshake.waiting('invoke', true)
    handshake.waiting('invoke', false)
    return handshake.approved('invoke', controller.signal)
  }
  return { handshake, controller, ack, wait, notify }
}

it.each(['early', 'wrong-call', 'mismatch', 'expired', 'wrong-phase', 'same-nonce', 'late'])(
  'refuses %s ACK before any access to an output',
  async (mode) => {
    const { handshake, controller, ack, wait } = prepare()
    if (mode === 'early') {
      expect(() => handshake.confirm(ack)).toThrow()
      return
    }
    const pending = wait()
    if (mode === 'late') controller.abort()
    if (mode === 'wrong-call') ack[0] = randomUUID()
    if (mode === 'mismatch') ack[1] = randomUUID()
    if (mode === 'expired') ack[4] = Date.now() - 1
    if (mode === 'wrong-phase') ack[2] = 'release'
    if (mode === 'same-nonce') ack[3] = ack[1]
    expect(() => handshake.confirm(ack)).toThrow()
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(() => handshake.reply(true)).toThrow()
  },
)
it('requires a fresh challenge at each phase and never sends an output with a status', async () => {
  const { handshake, controller, ack, wait, notify } = prepare()
  const run = wait()
  handshake.confirm(ack)
  await run
  expect(() => handshake.confirm(ack)).toThrow()
  expect(() => handshake.reply(true)).toThrow()
  handshake.waiting('release', true)
  handshake.waiting('release', false)
  const release = handshake.approved('release', controller.signal)
  expect(() => handshake.confirm(ack)).toThrow()
  const last = randomUUID()
  handshake.confirm([ack[0], ack[3], 'release', last, Date.now() + 1000])
  await release
  expect(handshake.reply(true)).toBe(last)
  expect(notify.mock.calls.map(([stage]) => stage.slice(2, 4))).toEqual([
    ['invoke', 'wait'],
    ['invoke', 'resume'],
    ['invoke', 'approved'],
    ['release', 'wait'],
    ['release', 'resume'],
    ['release', 'approved'],
  ])
  expect(notify.mock.calls.every(([stage]) => stage.length === 5)).toBe(true)
})
