import { createHash } from 'node:crypto'
import { createTwoFilesPatch } from 'diff'
import type { EditorDocument, EditorRead, EditorSave } from '@best/contracts'
import type { Confirm } from '../permissions/approval'
import { access, guarded, localToolsAvailable, requireTool, type Project } from '../projects/access'
import { publishFile } from './changes'
import { reviewable } from './explorer'
import { conflict, snapshot, target, textOnly, type Snapshot } from './files'

// Like Orca's editor-save-disk-precondition, bind each edit to the last full read.
// Only the opaque signature leaves the host, not the parent or file identity.
function document({ projectId, path }: EditorRead, file: Snapshot): EditorDocument {
  const version = createHash('sha256')
    .update(JSON.stringify([projectId, path, file.version]))
    .digest('hex')
  return { content: file.text, version }
}

function current(project: Project, path: string) {
  requireTool(localToolsAvailable, '代码编辑需要 macOS 11 或更高版本')
  requireTool(reviewable(path), '仅支持项目内可预览的普通文本文件')
  const grant = access(project)
  const { parent } = target(grant, path)
  const file = snapshot(grant, path, 'preview')
  requireTool(file, '文件已移除，请检查磁盘内容')
  return { grant, parent, file }
}

export function readDocument(project: Project, request: EditorRead) {
  return guarded(async () => document(request, current(project, request.path).file))
}

export function saveDocument(project: Project, request: EditorSave, signal: AbortSignal, confirm: Confirm) {
  return guarded(async () => {
    const { path, version, content } = request
    requireTool(!signal.aborted, '已取消保存')
    textOnly(content, 'preview')
    const { grant, parent, file } = current(project, path)
    const before = document(request, file)
    requireTool(before.version === version, conflict)
    if (before.content === content) return before
    const patch = createTwoFilesPatch('a/' + path, 'b/' + path, file.text, content, undefined, undefined, {
      context: 3,
      maxEditLength: 8192,
      timeout: 150,
    })
    requireTool(patch && patch.length <= 512 * 1024, '修改范围过大，请分次保存')
    const allowed = await confirm('保存文件修改', [project.root, path, '', patch].join('\n'), signal)
    requireTool(allowed === true && !signal.aborted, '已取消保存，草稿仍保留')
    const after = publishFile(grant, path, parent, file, content, signal, 'preview')
    requireTool(after, conflict)
    return document(request, after)
  })
}
