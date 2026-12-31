import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { readFirefoxCookies } from '../../../../../src/main/browser/cookie-import/firefox'

function mozLz4Literal(data: Buffer) {
  const header = Buffer.alloc(12)
  header.write('mozLz40\0', 0, 8, 'latin1')
  header.writeUInt32LE(data.length, 8)
  const length = data.length
  const extra: number[] = []
  if (length >= 15) {
    let remaining = length - 15
    while (remaining >= 255) { extra.push(255); remaining -= 255 }
    extra.push(remaining)
  }
  return Buffer.concat([header, Buffer.from([Math.min(length, 15) << 4, ...extra]), data])
}

it('reads Firefox cookies and skips isolated contexts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-firefox-test-'))
  const path = join(dir, 'cookies.sqlite')
  try {
    const db = new DatabaseSync(path)
    db.exec(`
      CREATE TABLE moz_cookies (
        name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER,
        isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER, originAttributes TEXT
      );
      PRAGMA user_version = 16;
    `)
    const future = 1_900_000_000_000
    db.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'sid', 'secret', '.example.com', '/', future, 1, 1, 2, '',
    )
    db.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'container', 'skip', 'example.org', '/', future, 1, 0, 0, '^userContextId=1',
    )
    db.close()
    const result = await readFirefoxCookies({
      family: 'firefox', label: 'Firefox', profile: 'default', profileName: 'default',
      kind: 'firefox', cookiesPath: path,
    }, { now: () => 1_700_000_000_000 })
    expect(result.cookies).toHaveLength(1)
    expect(result.cookies[0]).toMatchObject({
      name: 'sid', value: 'secret', domain: '.example.com', hostOnly: false,
      secure: true, httpOnly: true, sameSite: 'lax',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reads Firefox sessionstore session cookies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-firefox-session-test-'))
  const path = join(dir, 'cookies.sqlite')
  try {
    const db = new DatabaseSync(path)
    db.exec(`
      CREATE TABLE moz_cookies (
        name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER,
        isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER, originAttributes TEXT
      );
      PRAGMA user_version = 16;
    `)
    db.close()
    const sessionDir = join(dir, 'sessionstore-backups')
    mkdirSync(sessionDir, { recursive: true })
    const data = Buffer.from(JSON.stringify({
      cookies: [{
        name: 'session', value: 'from-sessionstore', host: 'example.net', path: '/',
        expiry: 0, secure: true, httponly: true, sameSite: 1, originAttributes: '',
      }],
    }))
    writeFileSync(join(sessionDir, 'recovery.jsonlz4'), mozLz4Literal(data))
    const result = await readFirefoxCookies({
      family: 'firefox', label: 'Firefox', profile: 'default', profileName: 'default',
      kind: 'firefox', cookiesPath: path,
    }, { now: () => 1_700_000_000_000 })
    expect(result.cookies).toHaveLength(1)
    expect(result.cookies[0]).toMatchObject({
      name: 'session', value: 'from-sessionstore', domain: 'example.net',
      sameSite: 'no_restriction',
    })
    expect(result.cookies[0].expirationDate).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
