import { expect, it } from 'vitest'
import { localOrigin } from '../../src/main/config'
import { RendererRequests } from '../../src/main/requests'

const url = localOrigin + '/api/agent/conversations/test/messages'
const method = 'POST'

it('keeps concurrent requests distinct and propagates cancellation after dispatch', () => {
  const requests = new RendererRequests()
  requests.begin({ id: 1, method, url })
  requests.begin({ id: 2, method, url })
  const first = requests.claim(new Request(url, { method }))
  const second = requests.claim(new Request(url, { method }))
  expect(first.aborted || second.aborted).toBe(false)
  requests.finish(2, true)
  expect(second.aborted).toBe(true)
  expect(first.aborted).toBe(false)
  requests.finish(1, false)
  requests.cancelAll()
  expect(first.aborted).toBe(false)
})

it('fails closed after cancellation or window teardown', () => {
  const requests = new RendererRequests()
  requests.begin({ id: 1, method, url })
  expect(requests.claim(new Request(url)).aborted).toBe(true)
  requests.finish(1, true)
  expect(requests.claim(new Request(url, { method })).aborted).toBe(true)
  requests.begin({ id: 2, method, url })
  const pending = requests.claim(new Request(url, { method }))
  requests.cancelAll()
  expect(pending.aborted).toBe(true)
})
