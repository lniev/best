import { expect, it } from 'vitest'
import { TerminalOutput, redactTerminalLine } from '../../../../../src/main/terminal/interactive/output'
import { redactServiceText } from '../../../../../src/main/terminal/services/runner'

it('keeps the last 16000 UTF-16 chars by line and slices with accurate truncation', () => {
  const output = new TerminalOutput()
  expect(output.read()).toEqual({ output: '', truncated: false })
  output.append('one\ntwo\nthree\n')
  expect(output.read()).toEqual({ output: 'one\ntwo\nthree\n', truncated: false })
  expect(output.read(2)).toEqual({ output: 'two\nthree\n', truncated: true })
  expect(output.read(3)).toEqual({ output: 'one\ntwo\nthree\n', truncated: false })
  expect(output.read(0)).toEqual({ output: '', truncated: true })
  output.clear()
  for (let i = 0; i < 4; i += 1) output.append(`${'x'.repeat(5000)}\n`)
  const retained = output.read()
  expect(retained.output.length).toBe(16000)
  expect(retained.output.endsWith('\n')).toBe(true)
  expect(retained.truncated).toBe(true)
  output.clear()
  expect(output.read()).toEqual({ output: '', truncated: false })
})

it('caps merged completed and unfinished output and drops a split leading surrogate', () => {
  const output = new TerminalOutput()
  output.append(`${'0123456789\n'.repeat(1800)}${'tail'.repeat(100)}`)
  const retained = output.read()
  expect(retained.output.length).toBe(16000)
  expect(retained.output.endsWith('tail'.repeat(100))).toBe(true)
  expect(retained.truncated).toBe(true)
  expect(output.read(1)).toEqual({ output: 'tail'.repeat(100), truncated: true })
  output.clear()
  output.append(`${'😀'}${'x'.repeat(15997)}\nz`)
  const capped = output.read()
  expect(capped.output.length).toBe(15999)
  expect(capped.output.startsWith('x')).toBe(true)
  expect(capped.output.endsWith('\nz')).toBe(true)
  expect(capped.truncated).toBe(true)
})

it('drops an overlong line without exposing its discarded prefix', () => {
  const output = new TerminalOutput()
  output.append(`secret-prefix ${'x'.repeat(17000)}`)
  expect(output.read()).toEqual({ output: '', truncated: true })
  output.append('\nvisible\n')
  expect(output.read()).toEqual({ output: 'visible\n', truncated: true })
})

it('filters terminal sequences across chunks and handles CR, backspace and lone surrogates', () => {
  const output = new TerminalOutput()
  output.append('a\x1b[31mb\x1b[0m\x1b]0;t\x07c\x1bPq\x1b\\d\n')
  output.append('\x1b[')
  output.append('32mok\x1b]0;ti')
  output.append('tle\x07!\n')
  expect(output.read()).toEqual({ output: 'abcd\nok!\n', truncated: false })
  output.append('one\r')
  output.append('\ntwo\r\nthree\rfo')
  expect(output.read()).toEqual({ output: 'abcd\nok!\none\ntwo\nfo', truncated: false })
  output.append('ur\nprogress 10%\rprogress 2')
  expect(output.read().output.endsWith('progress 2')).toBe(true)
  output.append('0%\n')
  expect(output.read().output.endsWith('four\nprogress 20%\n')).toBe(true)
  output.append('ab\b😀\x00\x7f\n\ud800\n')
  expect(output.read().output.endsWith('a😀\n\ufffd\n')).toBe(true)
})

it('swallows C1 sequences and preserves the line when CR is followed by invisible controls', () => {
  const output = new TerminalOutput()
  output.append('a\u009d0;x')
  output.append('\u009cb\u009b3')
  output.append('1mc\u0090q\u009cd\n')
  expect(output.read()).toEqual({ output: 'abcd\n', truncated: false })
  output.append('keep\r\x1b[31m\nline\r\u009b31m\n')
  expect(output.read().output).toBe('abcd\nkeep\nline\n')
  output.append('old\r\x1b[0mnew\n')
  expect(output.read().output).toBe('abcd\nkeep\nline\nnew\n')
})

it('redacts sensitive lines and unfinished lines', () => {
  const output = new TerminalOutput()
  output.append([
    'Authorization: Bearer abcdefghijk',
    'Cookie: a=1; b=secret',
    'Set-Cookie: sid=topsecret',
    'token: tok_123456789',
    'curl --password hunter2 https://example.test',
    'clone https://user:pass@example.test/repo',
    'safe line',
  ].join('\n') + '\n')
  const { output: text } = output.read()
  for (const secret of ['abcdefghijk', 'b=secret', 'topsecret', 'tok_123456789', 'hunter2', 'user:pass']) {
    expect(text).not.toContain(secret)
  }
  expect(text).toContain('safe line')
  expect(text.match(/\[REDACTED\]/g)?.length).toBe(6)
  output.clear()
  output.append('api_key=plainsecret')
  expect(output.read().output).toBe('[REDACTED]')
})

it('redacts extended CLI, query, env, JSON and cookie forms after chunk merging', () => {
  for (const line of [
    '--access-token HIDDEN',
    'GET /cb?access_token=HIDDEN&sig=HIDDEN',
    'export MY_GITHUB_TOKEN=HIDDEN',
    '{"password": "HIDDEN"}',
    "'api_key': 'HIDDEN'",
    'Cookie=HIDDEN',
  ]) expect(redactTerminalLine(line)).toBe('[REDACTED]')
  expect(redactTerminalLine('normal output design=ok')).toBe('normal output design=ok')
  expect(redactTerminalLine('a'.repeat(15980))).toBe('a'.repeat(15980))
  expect(redactTerminalLine('-'.repeat(7500))).toBe('-'.repeat(7500))
  expect(redactServiceText('https://user:pass@example.test/repo')).toBe(
    'https://[REDACTED]@example.test/repo',
  )
  const output = new TerminalOutput()
  output.append('--access-token HID')
  output.append('DEN\n')
  expect(output.read()).toEqual({ output: '[REDACTED]\n', truncated: false })
})

it('suppresses a multi-line private key until END', () => {
  const output = new TerminalOutput()
  output.append('before\n-----BEGIN PRIVATE KEY-----\nMII')
  const during = output.read()
  expect(during.output).toBe('before\n[REDACTED]\n')
  expect(during.output).not.toContain('MII')
  output.append('secretbody\n-----END PRIVATE KEY-----\n')
  output.append('after\n')
  expect(output.read()).toEqual({ output: 'before\n[REDACTED]\nafter\n', truncated: false })
  output.clear()
  output.append('plain\n')
  expect(output.read()).toEqual({ output: 'plain\n', truncated: false })
})
