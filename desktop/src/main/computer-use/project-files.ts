import type {
  CloudComputerResult,
  CloudProjectFileAction,
  CloudProjectRequest,
  ReviewRequest,
  ReviewResult,
} from '@best/contracts'
import { AgentError, ensure } from '../agent/errors'
import { CloudComputerClient, type CloudConnection } from './cloud-client'

type Open = Extract<CloudProjectRequest, { op: 'open' }>
type Inspect = (
  request: Extract<ReviewRequest, { op: 'file' | 'search' }>,
  signal: AbortSignal,
) => Promise<ReviewResult>

const lifetime = 5 * 60_000
const maxLines = 200
const maxText = 11_900

// The transport accepts up to 12,000 UTF-16 units. Leave room for a truncation notice.
function limited(text: string) {
  if (text.length <= maxText) return text
  return text.slice(0, maxText).replace(/[\uD800-\uDBFF]$/, '') + '\n…（内容已截断）'
}

async function projectFileResult(
  projectId: string,
  action: CloudProjectFileAction,
  signal: AbortSignal,
  inspect: Inspect,
): Promise<CloudComputerResult> {
  try {
    // The poll schema validates the action. Construct the local request from
    // scratch so the peer cannot choose a project or a different review tool.
    if (action.fileOp === 'search' && action.query !== undefined) {
      const result = await inspect({ op: 'search', projectId, query: action.query }, signal)
      ensure(result.op === 'search')
      const paths = result.entries.map(({ path, kind }) => kind === 'directory' ? path + '/' : path)
      return { ok: true, text: limited(paths.join('\n') || '未找到匹配的项目文件。') }
    }
    ensure(action.fileOp === 'read' && action.path)
    const result = await inspect({ op: 'file', projectId, path: action.path }, signal)
    ensure(result.op === 'file')
    if (!result.content) return { ok: true, text: '空文件' }
    const lines = result.content.split(/\r?\n/)
    if (lines.at(-1) === '') lines.pop()
    const start = action.startLine ?? 1
    if (start > lines.length) return { ok: false, text: '起始行超过文件范围。' }
    const end = Math.min(action.endLine ?? lines.length, lines.length, start + maxLines - 1)
    const excerpt = lines.slice(start - 1, end).map((line, i) => `${start + i}\t${line}`).join('\n')
    return { ok: true, text: limited(`${action.path}（共 ${lines.length} 行）\n${excerpt}`) }
  } catch {
    // Never send native errors or the absolute directory to the peer.
    return { ok: false, text: '无法读取，请检查相对路径、授权和文件类型。' }
  }
}

// One unlisted device per send. The renderer owns only its random ID. The
// bearer token, connection key and live directory grant stay in Main.
export class CloudProjectFiles {
  private readonly links = new Map<string, { projectId: string; close(): Promise<void> }>()

  async open(request: Open, connection: CloudConnection, checkGrant: () => void, inspect: Inspect) {
    const { projectId, conversationId, deviceId } = request
    ensure(!this.links.has(deviceId), '项目文件通道已在使用')
    const ready = Promise.withResolvers<void>()
    const expires = Date.now() + lifetime
    const check = () => {
      ensure(Date.now() < expires && this.links.get(deviceId) === link)
      checkGrant()
    }
    const client = new CloudComputerClient(
      { api: connection.api, token: connection.token, project: { deviceId, conversationId, check } },
      (ctx) => ({
        async executeProject(action, signal) {
          ctx.active()
          check()
          const result = await projectFileResult(projectId, action, signal, inspect)
          ctx.active()
          check()
          return result
        },
        async dispose() {},
      }),
      ({ phase }) => {
        if (phase === 'online') ready.resolve()
        if (phase === 'off' || phase === 'error') release()
      },
    )
    const release = () => {
      clearTimeout(timer)
      if (this.links.get(deviceId) === link) this.links.delete(deviceId)
      ready.reject(new AgentError('项目文件通道已关闭或连接失败，请重试。'))
    }
    const link = {
      projectId,
      close() {
        release()
        return client.close()
      },
    }
    const timer = setTimeout(() => void link.close(), lifetime)
    timer.unref()
    this.links.set(deviceId, link)
    client.start()
    await ready.promise
    check()
  }

  async close(deviceId: string) {
    await this.links.get(deviceId)?.close()
  }

  async revoke(projectId?: string) {
    const closing = []
    for (const link of this.links.values()) {
      if (!projectId || link.projectId === projectId) closing.push(link.close())
    }
    await Promise.all(closing)
  }
}
