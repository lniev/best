import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { showSaveDialog } = vi.hoisted(() => ({ showSaveDialog: vi.fn() }))
vi.mock('electron', () => ({ dialog: { showSaveDialog } }))

import { AgentError } from '../../../../src/main/agent/errors'
import { createCloudFileSaver } from '../../../../src/main/agent/save-cloud-file'

const API = 'https://api.example.test'
const ID = '6f1c2c1e-7a4b-4d3e-9f2a-1b2c3d4e5f60'
const TOKEN = 'token-1'
// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const CHINESE = '云文件保存测试：你好，世界！\n第二行内容。'

function envelope(data: unknown) {
  return JSON.stringify({ code: 0, message: 'ok', data, requestId: 'req-1' })
}

function jsonResponse(body: string) {
  // Constructed from a local string; no network is touched.
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function textResponse(text: string) {
  return jsonResponse(envelope({ kind: 'text', name: 'note.txt', text }))
}

function pngResponse(data: Buffer) {
  return jsonResponse(
    envelope({ kind: 'image', name: 'pixel.png', data: `data:image/png;base64,${data.toString('base64')}` }),
  )
}

function guards() {
  const state = { valid: true, foreground: true, token: TOKEN }
  return {
    state,
    guards: {
      valid: () => state.valid,
      foreground: () => state.foreground,
      owner: () => ({}) as never,
      accessToken: () => state.token,
    },
  }
}

let dir: string
let fetchMock: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'best-save-cloud-file-'))
  showSaveDialog.mockReset()
  fetchMock = vi.spyOn(globalThis, 'fetch')
})

afterEach(() => {
  fetchMock.mockRestore()
  showSaveDialog.mockReset()
  try {
    chmodSync(dir, 0o700)
  } catch {
    // ignore
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('createCloudFileSaver', () => {
  it('保存中文文本并保留原样内容', async () => {
    const destination = join(dir, '中文.txt')
    fetchMock.mockResolvedValue(textResponse(CHINESE))
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: destination })
    const { guards: g } = guards()
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).resolves.toBe(true)
    expect(readFileSync(destination, 'utf8')).toBe(CHINESE)
    expect(statSync(destination).isFile()).toBe(true)
    expect(statSync(destination).mode & 0o777).toBe(0o600)
  })

  it('保存 PNG 二进制内容', async () => {
    const destination = join(dir, 'pixel.png')
    fetchMock.mockResolvedValue(pngResponse(PNG))
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: destination })
    const { guards: g } = guards()
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).resolves.toBe(true)
    expect(readFileSync(destination)).toEqual(PNG)
  })

  it('取消对话框时不写任何文件', async () => {
    fetchMock.mockResolvedValue(textResponse(CHINESE))
    showSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
    const { guards: g } = guards()
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('目标已存在时拒绝覆盖', async () => {
    const destination = join(dir, 'exists.txt')
    const original = '原有内容'
    writeFileSync(destination, original)
    fetchMock.mockResolvedValue(textResponse(CHINESE))
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: destination })
    const { guards: g } = guards()
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).rejects.toThrow(AgentError)
    expect(readFileSync(destination, 'utf8')).toBe(original)
  })

  it('选择已存在的空文件时同样拒绝覆盖', async () => {
    const destination = join(dir, 'empty.txt')
    writeFileSync(destination, '')
    fetchMock.mockResolvedValue(pngResponse(PNG))
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: destination })
    const { guards: g } = guards()
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).rejects.toThrow(AgentError)
    expect(readFileSync(destination)).toEqual(Buffer.alloc(0))
  })

  it('链接目标拒绝写入', async () => {
    const real = join(dir, 'real.txt')
    writeFileSync(real, 'real')
    const link = join(dir, 'link.txt')
    symlinkSync(real, link)
    fetchMock.mockResolvedValue(textResponse(CHINESE))
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: link })
    const { guards: g } = guards()
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).rejects.toThrow(AgentError)
    expect(readFileSync(real, 'utf8')).toBe('real')
  })

  it('用户身份切走后保存前后不能写文件', async () => {
    const destination = join(dir, 'after.txt')
    fetchMock.mockResolvedValue(textResponse(CHINESE))
    const { guards: g, state } = guards()
    showSaveDialog.mockImplementation(async () => {
      // login changed while the dialog was open
      state.token = 'token-2'
      return { canceled: false, filePath: destination }
    })
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).rejects.toThrow(AgentError)
    expect(() => statSync(destination)).toThrow()
  })

  it('请求已经开始后用户身份切走不能写入', async () => {
    const destination = join(dir, 'mid.txt')
    const { guards: g, state } = guards()
    fetchMock.mockImplementation(async () => {
      state.valid = false
      return textResponse(CHINESE)
    })
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: destination })
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).rejects.toThrow(AgentError)
    expect(showSaveDialog).not.toHaveBeenCalled()
    expect(() => statSync(destination)).toThrow()
  })

  it('响应体超过 8MiB 时限制流读取并拒绝', async () => {
    const destination = join(dir, 'big.txt')
    // Stream oversized body without ever materializing text().
    const chunk = new TextEncoder().encode('a'.repeat(1024 * 1024))
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 9) {
          controller.close()
          return
        }
        sent += 1
        controller.enqueue(chunk)
      },
    })
    fetchMock.mockResolvedValueOnce(
      new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: destination })
    const { guards: g } = guards()
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).rejects.toThrow(AgentError)
    // Stops reading once the cap is crossed, not after consuming everything.
    expect(sent).toBe(9)
    expect(showSaveDialog).not.toHaveBeenCalled()
    expect(() => statSync(destination)).toThrow()
  })

  it('声明 Content-Length 超过 8MiB 时拒绝', async () => {
    fetchMock.mockResolvedValue(
      new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(8 * 1024 * 1024 + 1) },
      }),
    )
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: join(dir, 'x.txt') })
    const { guards: g } = guards()
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).rejects.toThrow(AgentError)
    expect(showSaveDialog).not.toHaveBeenCalled()
  })

  it('目标为悬空链接时拒绝且不创建文件', async () => {
    const link = join(dir, 'dangling.txt')
    symlinkSync(join(dir, 'missing-target.txt'), link)
    fetchMock.mockResolvedValue(textResponse(CHINESE))
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: link })
    const { guards: g } = guards()
    const save = createCloudFileSaver(API, g)

    await expect(save(ID)).rejects.toThrow(AgentError)
    expect(() => statSync(join(dir, 'missing-target.txt'))).toThrow()
    expect(showSaveDialog).toHaveBeenCalledTimes(1)
  })
})
