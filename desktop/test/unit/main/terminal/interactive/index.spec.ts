import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  localCommandSchema,
  terminalCommandSchema,
  threadTerminalInputSchema,
  type TerminalEvent,
  type ThreadTerminalResult,
} from '@best/contracts'
import { openProject } from '../../../../../src/main/projects/access'
import { createTerminalHost } from '../../../../../src/main/terminal/interactive'

const temporary = new Set<string>()
const hosts = new Set<ReturnType<typeof createTerminalHost>>()
let home = ''

vi.mock('node:os', async (original) => {
  const os = await original<typeof import('node:os')>()
  return { ...os, userInfo: vi.fn(os.userInfo) }
})

beforeEach(() => {
  const account = userInfo()
  home = mkdtempSync(join(realpathSync(tmpdir()), 'best-home-'))
  temporary.add(home)
  mkdirSync(join(home, 'bin'))
  symlinkSync(process.execPath, join(home, 'bin', 'node'))
  writeFileSync(join(home, '.zprofile'), 'export PATH="$HOME/bin:$PATH"\nexport BEST_TEST_LOGIN=yes\n')
  writeFileSync(join(home, '.zshrc'), 'export BEST_TEST_INTERACTIVE=yes\nPS1="fixture$ "\n')
  vi.mocked(userInfo).mockReturnValue({ ...account, homedir: home, shell: '/bin/zsh' })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const host of hosts) await host.stop()
  hosts.clear()
  for (const root of temporary) rmSync(root, { recursive: true, force: true })
  temporary.clear()
  vi.mocked(userInfo).mockReset()
})

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-interactive-'))
  temporary.add(root)
  const dir = join(root, 'work')
  mkdirSync(dir)
  writeFileSync(join(dir, 'visible.txt'), 'fixture-ok')
  writeFileSync(join(root, 'private.txt'), 'fixture-parent')
  const grant = await openProject(dir)
  const projectId = randomUUID()
  const events: TerminalEvent[] = []
  let allowed = true
  const host = createTerminalHost({
    project: (id) => {
      if (id !== projectId || !allowed) throw new Error('unknown')
      return grant
    },
    emit: (event) => events.push(event),
  })
  hosts.add(host)
  const start = { op: 'start', projectId, cols: 80, rows: 24 } as const
  const transcript = () =>
    events.map((e) => (e.kind === 'data' ? e.data : '[exit ' + e.exitCode + ']')).join('')
  const wait = (text: string) =>
    vi.waitFor(() => expect(transcript()).toContain(text), { timeout: 2500, interval: 20 })
  const deny = () => {
    allowed = false
  }
  return { dir, deny, host, events, start, projectId, wait, transcript }
}

const mac = it.runIf(process.platform === 'darwin')

mac(
  'uses a real PTY for interactive project commands, resize, interrupt and revocation',
  async () => {
    const { dir, host, start, projectId, wait, transcript, events } = await setup()
    const { terminalId } = await host.request(start)
    const input = (data: string) => host.request({ op: 'input', projectId, terminalId, data })
    await input('pwd; ls; printf \'READ:%s\\n\' "$(cat visible.txt)"; echo saved > created.txt\r')
    await wait('READ:fixture-ok')
    expect(transcript()).toContain(dir)
    expect(readFileSync(join(dir, 'created.txt'), 'utf8')).toContain('saved')
    await input("cat ../private.txt; printf 'PARENT:%s\\n' $?\r")
    await wait('PARENT:0')
    expect(transcript()).toContain('fixture-parent')
    await host.request({ op: 'resize', projectId, terminalId, rows: 33, cols: 100 })
    await input('stty size\r')
    await wait('33 100')
    await input("printf 'RUN:%s\\n' sleep; sleep 15\r")
    await wait('RUN:sleep')
    await input('\x03')
    await input("printf 'AFTER:%s\\n' interrupt\r")
    await wait('AFTER:interrupt')
    expect(await host.request(start)).toEqual({ terminalId })
    await input("sleep 10 & printf 'PID=%s\\n' $!\r")
    await vi.waitFor(() => expect(transcript()).toMatch(/PID=\d+/))
    const child = Number(/PID=(\d+)/.exec(transcript())![1])
    process.kill(child, 0)
    await host.revoke(projectId)
    expect(events.at(-1)?.kind).toBe('exit')
    await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow())
    await expect(input('pwd\r')).rejects.toThrow()
  },
  15000,
)

mac('loads the login and interactive configuration and allows network access without passing app env', async () => {
  const { host, start, projectId, dir, wait, transcript } = await setup()
  vi.stubEnv('BEST_PTY_CANARY', 'private-marker')
  writeFileSync(
    join(dir, 'probe.cjs'),
    [
      "const assert = require('node:assert/strict')",
      "const http = require('node:http')",
      'assert.equal(process.env.BEST_PTY_CANARY, undefined)',
      "assert.equal(process.env.BEST_TEST_LOGIN, 'yes')",
      "assert.equal(process.env.BEST_TEST_INTERACTIVE, 'yes')",
      "assert.equal(process.env.SHELL, '/bin/zsh')",
      'assert.equal(process.cwd(), process.argv[2])',
      "assert.equal(process.env.HOME, process.argv[3])",
      "const server = http.createServer((req, res) => res.end('ok'))",
      "server.listen(0, '127.0.0.1', () => {",
      '  const { port } = server.address()',
      "  http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {",
      "    let body = ''",
      "    res.on('data', (c) => { body += c })",
      "    res.on('end', () => {",
      "      server.close()",
      "      assert.equal(body, 'ok')",
      "      console.log('NETWORK_OK')",
      '    })',
      '  })',
      '})',
    ].join('\n'),
  )
  const { terminalId } = await host.request(start)
  await host.request({
    op: 'input',
    projectId,
    terminalId,
    data: `node probe.cjs ${JSON.stringify(dir)} ${JSON.stringify(home)}\r`,
  })
  await wait('NETWORK_OK')
  expect(transcript()).not.toContain('private-marker')
  await host.request({ op: 'stop', projectId, terminalId })
})

mac(
  'isolates two project tabs and the bottom terminal, stopping one or revoking them together',
  async () => {
    const { host, start, projectId, events } = await setup()
    const left = { ...start, sessionId: randomUUID() }
    const right = { ...start, sessionId: randomUUID() }
    const requests = [start, left, right]
    const sessions = await Promise.all(requests.map((command) => host.request(command)))
    const [bottom, first, second] = sessions
    expect(new Set(sessions.map((session) => session.terminalId)).size).toBe(3)
    expect(await host.request(start)).toEqual(bottom)
    expect(await host.request({ ...right, cols: 91 })).toEqual(second)
    const output = (id: string) =>
      events.map((event) => (event.terminalId === id && event.kind === 'data' ? event.data : '')).join('')
    const markers = ['bottom', 'left', 'right']
    await Promise.all(
      sessions.map(({ terminalId }, i) =>
        host.request({
          op: 'input',
          projectId,
          terminalId,
          data: 'slot=' + markers[i] + '; printf "SLOT:%s\\n" "$slot"\r',
        }),
      ),
    )
    await vi.waitFor(() => {
      for (const [i, { terminalId }] of sessions.entries())
        expect(output(terminalId).match(/SLOT:\w+/g)).toEqual(['SLOT:' + markers[i]])
    }, { timeout: 2500 })
    await expect(host.request({ op: 'stop', projectId: randomUUID(), ...second })).rejects.toThrow()
    await expect(host.request({ op: 'stop', projectId, terminalId: left.sessionId })).rejects.toThrow()
    await host.request({ op: 'stop', projectId, ...first })
    expect(host.has(projectId)).toBe(true)
    expect(events.filter((event) => event.kind === 'exit').map((event) => event.terminalId))
      .toEqual([first.terminalId])
    for (const { terminalId } of [bottom, second]) {
      await host.request({ op: 'input', projectId, terminalId, data: 'printf "STILL:%s\\n" "$slot"\r' })
    }
    await vi.waitFor(() => {
      expect(output(bottom.terminalId)).toContain('STILL:bottom')
      expect(output(second.terminalId)).toContain('STILL:right')
    })
    const replacement = await host.request(left)
    expect(replacement.terminalId).not.toBe(first.terminalId)
    await expect(host.request({ op: 'input', projectId, ...first, data: 'pwd\r' })).rejects.toThrow()
    await host.revoke(projectId)
    expect(host.has(projectId)).toBe(false)
    expect(events.filter((event) => event.kind === 'exit').map((event) => event.terminalId).sort())
      .toEqual([...sessions, replacement].map((session) => session.terminalId).sort())
  },
  15000,
)

mac('does not start a shell for an unauthorized project or after revocation during launch', async () => {
  const { host, start, events, projectId, deny } = await setup()
  await expect(host.request({ ...start, projectId: randomUUID() })).rejects.toThrow()
  deny()
  await expect(host.request(start)).rejects.toThrow()
  expect(host.has(projectId)).toBe(false)
  const fresh = await setup()
  const opening = fresh.host.request(fresh.start)
  const cancelled = expect(opening).rejects.toThrow()
  await Promise.all([fresh.host.revoke(fresh.projectId), cancelled])
  expect(fresh.host.has(fresh.projectId)).toBe(false)
  expect(fresh.events.filter((event) => event.kind === 'data')).toEqual([])
  expect(events).toEqual([])
})

mac('counts simultaneous tab launches toward the host limit and cancels all on shutdown', async () => {
  const { host, start, projectId, events } = await setup()
  await expect(host.request({ ...start, sessionId: 'not-a-uuid' })).rejects.toThrow('无效')
  const tabs = Array.from({ length: 8 }, () => ({ ...start, sessionId: randomUUID() }))
  const realStarts = tabs.map((tab) => host.request(tab))
  const opening = Promise.allSettled(realStarts)
  const duplicate = host.request(tabs[0])
  const overflow = host.request(start)
  const dupAssertion = expect(duplicate).rejects.toThrow('正在启动')
  const overflowAssertion = expect(overflow).rejects.toThrow('最多运行')
  expect(host.has(projectId)).toBe(true)
  const stopping = host.stop()
  await Promise.all([dupAssertion, overflowAssertion, stopping])
  const settled = await opening
  expect(host.has(projectId)).toBe(false)
  expect(settled.every((result) => result.status === 'rejected')).toBe(true)
  expect(events).toEqual([])
})

function listTerminals(result: ThreadTerminalResult) {
  if (!('terminals' in result)) throw new Error('expected terminal list')
  return result.terminals
}

function readTerminal(result: ThreadTerminalResult) {
  if (!('terminal' in result)) throw new Error('expected terminal snapshot')
  return result
}

it('validates terminal ownership, activation and draft start contracts', () => {
  const projectId = randomUUID()
  const conversationId = randomUUID()
  const draftId = randomUUID()
  const terminalId = randomUUID()
  expect(terminalCommandSchema.safeParse({ op: 'start', projectId, cols: 80, rows: 24, owner: { kind: 'conversation', id: conversationId }, title: '终端1' }).success).toBe(true)
  expect(terminalCommandSchema.safeParse({ op: 'start', projectId, cols: 80, rows: 24, owner: { kind: 'other', id: conversationId } }).success).toBe(false)
  expect(terminalCommandSchema.parse({ op: 'activate', projectId, terminalId })).toEqual({ op: 'activate', projectId, terminalId })
  const start = { op: 'start', projectId, agentId: 'codex', modelId: 'gpt-5', taskId: randomUUID(), prompt: 'hello' } as const
  expect(localCommandSchema.safeParse({ ...start, terminalDraftId: draftId }).success).toBe(true)
  expect(localCommandSchema.safeParse({ ...start, conversationId, terminalDraftId: draftId }).success).toBe(false)
  expect(threadTerminalInputSchema.safeParse({ op: 'read', terminalId, lines: 500 }).success).toBe(true)
})

mac(
  'isolates conversation terminals, migrates drafts, selects active and falls back after exit',
  async () => {
    const { host, start, projectId, transcript } = await setup()
    const first = randomUUID()
    const second = randomUUID()
    const draftId = randomUUID()
    const migrated = randomUUID()
    const sessionId = randomUUID()
    const [a1, a2, b1, independent, draft] = await Promise.all([
      host.request({ ...start, sessionId, owner: { kind: 'conversation', id: first } }),
      host.request({ ...start, sessionId: randomUUID(), owner: { kind: 'conversation', id: first }, title: '终端 A2' }),
      host.request({ ...start, sessionId: randomUUID(), owner: { kind: 'conversation', id: second } }),
      host.request({ ...start, sessionId: randomUUID() }),
      host.request({ ...start, sessionId: randomUUID(), owner: { kind: 'draft', id: draftId }, title: '终端 草稿' }),
    ])
    await expect(host.request({ ...start, sessionId, owner: { kind: 'conversation', id: second } })).rejects.toThrow()
    const markers: [string, string][] = [
      [a1.terminalId, 'MARK_A1'],
      [a2.terminalId, 'MARK_A2'],
      [b1.terminalId, 'MARK_B1'],
      [independent.terminalId, 'MARK_I'],
      [draft.terminalId, 'MARK_D'],
    ]
    await Promise.all(markers.map(([terminalId, marker]) =>
      host.request({ op: 'input', projectId, terminalId, data: `printf '${marker}\\n'\r` })))
    await vi.waitFor(() => {
      for (const [, marker] of markers) expect(transcript()).toContain(marker)
    }, { timeout: 2500 })
    const scope = (conversationId: string, project = projectId) => ({
      projectId: project,
      conversationId,
      signal: new AbortController().signal,
      check() {},
    })
    const firstScope = scope(first)
    const initial = listTerminals(await host.query(firstScope, { op: 'list' }))
    expect(new Set(initial.map((terminal) => terminal.terminalId))).toEqual(new Set([a1.terminalId, a2.terminalId]))
    for (const terminalId of [b1.terminalId, independent.terminalId, draft.terminalId])
      await expect(host.query(firstScope, { op: 'read', terminalId })).rejects.toThrow()
    await host.request({ op: 'activate', projectId, terminalId: a1.terminalId })
    const selected = listTerminals(await host.query(firstScope, { op: 'list' }))
    expect(selected.map((terminal) => [terminal.terminalId, terminal.active])).toEqual([
      [a1.terminalId, true],
      [a2.terminalId, false],
    ])
    let read = readTerminal(await host.query(firstScope, { op: 'read' }))
    expect(read.terminal).toMatchObject({ terminalId: a1.terminalId, active: true })
    expect(read.output).toContain('MARK_A1')
    expect(read.output).not.toContain('MARK_A2')
    await host.request({ op: 'input', projectId, terminalId: a2.terminalId, data: "printf 'MARK_A2_AGAIN\\n'\r" })
    await vi.waitFor(() => expect(transcript()).toContain('MARK_A2_AGAIN'), { timeout: 2500 })
    read = readTerminal(await host.query(firstScope, { op: 'read' }))
    expect(read.terminal).toMatchObject({ terminalId: a2.terminalId, active: true })
    await host.request({ op: 'stop', projectId, terminalId: a2.terminalId })
    read = readTerminal(await host.query(firstScope, { op: 'read' }))
    expect(read.terminal).toMatchObject({ terminalId: a1.terminalId, active: true })
    expect(read.output).toContain('MARK_A1')
    host.bindDraft(randomUUID(), draftId, migrated)
    expect(listTerminals(await host.query(scope(migrated), { op: 'list' }))).toEqual([])
    host.bindDraft(projectId, draftId, migrated)
    expect(listTerminals(await host.query(scope(migrated), { op: 'list' })).map((terminal) => terminal.terminalId))
      .toEqual([draft.terminalId])
    read = readTerminal(await host.query(scope(migrated), { op: 'read' }))
    expect(read.output).toContain('MARK_D')
    host.detachConversations(new Set([first]))
    expect(listTerminals(await host.query(firstScope, { op: 'list' }))).toEqual([])
    await expect(host.query(firstScope, { op: 'read' })).rejects.toThrow()
    expect(listTerminals(await host.query(scope(second), { op: 'list' })).map((terminal) => terminal.terminalId))
      .toEqual([b1.terminalId])
  },
  20000,
)

mac('rejects revoked or detached queries and closed targets during async inspection', async () => {
  const { host, start, projectId, deny } = await setup()
  const conversationId = randomUUID()
  const { terminalId } = await host.request({
    ...start,
    sessionId: randomUUID(),
    owner: { kind: 'conversation', id: conversationId },
  })
  const makeScope = (options?: { projectId?: string; signal?: AbortSignal; check?: () => void }) => ({
    projectId: options?.projectId ?? projectId,
    conversationId,
    signal: options?.signal ?? new AbortController().signal,
    check: options?.check ?? (() => {}),
  })
  await expect(host.query(makeScope({ projectId: randomUUID() }), { op: 'read', terminalId })).rejects.toThrow()
  const aborting = new AbortController()
  const pendingAbort = host.query(makeScope({ signal: aborting.signal }), { op: 'read' })
  aborting.abort()
  await expect(pendingAbort).rejects.toThrow()
  let allowed = true
  const pendingExpire = host.query(makeScope({
    check() {
      if (!allowed) throw new Error('会话已关闭')
    },
  }), { op: 'read' })
  allowed = false
  await expect(pendingExpire).rejects.toThrow('会话已关闭')
  const pendingDetach = host.query(makeScope(), { op: 'read' })
  host.detachConversations(new Set([conversationId]))
  await expect(pendingDetach).rejects.toThrow()
  const freshConversation = randomUUID()
  const fresh = await host.request({
    ...start,
    sessionId: randomUUID(),
    owner: { kind: 'conversation', id: freshConversation },
  })
  const freshScope = {
    projectId,
    conversationId: freshConversation,
    signal: new AbortController().signal,
    check() {},
  }
  const pendingClose = host.query(freshScope, { op: 'read', terminalId: fresh.terminalId })
  await Promise.all([
    expect(pendingClose).rejects.toThrow(),
    host.request({ op: 'stop', projectId, terminalId: fresh.terminalId }),
  ])
  const revoked = await host.request({
    ...start,
    sessionId: randomUUID(),
    owner: { kind: 'conversation', id: freshConversation },
  })
  const pendingRevoke = host.query(freshScope, { op: 'read', terminalId: revoked.terminalId })
  deny()
  await expect(pendingRevoke).rejects.toThrow()
}, 15000)
