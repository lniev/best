import { existsSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handler: undefined as undefined | ((req: { params: unknown }, extra: { signal: AbortSignal }) => Promise<unknown>),
  options: undefined as
    | undefined
    | { command?: string; args?: string[]; cwd?: string; env?: Record<string, string> },
  callTool: vi.fn(),
  verify: vi.fn<() => Promise<{ entry: string; helper: string; version: string }>>(),
}))

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    setRequestHandler(
      _schema: unknown,
      handler: (req: { params: unknown }, extra: { signal: AbortSignal }) => Promise<unknown>,
    ) {
      h.handler = handler
    }
    onerror?: () => void
    async connect() {}
    getServerVersion() {
      return { name: 'dsh_cua', version: '0.3' }
    }
    async listTools() {
      return {
        tools: ['cua_get_api_reference', 'cua_run_code', 'cua_reset'].map((name) => ({
          name,
          inputSchema: { type: 'object' },
        })),
      }
    }
    callTool(...args: unknown[]) {
      return h.callTool(...args)
    }
    async close() {}
  },
}))

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    constructor(options: { command?: string; args?: string[]; cwd?: string; env?: Record<string, string> }) {
      h.options = options
    }
    async close() {}
  },
}))

vi.mock('../../../../src/main/computer-use/provider-probe', () => ({
  verifyBundledRuntime: () => h.verify(),
  probeComputerUse: vi.fn(),
}))

import { connectComputerUse } from '../../../../src/main/computer-use/provider'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const schema = {
  type: 'object',
  properties: { decision: { type: 'string', title: 'Decision', enum: ['Allow for this session', 'Deny'] } },
  required: ['decision'],
}
const inHouse = /^(?:.*\/)?(?:tmp|var)\/.*best-cua-/
const RUN = 'cua_run_code'

describe('connectComputerUse', () => {
  beforeEach(() => {
    h.options = undefined
    h.handler = undefined
    h.verify.mockReset()
    h.verify.mockResolvedValue({
      entry: '/fake/main.mjs',
      helper: '/fake/DSH Computer Use.app/Contents/MacOS/dsh-cua-native',
      version: '1.2.3',
    })
  })

  it('routes elicitation through ask and keeps multimodal results', async () => {
    const ask = vi.fn(async (_m: string, _l: string[], _s: AbortSignal) => 0)
    let controller: AbortController | undefined
    h.callTool.mockImplementation(async () => {
      expect(h.handler).toBeDefined()
      controller = new AbortController()
      const extra = { signal: controller.signal }
      const ok = await h.handler!({ params: { mode: 'form', message: 'Allow?', requestedSchema: schema } }, extra)
      expect(ok).toMatchObject({ action: 'accept', content: { decision: 'Allow for this session' } })
      expect(ask.mock.calls[0][2]).toEqual(expect.any(AbortSignal))
      expect(ask.mock.calls[0][2]).not.toBe(extra.signal)
      expect(ask.mock.calls[0][2].aborted).toBe(false)
      controller.abort()
      expect(ask.mock.calls[0][2].aborted).toBe(true)
      const bad = await h.handler!(
        {
          params: {
            mode: 'form',
            message: 'Allow?',
            requestedSchema: { type: 'object', properties: { decision: { type: 'number' } }, required: ['decision'] },
          },
        },
        extra,
      )
      expect(bad).toMatchObject({ action: 'decline' })
      expect(ask).toHaveBeenCalledTimes(1)
      return {
        content: [
          { type: 'text', text: 'done' },
          { type: 'image', mimeType: 'image/png', data: PNG },
        ],
      }
    })
    const session = await connectComputerUse(new AbortController().signal, ask)
    try {
      const env = h.options!.env!
      expect(h.options!.command).toBe(process.execPath)
      expect(h.options!.args).toEqual(['--expose-internals', '/fake/main.mjs'])
      expect(env.DSH_CUA_CONSENT).toBe('elicit')
      expect(env.ELECTRON_RUN_AS_NODE).toBe('1')
      expect(env.DSH_HOME).toMatch(inHouse)
      expect(h.options!.cwd).toMatch(inHouse)
      expect(env.HOME).toMatch(inHouse)
      expect(env.DSH_CUA_WORKSPACE).toMatch(inHouse)
      expect(env.TMPDIR).toMatch(inHouse)
      expect(env.PATH).toBe('/usr/bin:/bin')
      expect(env.DSH_PERMISSION_MODE).toBe('workspace-write')
      expect(Object.keys(env).sort()).toEqual([
        'DSH_CUA_CONSENT',
        'DSH_CUA_WORKSPACE',
        'DSH_HOME',
        'DSH_PERMISSION_MODE',
        'ELECTRON_RUN_AS_NODE',
        'HOME',
        'PATH',
        'TMPDIR',
      ])
      expect(Object.keys(env).filter((k) => /KEY|TOKEN|SECRET|PASS/i.test(k))).toEqual([])
      const result = await session.call(
        RUN,
        { code: 'screenshot()', description: '独立验证' },
        new AbortController().signal,
      )
      expect(result.content).toEqual([
        { type: 'text', text: 'done' },
        { type: 'image', mimeType: 'image/png', data: PNG },
      ])
    } finally {
      await session.close()
    }
  })

  it('rejects unknown sandbox_permissions and refuses calls after close', async () => {
    h.callTool.mockReset()
    const session = await connectComputerUse(
      new AbortController().signal,
      vi.fn(async () => null),
    )
    try {
      await expect(
        session.call(
          RUN,
          { code: 'x', description: '独立验证', sandbox_permissions: 'danger-full-access' },
          new AbortController().signal,
        ),
      ).rejects.toThrow()
      expect(h.callTool).not.toHaveBeenCalled()
    } finally {
      await session.close()
    }
    await expect(session.call('cua_reset', {}, new AbortController().signal)).rejects.toThrow()
    expect(h.callTool).not.toHaveBeenCalled()
  })

  it('a cancelled ask does not authorize a tool and closing cleans its temp root', async () => {
    h.callTool.mockReset()
    const askController = new AbortController()
    let captured: AbortSignal | undefined
    const session = await connectComputerUse(
      new AbortController().signal,
      vi.fn(async (_m: string, _l: string[], signal: AbortSignal) => {
        captured = signal
        expect(signal).toEqual(expect.any(AbortSignal))
        expect(signal.aborted).toBe(false)
        askController.abort()
        expect(signal.aborted).toBe(true)
        return 0
      }),
    )
    const temp = h.options!.env!.DSH_HOME!.replace(/\/dsh$/, '')
    h.callTool.mockImplementationOnce(async () => {
      const result = await h.handler!(
        { params: { mode: 'form', message: 'Allow?', requestedSchema: schema } },
        { signal: askController.signal },
      )
      expect(result).toEqual({ action: 'cancel' })
      return { content: [{ type: 'text', text: 'done' }] }
    })
    try {
      await session.call(RUN, { code: 'run()', description: '独立验证' }, new AbortController().signal)
      expect(captured).toBeDefined()
      expect(h.callTool.mock.calls[0][0]).toMatchObject({
        name: RUN,
        arguments: { code: 'run()', description: '独立验证' },
      })
    } finally {
      await session.close()
    }
    expect(existsSync(temp)).toBe(false)
  })

  it('does not connect when the bundled runtime cannot be verified', async () => {
    h.verify.mockRejectedValue(new Error('内置 Computer Use 执行器校验失败。'))
    await expect(
      connectComputerUse(
        new AbortController().signal,
        vi.fn(async () => null),
      ),
    ).rejects.toThrow('电脑操作连接失败。')
    expect(h.verify).toHaveBeenCalledTimes(1)
    expect(h.options).toBeUndefined()
  })
})
