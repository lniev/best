import {
  pluginHostCallSchema,
  type PluginHostCall,
  type PluginHostResult,
  type DevServiceRequest,
  type DevServiceResult,
} from '@best/contracts'
import type { PackageTarget } from '@best/workspace/plugin-runtime'
import { TaskError } from '@best/workspace/plugin-tasks'
import { access, executeTool, type Project, type ToolContext } from '../projects'
import { listDirectory, reviewable } from '../filesystem/explorer'
import { runPluginCommand } from '../terminal/plugin-command'
import { forServiceTool } from '../terminal/services/tool-result'

export type PluginWorkspaceRequest = {
  target: PackageTarget
  instanceId: string
  sessionId: string
  name: string
  input: PluginHostCall
  signal: AbortSignal
  check(): void
  confirm(title: string, detail: string, signal: AbortSignal): Promise<boolean>
  browser(url?: string): Promise<string>
}

type Scope = {
  projectId: string
  project: Project
  signal: AbortSignal
  check(): void
  services(command: DevServiceRequest): Promise<DevServiceResult>
  hasGrant(action: PluginHostCall['action']): boolean
  remember(action: PluginHostCall['action']): void
}

type GrantState = { reads: Map<string, string> }

const LIMIT = 20000
const LIST_LIMIT = 15000
const TEXT_LIMIT = 32000

function clip(text: string, limit = LIMIT): { text: string; truncated?: boolean } {
  if (text.length <= limit) return { text }
  return { text: text.slice(0, limit), truncated: true }
}

function clipList(items: unknown[], existing = false): { text: string; truncated?: boolean } {
  const selected: string[] = []
  let total = 2
  for (const item of items) {
    const json = JSON.stringify(item) ?? 'null'
    const next = selected.length === 0 ? json.length : json.length + 1
    if (total + next > LIST_LIMIT) break
    selected.push(json)
    total += next
  }
  const truncated = existing || selected.length < items.length
  const text = `[${selected.join(',')}]`
  return truncated ? { text, truncated } : { text }
}

export function createPluginWorkspace() {
  const states = new WeakMap<Project, Map<string, GrantState>>()
  return async (request: PluginWorkspaceRequest, scope: Scope): Promise<PluginHostResult> => {
    const { signal, project, projectId, check } = scope
    const { target, name } = request
    const parsed = pluginHostCallSchema.safeParse(request.input)
    if (!parsed.success) throw new TaskError('INVALID_REQUEST')
    const input = parsed.data
    const rootLine = `项目：${project.root}`
    const live = () => {
      signal.throwIfAborted()
      check()
    }
    const escape = (error: unknown) => {
      if (error instanceof TaskError) return error
      if (
        error instanceof Error &&
        (error.name === 'AbortError' || error.name === 'TimeoutError' || signal.aborted)
      )
        return new TaskError('DENIED')
      return new TaskError('NOT_READY')
    }
    try {
      live()
      const key = JSON.stringify([
        target.installationId,
        target.revisionId,
        target.version,
        target.viewId,
        request.instanceId,
      ])
      let byKey = states.get(project)
      if (!byKey) states.set(project, (byKey = new Map()))
      let state = byKey.get(key)
      if (!state) {
        const created: GrantState = { reads: new Map() }
        state = created
        byKey.set(key, created)
        // The channel lives for this view. Each project operation has its own shorter timeout.
        request.signal.addEventListener(
          'abort',
          () => {
            if (byKey?.get(key) === created) byKey.delete(key)
            created.reads.clear()
          },
          { once: true },
        )
      }
      const title = (action: string) => `插件「${name}」请求${action}`
      const granted = async (actionLabel: string, detail: string) => {
        live()
        if (scope.hasGrant(input.action)) return
        const ok = await request.confirm(
          title(actionLabel),
          `${rootLine}\n以后该插件在此项目使用这项权限将直接执行，可在项目设置中撤销。\n\n${detail}`,
          signal,
        )
        live()
        if (!ok) throw new TaskError('DENIED')
        scope.remember(input.action)
      }
      const result = async (): Promise<PluginHostResult> => {
        switch (input.action) {
          case 'browser.open': {
            const url = input.url
            await granted(
              '在浏览器中打开页面',
              `本次打开：${url}\n以后可在隔离页面中打开任意普通网址，仅限隔离页，使用独立的临时登录状态。`,
            )
            live()
            const text = await request.browser(url)
            live()
            return { action: input.action, ...clip(text) }
          }
          case 'browser.read': {
            await granted(
              '读取浏览器页面内容',
              '允许读取本插件在隔离页中打开的任意普通网址页面的标题、地址和正文，仅限隔离页。',
            )
            live()
            const text = await request.browser()
            live()
            return { action: input.action, ...clip(text) }
          }
          case 'terminal.run': {
            await granted(
              '运行终端命令',
              `允许插件以当前系统用户权限执行任意命令，包括后续不同的命令。命令可联网，也可以访问项目外的文件。\n\n本次命令\n${input.command}`,
            )
            live()
            const out = await runPluginCommand(project.root, input.command, signal, check)
            live()
            return { action: input.action, ...clip(out) }
          }
          case 'files.list': {
            await granted(
              '列出项目文件',
              `列出本项目内的目录和文件名。本次目录为 ${input.path || '项目根目录'}。`,
            )
            live()
            const listed = await listDirectory(access(project), input.path ?? '', signal)
            live()
            return { action: input.action, ...clipList(listed.entries, listed.truncated) }
          }
          case 'files.read':
          case 'files.write': {
            const path = input.path
            if (!reviewable(path)) throw new TaskError('INVALID_REQUEST')
            const ctx: ToolContext = {
              signal,
              approve: async (_, detail) => {
                await granted('写入项目文件', `允许在本项目内创建或覆盖普通文件。\n\n${detail}`)
                live()
                return true
              },
              output: () => {},
              changed: () => {},
            }
            access(project).reads.set(ctx, state.reads)
            if (input.action === 'files.read') {
              await granted(
                '读取项目文件',
                `读取 ${path}\n读取本项目内的普通文件。`,
              )
              live()
              const text = await executeTool(project, { kind: 'read', path }, ctx)
              live()
              if (text.length > LIMIT || JSON.stringify(text).length > TEXT_LIMIT) state.reads.delete(path)
              return { action: input.action, ...clip(text) }
            }
            live()
            const text = await executeTool(project, { kind: 'write', path, content: input.content }, ctx)
            live()
            return { action: input.action, ...clip(text) }
          }
          case 'services.list': {
            await granted(
              '列出开发服务',
              '读取本项目中发现和登记的服务，包括端口、工作目录、启动命令和状态。',
            )
            live()
            const response = await scope.services({ op: 'list', projectId })
            live()
            const result = forServiceTool(response)
            return { action: input.action, ...clipList(result.services ?? [], !!result.output) }
          }
          case 'services.logs': {
            const serviceId = input.serviceId
            await granted(
              '读取服务日志',
              `允许读取本项目已托管服务的日志。\n本次服务 ID 为 ${serviceId}`,
            )
            live()
            const response = await scope.services({ op: 'logs', serviceId, projectId })
            live()
            const result = forServiceTool(response)
            return { action: input.action, ...clip(result.output ?? '') }
          }
          case 'services.restart': {
            live()
            const serviceId = input.serviceId
            const list = forServiceTool(await scope.services({ op: 'list', projectId }))
            live()
            const managed = (list.services ?? []).find((service) => service.id === serviceId)
            if (!managed || managed.source !== 'managed') throw new TaskError('DENIED')
            await granted(
              '重启开发服务',
              `重启本项目已登记的托管服务，重启后仍限本项目已登记服务。\n本次服务：${managed.name}\n端口 ${managed.port}\n启动命令：${managed.command}`,
            )
            live()
            const response = await scope.services({ op: 'restart', serviceId, projectId })
            live()
            const result = forServiceTool(response)
            if (!result.service) throw new TaskError('NOT_READY')
            return { action: input.action, ...clip(JSON.stringify(result.service)) }
          }
        }
      }
      return await result()
    } catch (error) {
      throw escape(error)
    }
  }
}
