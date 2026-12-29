import { expect, it } from 'vitest'
import { codexApproval, codexPermissions } from '../../../../../../src/main/agent/adapters/codex/permissions'

it('sets matching launch, thread and turn policies and refuses an inherited full-access sandbox', () => {
  const full = codexPermissions('full-access')
  expect(full.thread).toEqual({ approvalPolicy: 'never', sandbox: 'danger-full-access' })
  expect(full.turn).toEqual({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } })
  const fullReply = { approvalPolicy: 'never', sandbox: full.turn.sandboxPolicy }
  full.verify(fullReply)
  const normal = codexPermissions('workspace-write')
  expect(normal.args).toContain('sandbox_mode="workspace-write"')
  expect(normal.thread).toEqual({
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'workspace-write',
  })
  expect(normal.turn).toEqual({
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandboxPolicy: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] },
  })
  expect(() => normal.verify(fullReply)).toThrow('默认权限')
  expect(() => codexPermissions('read-only').verify(fullReply)).toThrow('只读')
  expect(() =>
    normal.verify({ ...normal.thread, sandbox: { type: 'workspaceWrite', networkAccess: true } }),
  ).toThrow()
  expect(() =>
    normal.verify({ ...normal.thread, sandbox: { type: 'workspaceWrite', writableRoots: ['/'] } }),
  ).toThrow()
})

it('keeps commands and extra permissions visible and distinguishes separate callbacks on one Codex item', () => {
  const method = 'item/commandExecution/requestApproval'
  const params = {
    threadId: 'private-thread',
    turnId: 'private-turn',
    itemId: 'item',
    approvalId: 'sub',
    reason: 'check',
    cwd: '/project',
    additionalPermissions: { network: true },
  }
  const request = codexApproval(method, params, { command: 'cat src/file.ts' })
  expect(request?.scope).toEqual({ kind: 'command', tool: 'Shell', id: 'sub', target: '/project' })
  expect(request?.detail).toContain('cat src/file.ts')
  expect(request?.detail).toContain('/project')
  expect(request?.detail).toContain('"network": true')
  expect(request?.detail).not.toContain('private-')
  expect(codexApproval(method, { ...params, kind: 'humanCommand' })).toBeUndefined()
  expect(codexApproval(method, { ...params, availableDecisions: ['decline'] })).toBeUndefined()
  const networkApprovalContext = { protocol: 'https', host: 'example.test' }
  expect(codexApproval(method, { ...params, networkApprovalContext })?.scope).toMatchObject({
    kind: 'network',
    target: JSON.stringify(networkApprovalContext),
  })
})

it('shows all file destinations before patch bodies, even when supplied only on item start', () => {
  const request = codexApproval(
    'item/fileChange/requestApproval',
    { itemId: 'write', grantRoot: '/project' },
    {
      changes: [
        { path: 'a', diff: 'first patch' },
        { path: 'b', kind: { type: 'delete' } },
      ],
    },
  )
  expect(request?.scope).toEqual({ kind: 'edit', tool: 'apply_patch', id: 'write', target: '/project' })
  expect(request?.detail).toContain('删除 b')
  expect(request!.detail.indexOf('删除 b')).toBeLessThan(request!.detail.indexOf('first patch'))
})
