import { expect, it } from 'vitest'
import { parseBinaryCookies } from '../../../../../src/main/browser/cookie-import/safari'

function record(value: string) {
  const domain = Buffer.from('.example.com\0')
  const name = Buffer.from('sid\0')
  const path = Buffer.from('/\0')
  const data = Buffer.from(`${value}\0`)
  const size = 48 + domain.length + name.length + path.length + data.length
  const buffer = Buffer.alloc(size)
  buffer.writeUInt32LE(size, 0)
  buffer.writeUInt32LE(1 | 4 | (3 << 3), 8)
  buffer.writeUInt32LE(48, 16)
  buffer.writeUInt32LE(48 + domain.length, 20)
  buffer.writeUInt32LE(48 + domain.length + name.length, 24)
  buffer.writeUInt32LE(48 + domain.length + name.length + path.length, 28)
  buffer.writeDoubleLE(1_900_000_000 - 978_307_200, 40)
  let at = 48
  for (const item of [domain, name, path, data]) {
    item.copy(buffer, at)
    at += item.length
  }
  return buffer
}

function file(cookieRecord: Buffer) {
  const page = Buffer.alloc(12 + cookieRecord.length)
  page.writeUInt32BE(256, 0)
  page.writeUInt32LE(1, 4)
  page.writeUInt32LE(12, 8)
  cookieRecord.copy(page, 12)
  const header = Buffer.alloc(8)
  header.write('cook', 0, 4, 'latin1')
  header.writeUInt32BE(1, 4)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(page.length)
  return Buffer.concat([header, size, page])
}

it('parses Safari binary cookie flags, offsets, expiry and strings', () => {
  const cookies = parseBinaryCookies(file(record('secret')))
  expect(cookies).toEqual([expect.objectContaining({
    name: 'sid', value: 'secret', domain: '.example.com', hostOnly: false,
    path: '/', secure: true, httpOnly: true, sameSite: 'strict',
    expirationDate: 1_900_000_000,
  })])
  expect(parseBinaryCookies(Buffer.from('bad'))).toEqual([])
})
