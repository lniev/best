import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ createFromBuffer: vi.fn() }))
vi.mock('electron', () => ({ nativeImage: native }))

import {
  createExecutionImages,
  executionImageData,
} from '../../../../src/main/filesystem/execution-images'
import { access, localToolsAvailable, openProject } from '../../../../src/main/projects/access'

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const JPEG =
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q=='
const WEBP = 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAyQkAP7f3+AA'
const pngBytes = Buffer.from(PNG, 'base64')

function withPngByte(index: number) {
  const data = Buffer.from(pngBytes)
  data[data.length - 12] = (data[data.length - 12] + index) & 0xff
  return data.toString('base64')
}

function imageRecord() {
  const calls: { original: Uint8Array; thumbnail: Uint8Array }[] = []
  let fail = 0
  const record = vi.fn((original: Uint8Array, thumbnail: Uint8Array) => {
    if (fail > 0) {
      fail--
      return undefined
    }
    calls.push({ original, thumbnail })
    return 'img-' + calls.length
  })
  return { calls, record, failNext: (n = 1) => (fail += n) }
}

function fakeThumbnail(thumb: Buffer = Buffer.from('thumb')) {
  const resized: { width: number; height: number }[] = []
  native.createFromBuffer.mockImplementation(() => ({
    isEmpty: () => false,
    getSize: () => ({ width: 600, height: 400 }),
    resize: (size: { width: number; height: number }) => {
      resized.push(size)
      return { toPNG: () => thumb }
    },
  }))
  return resized
}

const roots: string[] = []
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
  vi.clearAllMocks()
})

async function projectFixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-exec-image-'))
  roots.push(root)
  mkdirSync(join(root, 'project'), { recursive: true })
  const project = await openProject(join(root, 'project'))
  return { root, project, grant: access(project) }
}

it('stores a valid image once, sizes its thumbnail and publishes one batch of ids', async () => {
  const resized = fakeThumbnail()
  const { grant } = await projectFixture()
  const { calls, record } = imageRecord()
  const published: string[][] = []
  const images = createExecutionImages(grant, record, (ids) => published.push(ids))
  images.recordImages?.([
    { data: PNG, mimeType: 'image/png' },
    { data: PNG, mimeType: 'image/png' },
  ])
  expect(calls).toHaveLength(1)
  expect(Buffer.from(calls[0].original).equals(pngBytes)).toBe(true)
  expect(calls[0].thumbnail.toString()).toBe('thumb')
  expect(resized).toEqual([{ width: 420, height: 280 }])
  expect(published).toEqual([['img-1']])
})

it('rejects forged base64, unsupported MIME, SVG content and MIME/content mismatches', async () => {
  fakeThumbnail()
  const { grant } = await projectFixture()
  const { calls, record } = imageRecord()
  const published: string[][] = []
  const images = createExecutionImages(grant, record, (ids) => published.push(ids))
  images.recordImages?.([
    { data: PNG.slice(4), mimeType: 'image/png' },
    { data: PNG.replace('=', ''), mimeType: 'image/png' },
    { data: PNG, mimeType: 'image/svg+xml' },
    { data: PNG, mimeType: 'image/gif' },
    {
      data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'),
      mimeType: 'image/png',
    },
    { data: PNG, mimeType: 'image/jpeg' },
    { data: JPEG, mimeType: 'image/png' },
    { data: 'not base64!!!', mimeType: 'image/png' },
    { data: '', mimeType: 'image/png' },
  ])
  expect(calls).toEqual([])
  expect(published).toEqual([])
  expect(native.createFromBuffer).not.toHaveBeenCalled()
})

it('publishes the generated marker only for the generated result and deduplicates later views', async () => {
  fakeThumbnail()
  const { grant } = await projectFixture()
  const { record } = imageRecord()
  const publish = vi.fn()
  const images = createExecutionImages(grant, record, publish)
  images.recordImages?.([{ data: PNG, mimeType: 'image/png' }], 'generated')
  images.recordImages?.([{ data: PNG, mimeType: 'image/png' }])
  images.recordImages?.([{ data: JPEG, mimeType: 'image/jpeg' }])
  expect(publish.mock.calls).toEqual([[['img-1'], 'generated'], [['img-2'], undefined]])
})

it('keeps a valid image even when an earlier image fails to record', async () => {
  fakeThumbnail()
  const { grant } = await projectFixture()
  const { calls, record, failNext } = imageRecord()
  const published: string[][] = []
  const images = createExecutionImages(grant, record, (ids) => published.push(ids))
  failNext()
  images.recordImages?.([
    { data: PNG, mimeType: 'image/png' },
    { data: JPEG, mimeType: 'image/jpeg' },
  ])
  expect(calls).toHaveLength(1)
  expect(published).toEqual([['img-1']])
})

it('ignores record or publish failures without throwing', async () => {
  fakeThumbnail()
  const { grant } = await projectFixture()
  const record = vi.fn(() => {
    throw new Error('disk full')
  })
  const publish = vi.fn(() => {
    throw new Error('gone')
  })
  const images = createExecutionImages(grant, record, publish)
  expect(() => images.recordImages?.([{ data: PNG, mimeType: 'image/png' }])).not.toThrow()
  expect(publish).not.toHaveBeenCalled()

  const okRecord = vi.fn(() => 'id-1')
  const images2 = createExecutionImages(grant, okRecord, publish)
  expect(() => images2.recordImages?.([{ data: PNG, mimeType: 'image/png' }])).not.toThrow()
  expect(publish).toHaveBeenCalledOnce()
})

it('deduplicates identical bytes across calls in one turn but keeps distinct images', async () => {
  fakeThumbnail()
  const { grant } = await projectFixture()
  const { calls, record } = imageRecord()
  const published: string[][] = []
  const images = createExecutionImages(grant, record, (ids) => published.push(ids))
  images.recordImages?.([{ data: PNG, mimeType: 'image/png' }])
  images.recordImages?.([{ data: PNG, mimeType: 'image/png' }])
  images.recordImages?.([{ data: JPEG, mimeType: 'image/jpeg' }])
  images.recordImages?.([{ data: WEBP, mimeType: 'image/webp' }])
  expect(calls).toHaveLength(3)
  expect(published).toEqual([['img-1'], ['img-2'], ['img-3']])
})

it('processes at most 24 images from one call and drops duplicates in a later call', async () => {
  fakeThumbnail()
  const { grant } = await projectFixture()
  const { calls, record } = imageRecord()
  const published: string[][] = []
  const images = createExecutionImages(grant, record, (ids) => published.push(ids))
  const batch = Array.from({ length: 30 }, (_, i) => ({
    data: withPngByte(i),
    mimeType: 'image/png',
  }))
  images.recordImages?.(batch)
  expect(calls).toHaveLength(24)
  expect(published).toHaveLength(1)
  expect(published[0]).toHaveLength(24)
  images.recordImages?.(batch.slice(24))
  expect(calls).toHaveLength(24)
  images.recordImages?.([{ data: PNG, mimeType: 'image/png' }])
  expect(calls).toHaveLength(24)
})

it('rejects oversized payloads before decoding', async () => {
  fakeThumbnail()
  const { grant } = await projectFixture()
  const record = vi.fn(() => 'x')
  const images = createExecutionImages(grant, record, () => {})
  const huge = Buffer.alloc(8 * 1024 * 1024 + 4).toString('base64')
  images.recordImages?.([{ data: huge, mimeType: 'image/png' }])
  expect(record).not.toHaveBeenCalled()
  expect(native.createFromBuffer).not.toHaveBeenCalled()
})

it('converts only validated bytes into a data URL', () => {
  expect(executionImageData(pngBytes)).toEqual({ dataUrl: 'data:image/png;base64,' + PNG })
  expect(executionImageData(Buffer.from(JPEG, 'base64'))).toEqual({
    dataUrl: 'data:image/jpeg;base64,' + JPEG,
  })
  expect(executionImageData(Buffer.from(WEBP, 'base64'))).toEqual({
    dataUrl: 'data:image/webp;base64,' + WEBP,
  })
  expect(() => executionImageData(Buffer.from('<svg/>'))).toThrow()
  expect(() => executionImageData(new Uint8Array())).toThrow()
  expect(() => executionImageData(new Uint8Array(8 * 1024 * 1024 + 1))).toThrow()
})

const mac = it.runIf(localToolsAvailable)

mac('records a real project image by path once and refuses links and unsafe paths', async () => {
  fakeThumbnail()
  const { root, grant } = await projectFixture()
  writeFileSync(join(root, 'project', 'shot.png'), pngBytes)
  writeFileSync(join(root, 'project', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  writeFileSync(join(root, 'project', 'fake.jpg'), pngBytes)
  const outside = join(root, 'outside.png')
  writeFileSync(outside, pngBytes)
  symlinkSync(outside, join(root, 'project', 'link.png'))

  const { calls, record } = imageRecord()
  const published: string[][] = []
  const images = createExecutionImages(grant, record, (ids) => published.push(ids))
  images.recordImagePath?.('shot.png')
  images.recordImagePath?.('shot.png')
  images.recordImagePath?.('link.png')
  images.recordImagePath?.('icon.svg')
  images.recordImagePath?.('../outside.png')
  images.recordImagePath?.(outside)
  images.recordImagePath?.('fake.jpg')
  images.recordImagePath?.('.env.png')
  expect(calls).toHaveLength(1)
  expect(Buffer.from(calls[0].original).equals(pngBytes)).toBe(true)
  expect(published).toEqual([['img-1']])
})
