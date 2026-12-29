import { randomUUID } from 'node:crypto'
import type { PluginToolInput, BackendTool, BackendGrant } from '@best/contracts'
import type { InstalledBackend } from './registry'
import { runBackend } from './run'
import { ensure } from '../agent/errors'

const MAX_TOOLS = 256
const MAX_BYTES = 192 * 1024
const MAX_CONCURRENCY = 4

interface Pair {
  record: InstalledBackend
  tool: BackendTool
  signal: AbortSignal
}

function isWrite(tool: BackendTool): boolean {
  return tool.permissions.includes('project.write')
}

function isNetwork(tool: BackendTool): boolean {
  return tool.permissions.includes('network')
}

function grantCovers(grant: BackendGrant, tool: BackendTool, projectId: string): boolean {
  return (
    grant.projectId === projectId &&
    grant.tools.includes(tool.name) &&
    tool.permissions.every((p) => grant.permissions.includes(p))
  )
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8')
}

// Mirrors the DSH MCP manager lifecycle: one stable controller per plugin/project pair, reused across turns until revocation.
export class BackendBindings {
  private readonly controllers = new Map<string, AbortController>()
  private readonly writers = new Set<string>()
  private readonly running = new Map<string, number>()

  constructor(
    private readonly load: () => readonly InstalledBackend[],
    private readonly project: (id: string) => string,
    private readonly valid: () => boolean,
  ) {}

  revoke(id?: string, projectId?: string): void {
    for (const [key, controller] of this.controllers) {
      const [pluginId, pid] = key.split('/')
      if ((id === undefined || id === pluginId) && (projectId === undefined || projectId === pid)) {
        controller.abort()
        this.controllers.delete(key)
      }
    }
  }

  close(): void {
    for (const controller of this.controllers.values()) controller.abort()
    this.controllers.clear()
  }

  bind(
    projectId: string,
    readOnly: boolean,
    active: () => void,
    signal: AbortSignal,
    fallback?: (input: PluginToolInput) => Promise<string>,
  ): ((input: PluginToolInput) => Promise<string>) | undefined {
    const controllerFor = (pluginId: string): AbortController => {
      const key = `${pluginId}/${projectId}`
      let controller = this.controllers.get(key)
      if (!controller || controller.signal.aborted) {
        controller = new AbortController()
        this.controllers.set(key, controller)
      }
      return controller
    }

    const local = new Map<string, Pair>()
    for (const record of this.load()) {
      if (!record.enabled) continue
      const manifest = record.bundle.manifest
      for (const tool of manifest.tools) {
        if (readOnly && (isWrite(tool) || isNetwork(tool))) continue
        if (!record.grants.some((g) => grantCovers(g, tool, projectId))) continue
        local.set(randomUUID(), { record, tool, signal: controllerFor(manifest.id).signal })
      }
    }
    if (local.size === 0) return fallback

    const guard = (): void => {
      ensure(this.valid(), '后端绑定已失效')
      active()
      ensure(!signal.aborted, '当前回合已取消')
    }

    return async (input: PluginToolInput): Promise<string> => {
      guard()
      if (input.op === 'list') {
        const items: unknown[] = []
        let bytes = 50
        let truncated = false
        const push = (item: unknown): boolean => {
          const size = byteLength(item) + 1
          if (items.length >= MAX_TOOLS || bytes + size > MAX_BYTES) {
            truncated = true
            return false
          }
          items.push(item)
          bytes += size
          return true
        }
        let others: unknown[] = []
        if (fallback) {
          try {
            const result = JSON.parse(await fallback({ op: 'list' }))
            if (Array.isArray(result.tools)) others = result.tools
          } catch {
            /* Offline remote services must not block local tools. */
          }
          guard()
        }
        for (const [linkId, pair] of local) {
          if (pair.signal.aborted) continue
          const { manifest } = pair.record.bundle
          if (
            !push({
              source: 'local-backend',
              pluginId: manifest.id,
              pluginName: manifest.name,
              permissions: pair.tool.permissions,
              name: pair.tool.name,
              linkId,
              description: pair.tool.description,
              inputSchema: pair.tool.inputSchema,
            })
          )
            break
        }
        for (const remote of others) if (!push(remote)) break
        return JSON.stringify({ tools: items, truncated })
      }

      const pair = input.linkId ? local.get(input.linkId) : undefined
      if (!pair) {
        ensure(fallback !== undefined, '未知的工具链接')
        return fallback(input)
      }
      const { record, tool } = pair
      const pluginId = record.bundle.manifest.id
      const grantSignal = pair.signal
      ensure(!grantSignal.aborted, '插件授权已撤销')
      const live = this.load().find((r) => r.bundle.manifest.id === pluginId)
      ensure(live?.enabled && live.bundle.digest === record.bundle.digest, '插件已停用')
      ensure(
        live.grants.some((g) => grantCovers(g, tool, projectId)),
        '插件授权不再覆盖该操作',
      )
      const root = this.project(projectId)
      guard()

      const write = isWrite(tool)
      const writerKey = projectId
      const count = this.running.get(pluginId) ?? 0
      ensure(count < MAX_CONCURRENCY, '插件并发数已达上限')
      if (write) {
        ensure(!this.writers.has(writerKey), '该插件正在执行写操作')
        this.writers.add(writerKey)
      }
      this.running.set(pluginId, count + 1)
      try {
        const combined = AbortSignal.any([signal, grantSignal])
        guard()
        const assertLive = () => {
          guard()
          ensure(!grantSignal.aborted && this.project(projectId) === root, '项目或插件授权已变化')
        }
        const output = await runBackend(record.bundle, tool, input.args ?? {}, root, combined, assertLive)
        assertLive()
        return JSON.stringify({ pluginName: record.bundle.manifest.name, name: tool.name, output })
      } finally {
        if (write) this.writers.delete(writerKey)
        const left = (this.running.get(pluginId) ?? 1) - 1
        if (left <= 0) this.running.delete(pluginId)
        else this.running.set(pluginId, left)
      }
    }
  }
}
