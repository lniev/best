import { Writable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { write } from '../../../../src/main/reader/transport'
import { turn } from './reader.fixture'

it.each(['callback', 'drain'])('keeps backpressure when %s arrives first', async (first) => {
  const stream = new Writable()
  let complete!: () => void
  vi.spyOn(stream, 'write').mockImplementation((_, cb: unknown) => {
    if (typeof cb === 'function') complete = () => cb()
    return false
  })
  const finished = vi.fn()
  const pending = write(stream, Buffer.from('bytes'), new AbortController().signal).then(finished)
  if (first === 'drain') stream.emit('drain')
  else complete()
  await turn()
  expect(finished).not.toHaveBeenCalled()
  if (first === 'drain') complete()
  else stream.emit('drain')
  await pending
  expect(finished).toHaveBeenCalledOnce()
  expect(stream.listenerCount('drain')).toBe(0)
  stream.destroy()
})

it.each(['close', 'abort', 'throw'])('removes outstanding listeners and sanitizes %s', async (mode) => {
  const stream = new Writable()
  const controller = new AbortController()
  vi.spyOn(stream, 'write').mockImplementation(() => {
    if (mode === 'throw') throw Error('private contents')
    return false
  })
  const pending = write(stream, Buffer.from('bytes'), controller.signal)
  if (mode === 'close') stream.destroy()
  if (mode === 'abort') controller.abort(Error('private contents'))
  await expect(pending).rejects.toThrow(/^Reader channel closed$/)
  expect(stream.listenerCount('close')).toBe(0)
  expect(stream.listenerCount('drain')).toBe(0)
  stream.destroy()
})
