import { localActionSchema, type LocalAction } from '@best/contracts'
import { read } from '../filesystem/files'
import { search } from '../filesystem/search'
import { write } from '../filesystem/changes'
import { runScript } from '../terminal'
import { access, checkActive, guarded, localToolsAvailable, requireTool, type Project, type ToolContext } from './access'

export { access, localToolsAvailable, openProject, type Project, type Change, type ToolContext } from './access'

export async function executeTool(project: Project, action: LocalAction, context: ToolContext): Promise<string> {
  return guarded(async () => {
    checkActive(context)
    requireTool(localToolsAvailable, '本机项目工具需要 macOS 11 或更高版本')
    const grant = access(project)
    const { data } = localActionSchema.safeParse(action)
    requireTool(data, '不支持的本机操作或参数')
    switch (data.kind) {
      case 'search': return search(grant, data.query, context)
      case 'read': return read(grant, data.path, context)
      case 'write': return write(grant, data.path, data.content, context)
      case 'run': return runScript(grant, data.script, context)
    }
  })
}
