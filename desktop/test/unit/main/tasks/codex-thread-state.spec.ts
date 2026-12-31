import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { linuxWriterHeld, probeCodexWriter } from '../../../../src/main/tasks/codex-thread-state'

it('checks only an existing native UUID without creating, deleting or following a lock', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'best-thread-state-'))
  const dir = join(home, 'thread-writer-locks')
  const id = '01900000-0000-7000-8000-000000000123'
  try {
    expect(probeCodexWriter(home, id)).toBe('available')
    expect(existsSync(dir)).toBe(false)
    expect(probeCodexWriter(home, '../other')).toBe('unknown')
    expect(probeCodexWriter('relative', id)).toBe('unknown')
    mkdirSync(dir)
    const file = join(dir, id + '.lock')
    writeFileSync(file, '')
    if (process.platform === 'darwin' || process.platform === 'linux')
      expect(probeCodexWriter(home, id)).toBe('available')
    expect(existsSync(file)).toBe(true)
    if (process.platform === 'win32') return
    const link = randomUUID()
    symlinkSync(file, join(dir, link + '.lock'))
    expect(probeCodexWriter(home, link)).toBe('unknown')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('distinguishes Linux flock holders from waiters, shared locks and unrelated inodes', () => {
  const sample = '1: FLOCK ADVISORY WRITE 2001 08:1a:7864554 0 EOF'
  expect(linuxWriterHeld(sample, 0x81an, 7864554n)).toBe(true)
  expect(linuxWriterHeld(sample, 0x81bn, 7864554n)).toBe(false)
  expect(linuxWriterHeld(sample, 0x81an, 7864555n)).toBe(false)
  for (const other of [sample.replace('WRITE', 'READ'), sample.replace(': ', ': -> '), sample.replace('FLOCK', 'POSIX')])
    expect(linuxWriterHeld(other, 0x81an, 7864554n)).toBe(false)
})
