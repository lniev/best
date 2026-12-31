import { createCipheriv } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import {
  findChromiumExtensions, readChromiumHistory, readChromiumPasswords,
} from '../../../../../src/main/browser/cookie-import/browser-data'
import { deriveChromiumKey } from '../../../../../src/main/browser/cookie-import/decrypt'

it('reads Chromium history URLs in timestamp order and ignores hidden entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-browser-history-'))
  try {
    const db = new DatabaseSync(join(dir, 'History'))
    db.exec('CREATE TABLE urls (url TEXT, title TEXT, last_visit_time INTEGER, hidden INTEGER);')
    const visit = (seconds: number) => BigInt(seconds + 11_644_473_600) * 1_000_000n
    db.prepare('INSERT INTO urls VALUES (?, ?, ?, ?)').run('https://older.example/path', 'Older', visit(1_700_000_000), 0)
    db.prepare('INSERT INTO urls VALUES (?, ?, ?, ?)').run('https://secret.example/?token=1', '', visit(1_700_000_100), 1)
    db.prepare('INSERT INTO urls VALUES (?, ?, ?, ?)').run('https://newer.example/', 'Newer', visit(1_700_000_200), 0)
    db.prepare('INSERT INTO urls VALUES (?, ?, ?, ?)').run('javascript:alert(1)', 'bad', visit(1_700_000_300), 0)
    db.close()
    const entries = readChromiumHistory(dir)
    expect(entries.map((entry) => entry.url)).toEqual(['https://newer.example/', 'https://older.example/path'])
    expect(entries[0].at).toBe(1_700_000_200_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('decrypts Chromium login data and picks the newest installed extension version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-browser-data-'))
  try {
    const db = new DatabaseSync(join(dir, 'Login Data'))
    db.exec(`
      CREATE TABLE logins (
        origin_url TEXT, username_value TEXT, password_value BLOB,
        blacklisted_by_user INTEGER, date_last_used INTEGER
      );
    `)
    const key = deriveChromiumKey('peanuts', 1)
    const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
    const encrypted = Buffer.concat([Buffer.from('v10'), cipher.update('pw-value'), cipher.final()])
    db.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)').run(
      'https://login.example/account', 'alice', encrypted, 0, 2,
    )
    db.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)').run(
      'https://ignored.example/', 'bob', 'plain', 1, 3,
    )
    db.close()
    const result = await readChromiumPasswords({
      family: 'chrome', label: 'Google Chrome', profile: 'Default', profileName: 'Default',
      kind: 'chromium', cookiesPath: join(dir, 'Network', 'Cookies'), profileDir: dir,
      platform: 'linux', keyProvider: 'linux-secret-service', keychainIdentifier: 'chrome',
    })
    expect(result.passwords).toEqual([
      { origin: 'https://login.example', username: 'alice', password: 'pw-value' },
    ])

    const ext = join(dir, 'Extensions', 'a'.repeat(32))
    mkdirSync(join(ext, '1.2.0'), { recursive: true })
    mkdirSync(join(ext, '1.10.0'), { recursive: true })
    writeFileSync(join(ext, '1.2.0', 'manifest.json'), '{}')
    writeFileSync(join(ext, '1.10.0', 'manifest.json'), '{}')
    expect(findChromiumExtensions(dir)).toEqual([
      { id: 'a'.repeat(32), version: '1.10.0', directory: join(ext, '1.10.0') },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
