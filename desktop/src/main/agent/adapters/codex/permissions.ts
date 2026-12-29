import type { AgentApproval, AgentTurn } from '@best/agent-core'
import { ensure } from '../../errors'
import { readRecord, readString } from './orca/item-fields'

// Adapted from Orca 1.4.214 codex-permission-policy.ts and
// codex-structured-turn-permission.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// Explicitly set the policy at launch, thread open/resume and turn start: a
// resumed thread must not inherit full access from a previous turn.
export function codexPermissions(mode: AgentTurn['task']['permission']) {
  const full = mode === 'full-access'
  const read = mode === 'read-only'
  const sandbox = full ? 'danger-full-access' : read ? 'read-only' : 'workspace-write'
  const approval =
    full || read ? { approvalPolicy: 'never' } : { approvalPolicy: 'on-request', approvalsReviewer: 'user' }
  const sandboxPolicy = full
    ? { type: 'dangerFullAccess' }
    : read
      ? { type: 'readOnly', networkAccess: false }
      : { type: 'workspaceWrite', writableRoots: [], networkAccess: false }
  const args = [
    '-c',
    'sandbox_mode="' + sandbox + '"',
    '-c',
    'approval_policy="' + approval.approvalPolicy + '"',
  ]
  if (sandbox === 'workspace-write')
    args.push(
      '-c',
      'sandbox_workspace_write.network_access=false',
      '-c',
      'sandbox_workspace_write.writable_roots=[]',
    )
  return {
    args,
    thread: { sandbox, ...approval },
    turn: { sandboxPolicy, ...approval },
    verify(reply: unknown) {
      const info = readRecord(reply)
      const actual = readRecord(info.sandbox)
      const label = full ? '完全访问' : read ? '只读权限' : '默认权限'
      ensure(
        info.approvalPolicy === approval.approvalPolicy &&
          actual.type === sandboxPolicy.type &&
          (full || actual.networkAccess == null || actual.networkAccess === false) &&
          (full ||
            read ||
            ((info.approvalsReviewer == null || info.approvalsReviewer === 'user') &&
              (actual.writableRoots == null ||
                (Array.isArray(actual.writableRoots) && !actual.writableRoots.length)))),
        'Codex 未确认' + label + '，已停止发送',
      )
    },
  }
}

type Params = Record<string, unknown>

// Orca 1.4.214 codex-file-change-approval-detail.ts (MIT). List all targets
// before any diff so a long first patch cannot conceal a second file.
function fileDetail(changes: unknown) {
  if (!Array.isArray(changes) || !changes.length) return
  const names: string[] = []
  const patches: string[] = []
  for (const entry of changes) {
    const change = readRecord(entry)
    const path = readString(change, 'path')
    if (!path) return
    const kind = readRecord(change.kind)
    const moved = readString(kind, 'move_path') ?? readString(kind, 'movePath')
    const action = kind.type === 'delete' ? '删除' : kind.type === 'add' ? '新增' : '修改'
    names.push(action + ' ' + path + (moved ? ' → ' + moved : ''))
    if (typeof change.diff === 'string' && change.diff)
      patches.push(changes.length === 1 ? change.diff : path + '\n' + change.diff)
  }
  return [names.join('\n'), ...patches].join('\n\n')
}

// Adapted from Orca codex-structured-prompt-items.ts and codex-prompt-registry.ts.
// A subcommand has its own approvalId even when several share one itemId.
// Never accept a permanent policy amendment or forward transport identifiers.
export function codexApproval(method: string, params: Params, announced?: Params) {
  const file = method === 'item/fileChange/requestApproval'
  const id = readString(params, 'approvalId') ?? readString(params, 'itemId')
  const choices = params.availableDecisions
  if (!id || (choices != null && (!Array.isArray(choices) || !choices.includes('accept')))) return
  const rows: string[] = []
  const root = readString(params, 'grantRoot')
  const reason = readString(params, 'reason')
  const command = params.command ?? announced?.command
  const cwd = readString(params, 'cwd') ?? (announced && readString(announced, 'cwd'))
  const network = params.networkApprovalContext
  let scope: AgentApproval
  let title: string
  if (file) {
    title = 'Codex 请求修改文件'
    if (root) rows.push('请求授予写入目录权限\n' + root)
    const changes = params.changes ?? announced?.changes
    const detail = fileDetail(changes)
    if (detail) rows.push(detail)
    else if (changes) rows.push(JSON.stringify(changes, null, 2))
    scope = { kind: 'edit', tool: 'apply_patch', id, ...(root && { target: root }) }
  } else {
    const stdin = params.kind === 'writeStdin'
    // Managed human-only decisions are not a capability this client advertises.
    if (params.kind != null && params.kind !== 'command' && !stdin) return
    title = network ? 'Codex 请求访问网络' : stdin ? 'Codex 请求向终端输入内容' : 'Codex 请求执行命令'
    if (typeof command === 'string' && command.trim()) rows.push(command)
    else if (Array.isArray(command) && command.length)
      rows.push(command.map((part) => JSON.stringify(part)).join(' '))
    if (network) rows.push('网络访问\n' + JSON.stringify(network, null, 2))
    if (!rows.length) return
    scope = network
      ? { kind: 'network', tool: 'Shell', id, target: JSON.stringify(network) }
      : { kind: 'command', tool: stdin ? 'write_stdin' : 'Shell', id, ...(cwd && { target: cwd }) }
  }
  if (cwd) rows.push('工作目录\n' + cwd)
  if (reason) rows.push('原因\n' + reason)
  if (!rows.length) return
  const handled = new Set([
    'threadId',
    'turnId',
    'itemId',
    'approvalId',
    'startedAtMs',
    'availableDecisions',
    'cwd',
    'reason',
    ...(file ? ['changes', 'grantRoot'] : ['command', 'commandActions', 'networkApprovalContext', 'kind']),
  ])
  const extra = Object.entries(params).filter(([key, value]) => !handled.has(key) && value != null)
  if (extra.length) rows.push('附加参数\n' + JSON.stringify(Object.fromEntries(extra), null, 2))
  return { title, detail: rows.join('\n\n'), scope }
}
