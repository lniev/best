import { expect, it } from 'vitest'
import { intent, request } from '../../../../src/main/plugin-tasks/requests'

const target = {
  installationId: crypto.randomUUID(),
  revisionId: crypto.randomUUID(),
  version: 2,
  viewId: 'main',
  packageDigest: 'a'.repeat(64),
}
const anchor = { conversationId: crypto.randomUUID(), messageId: crypto.randomUUID() }
const taskId = crypto.randomUUID()

it('takes only a view reference, never an identity, authorization, document or linked ticket', () => {
  expect(intent({ kind: 'chat', target, anchor }, 7)).toEqual({
    kind: 'chat',
    target: { ...target, userId: 7 },
    anchor,
  })
  expect(intent({ kind: 'card', taskId, anchor }, 7)).toEqual({ kind: 'card', taskId, anchor })
  expect(intent({ kind: 'list', taskId }, 7)).toEqual({ kind: 'list', taskId })
  for (const raw of [
    { kind: 'sidebar', target, anchor },
    { kind: 'chat', target, anchor: { ...anchor, verified: true } },
    { kind: 'sidebar', target: { ...target, userId: 7 } },
    { kind: 'sidebar', target: { ...target, files: [] } },
    { kind: 'sidebar', target: { ...target, installationId: 'local:' + target.installationId } },
    { kind: 'sidebar', target: { ...target, revisionId: 'revision:' + target.revisionId } },
    { kind: 'sidebar', target: { ...target, localId: 'local:' + target.installationId } },
    { kind: 'link', target },
    { kind: 'chat', target, anchor, approved: true },
    { kind: 'list', taskId, target },
    { kind: 'chat', target, anchor: { ...anchor, conversationId: '../other' } },
  ])
    expect(() => intent(raw, 7)).toThrow()
})

it('accepts bounded queries and command intents only, with no release or approval IPC', () => {
  for (const raw of [
    { kind: 'list' },
    { kind: 'verified' },
    { kind: 'cards', anchor },
    { kind: 'upgrade', installationId: target.installationId },
    { kind: 'command', action: { kind: 'stop', taskId } },
    { kind: 'command', action: { kind: 'clear', taskId } },
    { kind: 'command', action: { kind: 'decide', taskId, promptId: 'a', allow: false } },
    { kind: 'result', query: { taskId, cursor: 'abc', limit: 100 } },
  ])
    expect(request(raw)).toEqual(raw)
  for (const raw of [
    null,
    [],
    { kind: 'verified', data: {} },
    { kind: 'logout' },
    { kind: 'release' },
    { kind: 'approve' },
    { kind: 'task-lease', installationId: target.installationId },
    { kind: 'upgrade', installationId: 'local:' + target.installationId },
    { kind: 'command', action: { kind: 'renew', taskId } },
    { kind: 'cards', anchor: { ...anchor, userId: 7 } },
    { kind: 'command', action: { kind: 'stop', taskId, approved: true } },
    { kind: 'command', action: { kind: 'decide', taskId, promptId: 'a', allow: 1 } },
    { kind: 'result', query: { taskId, cursor: 'bad cursor' } },
    ...[0, -1, 101, 1.2, '1'].map((limit) => ({ kind: 'result', query: { taskId, limit } })),
  ])
    expect(() => request(raw)).toThrow()
})
