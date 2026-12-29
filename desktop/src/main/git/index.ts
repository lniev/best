import { reviewRequestSchema, type ReviewRequest, type ReviewResult } from '@best/contracts'
import { createTwoFilesPatch } from 'diff'
import { listDirectory, previewFile, reviewable } from '../filesystem/explorer'
import { access, guarded, localToolsAvailable, requireTool, type Project } from '../projects/access'
import { openRepository } from './reader'
import { parseStatus } from './status'
import { searchContext } from '../filesystem/mentions'
import { mergeState } from './merge'

function stopIfAborted(signal: AbortSignal) {
  requireTool(!signal.aborted, '已停止读取项目')
}

export async function inspectProject(
  project: Project,
  request: ReviewRequest,
  signal: AbortSignal,
): Promise<ReviewResult> {
  return guarded(async (): Promise<ReviewResult> => {
    stopIfAborted(signal)
    requireTool(localToolsAvailable, '本机文件与 Git 审阅需要 macOS 11 或更高版本')
    const grant = access(project)
    if (request.op === 'search')
      return { op: 'search', entries: await searchContext(grant, request.query, signal) }
    requireTool(reviewRequestSchema.safeParse(request).success, '项目审阅请求或路径无效')
    if (request.op === 'tree') return listDirectory(grant, request.path, signal)
    if (request.op === 'file') return { op: 'file', content: previewFile(grant, request.path) }
    if (request.op === 'diff') requireTool(reviewable(request.path), '不支持查看此路径的差异')
    const git = openRepository(grant, signal)
    if (!git) {
      requireTool(request.op === 'status', '当前目录不是 Git 仓库')
      return { op: 'status', git: false, files: [], truncated: false }
    }
    const { branch, changes, truncated } = parseStatus(grant, await git.status())
    grant.current()
    if (request.op === 'status') {
      const state = await mergeState(project, signal)
      return {
        op: 'status',
        git: true,
        branch,
        files: changes.map((change) => change.file),
        truncated,
        ...state,
      }
    }

    // Orca 1.4.214 git/source-control/diffs/file-diff.ts (MIT): staged =
    // HEAD → index, unstaged = index → working tree, untracked = empty → disk.
    const change = changes.find(({ file }) => file.path === request.path && file.stage === request.stage)
    requireTool(change, '该变更已消失或文件不在允许范围，请刷新变更列表')
    const { file, before, after } = change
    const working = after === 'worktree'
    const [left, right] = await Promise.all([git.blob(before), working ? undefined : git.blob(after)])
    grant.current()
    stopIfAborted(signal)
    const text = right ?? previewFile(grant, file.path)
    const patch = createTwoFilesPatch(
      before ? 'a/' + (file.previousPath ?? file.path) : '/dev/null',
      after ? 'b/' + file.path : '/dev/null',
      left,
      text,
      undefined,
      undefined,
      { context: 3, maxEditLength: left && text ? 4096 : 32768, timeout: 150 },
    )
    requireTool(patch && patch.length <= 1024 * 1024, '差异过大，无法在本机完整展示')
    return { op: 'diff', patch }
  })
}
