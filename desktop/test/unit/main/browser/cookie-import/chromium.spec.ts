import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { readChromiumCookies } from '../../../../../src/main/browser/cookie-import/chromium'

it('reads plaintext and v10-encrypted Chromium cookies without touching the source DB', async () => {
  const home = mkdtempSync(join(tmpdir(), 'best-chromium-test-'))
  const path = join(home, 'Cookies')
  try {
    const db = new DatabaseSync(path)
    db.exec(`
      CREATE TABLE meta (key TEXT, value TEXT);
      INSERT INTO meta VALUES ('version', '24');
      CREATE TABLE cookies (
        host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
        is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, expires_utc INTEGER,
        priority INTEGER, top_frame_site_key TEXT, has_cross_site_ancestor INTEGER
      );
    `)
    const key = pbkdf2Sync('test-password', 'saltysalt', 1003, 16, 'sha1')
    const host = 'example.com'
    const plain = Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from('secret')])
    const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
    const encrypted = Buffer.concat([Buffer.from('v10'), cipher.update(plain), cipher.final()])
    const future = BigInt(1_900_000_000 + 11_644_473_600) * 1_000_000n
    db.prepare(`INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('example.com', 'sid', '', encrypted, '/', 1, 1, 1, future, 1, '', 0)
    db.prepare(`INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('.other.org', 'plain', 'value', new Uint8Array(), '/', 0, 0, 2, future, 2, 'https://site.test', 0)
    db.close()

    const result = await readChromiumCookies({
      family: 'chrome', label: 'Google Chrome', profile: 'Default', profileName: 'Default',
      kind: 'chromium', cookiesPath: path, keychain: { service: 'Chrome Safe Storage', account: 'Chrome' },
    }, {
      now: () => 1_700_000_000_000,
      getKey: async () => ({ mode: 'aes-128-cbc', keysByVersion: { v10: key } }),
    })
    expect(result.cookies.map((cookie) => [cookie.name, cookie.value])).toEqual([
      ['sid', 'secret'],
      ['plain', 'value'],
    ])
    expect(result.cookies[0]).toMatchObject({ hostOnly: true, secure: true, httpOnly: true, sameSite: 'lax' })
    expect(result.cookies[1]).toMatchObject({
      hostOnly: false,
      partitionKey: { topLevelSite: 'https://site.test', hasCrossSiteAncestor: false },
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
