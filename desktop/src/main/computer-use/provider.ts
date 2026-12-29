import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { verifyBundledRuntime } from './provider-probe'

export { probeComputerUse } from './provider-probe'

export interface ComputerUseSession {
  call(
    name: 'cua_get_api_reference' | 'cua_run_code' | 'cua_reset',
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{
    content: ({ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string })[]
    isError?: boolean
  }>
  close(): Promise<void>
}

type Tool = Parameters<ComputerUseSession['call']>[0]
type CallResult = Awaited<ReturnType<ComputerUseSession['call']>>
type Block = CallResult['content'][number]

const TIMEOUT = 15_000
const CALL_TIMEOUT = 120_000
const MiB = 1024 * 1024
const TOOLS: readonly Tool[] = ['cua_get_api_reference', 'cua_run_code', 'cua_reset']

const form = z.object({
  mode: z.literal('form').optional(),
  message: z.string().trim().min(1).max(4096),
  requestedSchema: z.strictObject({
    type: z.literal('object'),
    properties: z.strictObject({
      decision: z.strictObject({
        type: z.literal('string'),
        title: z.literal('Decision'),
        enum: z
          .array(
            z
              .string()
              .trim()
              .min(1)
              .max(256)
              .regex(/^[^\p{Cc}\p{Cf}]+$/u),
          )
          .min(2)
          .max(8)
          .refine((a) => new Set(a).size === a.length),
      }),
    }),
    required: z.tuple([z.literal('decision')]),
  }),
})
const runCode = z.strictObject({
  code: z
    .string()
    .min(1)
    .refine((v) => Buffer.byteLength(v) <= 128 * 1024),
  description: z.string().trim().min(1).max(4096),
  timeoutMs: z.number().int().min(1).max(CALL_TIMEOUT).optional(),
})
const empty = z.strictObject({})
const inputs: Record<Tool, z.ZodType<Record<string, unknown>>> = {
  cua_get_api_reference: empty,
  cua_run_code: runCode,
  cua_reset: empty,
}
const canonical = (data: string, mime: string): boolean => {
  const head: Record<string, string> = { 'image/png': 'iVBORw0KGgo', 'image/jpeg': '/9j/', 'image/webp': 'UklGR' }
  if (!data.startsWith(head[mime]) || data.length % 4 !== 0) return false
  const bytes = Buffer.from(data, 'base64')
  return bytes.toString('base64') === data
}
const resultSchema = z.object({
  content: z
    .array(
      z.union([
        z.object({ type: z.literal('text'), text: z.string() }),
        z.object({
          type: z.literal('image'),
          mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
          data: z
            .string()
            .min(1)
            .refine((d) => d.length <= 12 * MiB, 'too large'),
        }),
      ]),
    )
    .min(1)
    .max(64),
  isError: z.boolean().optional(),
})
function parseResult(raw: unknown): CallResult {
  const parsed = resultSchema.safeParse(raw)
  if (!parsed.success) throw new Error('bad result')
  let text = 0
  let image = 0
  const content: Block[] = []
  for (const b of parsed.data.content) {
    if (b.type === 'text') {
      text += Buffer.byteLength(b.text)
      if (text > 4 * MiB) throw new Error('too large')
      content.push({ type: 'text', text: b.text })
    } else {
      image += b.data.length
      if (image > 12 * MiB || !canonical(b.data, b.mimeType)) throw new Error('bad image')
      content.push(b)
    }
  }
  return parsed.data.isError === undefined ? { content } : { content, isError: parsed.data.isError }
}

export async function connectComputerUse(
  signal: AbortSignal,
  ask: (message: string, labels: string[], signal: AbortSignal) => Promise<number | null>,
): Promise<ComputerUseSession> {
  signal.throwIfAborted()
  const lifetime = new AbortController()
  let active: AbortSignal | undefined
  let closing: Promise<void> | undefined
  let tail = Promise.resolve()
  let root: string | undefined
  let transport: StdioClientTransport | undefined
  const client = new Client(
    { name: 'best-computer-use', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  )
  function close() {
    return (closing ??= Promise.resolve().then(async () => {
      signal.removeEventListener('abort', onAbort)
      lifetime.abort()
      await client.close().catch(() => {})
      await transport?.close().catch(() => {})
      if (root) await rm(root, { recursive: true, force: true }).catch(() => {})
    }))
  }
  const onAbort = () => {
    void close()
  }
  client.onerror = onAbort
  client.onclose = onAbort
  client.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
    const value = form.safeParse(request.params)
    if (!value.success) return { action: 'decline' as const }
    const labels = value.data.requestedSchema.properties.decision.enum
    const call = active
    if (!call || call.aborted) return { action: 'cancel' as const }
    const merged = AbortSignal.any([extra.signal, call, lifetime.signal])
    if (merged.aborted) return { action: 'cancel' as const }
    const index = await ask(value.data.message, [...labels], merged).catch(() => null)
    if (merged.aborted || active !== call) return { action: 'cancel' as const }
    if (index === null || !Number.isInteger(index) || index < 0 || index >= labels.length) {
      return { action: 'decline' as const }
    }
    return { action: 'accept' as const, content: { decision: labels[index] } }
  })
  try {
    const { entry } = await verifyBundledRuntime()
    const base = await realpath(tmpdir())
    root = await mkdtemp(base + '/best-cua-')
    const workspace = root + '/workspace'
    const dsh = root + '/dsh'
    await mkdir(dsh, { mode: 0o700 })
    await mkdir(workspace, { mode: 0o700 })
    transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--expose-internals', entry],
      cwd: workspace,
      env: {
        HOME: root,
        DSH_HOME: dsh,
        DSH_CUA_WORKSPACE: workspace,
        DSH_CUA_CONSENT: 'elicit',
        DSH_PERMISSION_MODE: 'workspace-write',
        PATH: '/usr/bin:/bin',
        TMPDIR: root + '/',
        ELECTRON_RUN_AS_NODE: '1',
      },
      stderr: 'ignore',
      maxBufferSize: 16 * MiB,
    })
    signal.addEventListener('abort', onAbort, { once: true })
    const deadline = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(TIMEOUT)])
    deadline.throwIfAborted()
    await client.connect(transport, { signal: deadline, timeout: TIMEOUT })
    const list = await client.listTools(undefined, { signal: deadline, timeout: TIMEOUT })
    deadline.throwIfAborted()
    if (client.getServerVersion()?.name !== 'dsh_cua' || !TOOLS.every((t) => list.tools.some((x) => x.name === t))) {
      throw new Error('bad server')
    }
  } catch {
    const canceled = signal.aborted
    await close()
    if (canceled) throw new Error('电脑操作已取消。')
    throw new Error('电脑操作连接失败。')
  }
  return {
    close,
    call(name, args, callSignal) {
      if (lifetime.signal.aborted) return Promise.reject(new Error('电脑操作连接已关闭。'))
      const parsed =
        TOOLS.includes(name) && args !== null && typeof args === 'object' && !Array.isArray(args)
          ? inputs[name].safeParse(args)
          : undefined
      if (!parsed?.success) return Promise.reject(new Error('电脑操作请求无效。'))
      if (signal.aborted || callSignal.aborted) return Promise.reject(new Error('电脑操作已取消。'))
      const result = tail.then(async () => {
        const s = AbortSignal.any([signal, callSignal, lifetime.signal, AbortSignal.timeout(CALL_TIMEOUT)])
        if (closing) throw new Error('电脑操作连接已关闭。')
        if (s.aborted) throw new Error('电脑操作已取消。')
        active = name === 'cua_run_code' ? s : undefined
        try {
          const raw = await client.callTool({ name, arguments: parsed.data }, undefined, {
            signal: s,
            timeout: CALL_TIMEOUT,
          })
          s.throwIfAborted()
          return parseResult(raw)
        } catch {
          const canceled = s.aborted
          await close()
          throw new Error(canceled ? '电脑操作已取消。' : '电脑操作调用失败。')
        } finally {
          active = undefined
        }
      })
      tail = result.then(
        () => undefined,
        () => undefined,
      )
      return result
    },
  }
}
