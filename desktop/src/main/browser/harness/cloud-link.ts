import type { SidebarBrowserState } from '@best/contracts'
import { cloudComputerResultSchema, remoteBrowserActionSchema } from '@best/contracts'
import {
  CloudComputerClient,
  type CloudConnection,
  type CloudLinkStatus,
  type CloudBindingContext,
  type BrowserBinding,
} from '../../computer-use/cloud-client'
import { BrowserError, type BrowserBackend } from './backend'

// A browser grant has a distinct device ID and key. The OS controller and the
// project filesystem are never available to this client.
export class BrowserLink {
  private client?: CloudComputerClient
  private scope?: string
  private state: CloudLinkStatus = { phase: 'off' }
  constructor(
    private connection: CloudConnection | undefined,
    private backend: BrowserBackend,
    private notify: () => void,
  ) {}
  status(scope?: string): SidebarBrowserState['sharedBrowser'] {
    return scope && scope === this.scope ? { phase: this.state.phase, name: this.state.name } : { phase: 'off' }
  }
  changeScope(scope: string) {
    if (this.scope && scope !== this.scope) this.close()
  }
  connect(scope: string) {
    if (!this.connection) throw new BrowserError('登录已失效，请重新登录。')
    this.close()
    this.scope = scope
    const client: CloudComputerClient = new CloudComputerClient(
      { ...this.connection, browser: true },
      (ctx) => this.bind(ctx, scope, client),
      (state) => {
        if (this.client !== client) return
        this.state = state
        this.notify()
      },
    )
    this.client = client
    client.start()
  }
  close() {
    const client = this.client
    this.client = undefined
    this.scope = undefined
    this.state = { phase: 'off' }
    if (client) {
      void client.close().catch(() => {})
      this.notify()
    }
  }
  private bind(ctx: CloudBindingContext, scope: string, owner: CloudComputerClient): BrowserBinding {
    const active = () => {
      ctx.active()
      if (this.scope !== scope || this.client !== owner || this.state.phase !== 'online')
        throw new BrowserError('网页共享已结束。')
    }
    // CloudComputerClient publishes the binding after this factory returns.
    // Every dispatched operation checks the assigned record via active().
    ctx.signal.throwIfAborted()
    const bound = this.backend.bind({
      task: { projectId: scope, permission: 'workspace-write' },
      active,
      signal: ctx.signal,
      stopBrowser: ctx.stop,
      remote: true,
      approve: async () => false,
      emit: () => {},
    })
    if (!bound) throw new BrowserError('浏览器不可用。')
    return {
      async executeBrowser(action, signal) {
        active()
        signal.throwIfAborted()
        const parsed = remoteBrowserActionSchema.safeParse(action)
        if (!parsed.success) return { ok: false, text: '未授权的网页请求。' }
        try {
          const result = await bound.execute(parsed.data)
          active()
          signal.throwIfAborted()
          const text = typeof result === 'string' ? result : result.text
          return cloudComputerResultSchema.parse({
            ok: !text.startsWith('验证未通过'),
            text: text.slice(0, 11999),
            ...(typeof result !== 'string' && { image: result.image }),
          })
        } catch (error) {
          return {
            ok: false,
            text: error instanceof BrowserError ? error.message : '网页操作未完成，请先检查页面状态。',
          }
        }
      },
      async dispose() {
        bound.dispose?.()
      },
    }
  }
}
