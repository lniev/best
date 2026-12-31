import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { inspectTerminals } from '../../../../../src/main/terminal/interactive/inspect'
import * as discovery from '../../../../../src/main/terminal/services/discovery'
import type { Listener } from '../../../../../src/main/terminal/services/discovery'

vi.mock('../../../../../src/main/terminal/services/discovery', async (original) => {
  const actual =
    await original<typeof import('../../../../../src/main/terminal/services/discovery')>()
  return {
    ...actual,
    discover: vi.fn(),
    runPs: vi.fn(),
    runLsof: vi.fn(),
  }
})

const temporary = new Set<string>()
const START = 'Mon Jan  1 00:00:00 2024'
const mac = it.runIf(process.platform === 'darwin')

afterEach(() => {
  vi.clearAllMocks()
  for (const path of temporary) rmSync(path, { recursive: true, force: true })
  temporary.clear()
})

function project() {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'everon-inspect-'))
  temporary.add(base)
  const root = join(base, 'project')
  const app = join(root, 'app')
  const outside = join(base, 'outside')
  mkdirSync(app, { recursive: true })
  mkdirSync(outside, { recursive: true })
  return { root: realpathSync(root), app: realpathSync(app), outside: realpathSync(outside) }
}

type Row = [pid: number, ppid: number, pgid: number, tpgid: number, uid: number, stat: string, start?: string]

function table(...rows: Row[]): string {
  return rows
    .map(([pid, ppid, pgid, tpgid, uid, stat, start = START]) => `${pid} ${ppid} ${pgid} ${tpgid} ${uid} ${stat} ${start}`)
    .join('\n')
}

function listener(input: Partial<Listener> & Pick<Listener, 'pid' | 'port'>): Listener {
  return {
    uid: 501,
    pgid: input.pid,
    start: START,
    cwd: '/fixture',
    name: 'node',
    ...input,
  }
}

function command(pid: number, pgid: number, text: string, uid = process.getuid!(), start = START): string {
  return `${pid} ${uid} ${pgid} ${start} ${text}`
}

function mockPs(tree: string, commands: string, options: { treeCode?: number; commandError?: Error } = {}) {
  vi.mocked(discovery.runPs).mockImplementation(async (args) => {
    if (args.some((arg) => arg.endsWith(',command='))) {
      if (options.commandError) throw options.commandError
      return { code: 0, stdout: commands, stderr: '' }
    }
    return { code: options.treeCode ?? 0, stdout: tree, stderr: '' }
  })
}

function mockCwds(output: string) {
  vi.mocked(discovery.runLsof).mockResolvedValue({ code: 0, stdout: output, stderr: '' })
}

mac('matches both PTYs by descendant identity, reads only foreground command and keeps ports separate', async () => {
  const { root, app } = project()
  const uid = process.getuid!()
  const tree = table(
    [100, 1, 100, 100, uid, 'Ss'],
    [150, 100, 150, 100, uid, 'S'],
    [200, 1, 200, 202, uid, 'Ss'],
    [202, 200, 202, 202, uid, 'S+'],
    [203, 202, 202, 202, uid, 'S+'],
  )
  const start = 'Mon Jan 1 00:00:00 2024'
  vi.mocked(discovery.discover).mockResolvedValue([
    listener({ pid: 150, port: 4100, pgid: 150, uid, start }),
    listener({ pid: 203, port: 4200, pgid: 202, uid, start }),
  ])
  mockPs(
    tree,
    `${command(202, 202, 'npm run dev --token top secret --password "s3cr3t phrase"', uid, start)}\n` +
      `${command(203, 202, 'node server.js', uid, start)}\n`,
  )
  mockCwds(`p100\0n${root}\0p202\0n${app}\0`)

  const result = await inspectTerminals(root, [100, 200, 200], new AbortController().signal)
  expect(discovery.discover).toHaveBeenCalledWith(root, expect.any(AbortSignal))
  expect([...result.keys()]).toEqual([100, 200])
  expect(result.get(100)).toEqual({ state: 'idle', cwd: root, ports: [4100] })
  expect(result.get(200)).toEqual({
    state: 'running',
    cwd: app,
    command: 'npm run dev --token [REDACTED]',
    ports: [4200],
  })
  const commandCall = vi.mocked(discovery.runPs).mock.calls[1]![0]
  expect(commandCall.at(-1)).toBe('202')
  expect(commandCall.at(-1)).not.toContain('203')
  expect(commandCall.at(-1)).not.toContain('100')
})

mac('rejects non-descendant, zombie, mismatched identity and other-user listeners', async () => {
  const { root, app } = project()
  const uid = process.getuid!()
  const start = 'Mon Jan 1 00:00:00 2024'
  const otherStart = 'Tue Jan  2 00:00:00 2024'
  const tree = table(
    [201, 1, 201, 301, uid, 'Ss'],
    [301, 201, 301, 301, uid, 'S+'],
    [303, 201, 301, 301, uid, 'Z+'],
    [999, 1, 999, 999, uid, 'S'],
    [202, 1, 202, 302, uid, 'Ss'],
    [302, 202, 302, 302, uid, 'S+'],
  )
  vi.mocked(discovery.discover).mockResolvedValue([
    listener({ pid: 301, port: 5003, pgid: 301, uid, start: otherStart }),
    listener({ pid: 301, port: 5004, pgid: 301, uid: 999, start }),
    listener({ pid: 301, port: 5005, pgid: 999, uid, start }),
    listener({ pid: 999, port: 5006, pgid: 999, uid, start }),
    listener({ pid: 303, port: 5007, pgid: 301, uid, start }),
    listener({ pid: 301, port: 5002, pgid: 301, uid, start }),
    listener({ pid: 301, port: 5001, pgid: 301, uid, start }),
    listener({ pid: 301, port: 5001, pgid: 301, uid, start }),
    listener({ pid: 302, port: 5100, pgid: 302, uid, start }),
  ])
  mockPs(tree, `${command(301, 301, 'node a.js', uid, start)}\n${command(302, 302, 'node b.js', uid, start)}\n`)
  mockCwds(`p301\0n${app}\0p302\0n${app}\0`)

  const result = await inspectTerminals(root, [201, 202], new AbortController().signal)
  expect(result.get(201)?.ports).toEqual([5001, 5002])
  expect(result.get(202)?.ports).toEqual([5100])
  expect(result.get(201)?.state).toBe('running')
})

mac('downgrades missing, untrusted and idle shells without inventing fields', async () => {
  const { root } = project()
  const uid = process.getuid!()
  const tree = table(
    [401, 1, 401, 501, uid, 'Ss'],
    [501, 401, 501, 501, uid + 1, 'S+'],
    [402, 1, 402, 402, uid, 'Ss'],
    [403, 1, 403, 403, uid + 1, 'Ss'],
  )
  vi.mocked(discovery.discover).mockResolvedValue([
    listener({ pid: 501, port: 6001, pgid: 501, uid: uid + 1 }),
  ])
  mockPs(tree, '')
  mockCwds('')

  const result = await inspectTerminals(root, [401, 402, 403, 404], new AbortController().signal)
  expect(result.get(401)).toEqual({ state: 'unknown', ports: [] })
  expect(result.get(402)).toEqual({ state: 'idle', ports: [] })
  expect(result.get(403)).toEqual({ state: 'unknown', ports: [] })
  expect(result.get(404)).toEqual({ state: 'unknown', ports: [] })
  expect(vi.mocked(discovery.runPs)).toHaveBeenCalledTimes(1)
  expect(vi.mocked(discovery.runLsof)).toHaveBeenCalledTimes(1)
})

mac('degrades when discovery or process metadata fails, and keeps partial results', async () => {
  const { root, app } = project()
  const uid = process.getuid!()
  const start = 'Mon Jan 1 00:00:00 2024'
  const tree = table(
    [601, 1, 601, 701, uid, 'Ss'],
    [701, 601, 701, 701, uid, 'S+'],
  )
  vi.mocked(discovery.discover).mockResolvedValue([
    listener({ pid: 701, port: 6100, uid, start }),
  ])
  mockPs(tree, '')
  mockCwds(`p701\0n${app}\0`)

  vi.mocked(discovery.runPs).mockImplementation(async (args) => {
    if (args.some((arg) => arg.endsWith(',command='))) throw new Error('EPERM')
    return { code: 0, stdout: tree, stderr: '' }
  })
  vi.mocked(discovery.runLsof).mockRejectedValue(new Error('lsof failed'))
  const partial = await inspectTerminals(root, [601], new AbortController().signal)
  expect(partial.get(601)).toEqual({ state: 'running', ports: [6100] })

  mockPs(tree, '', { treeCode: 1 })
  vi.mocked(discovery.discover).mockResolvedValue([listener({ pid: 701, port: 6100, uid, start })])
  const unreadable = await inspectTerminals(root, [601], new AbortController().signal)
  expect(unreadable.get(601)).toEqual({ state: 'unknown', ports: [] })

  mockPs('not a process table', '')
  vi.mocked(discovery.discover).mockResolvedValue([listener({ pid: 701, port: 6100, uid, start })])
  const malformed = await inspectTerminals(root, [601], new AbortController().signal)
  expect(malformed.get(601)).toEqual({ state: 'unknown', ports: [] })

  vi.mocked(discovery.discover).mockRejectedValue(new Error('denied'))
  mockPs(tree, '')
  const denied = await inspectTerminals(root, [601], new AbortController().signal)
  expect(denied.get(601)).toEqual({ state: 'running', ports: [] })
})

mac('keeps cwd within the project only and omits outside paths', async () => {
  const { root, app, outside } = project()
  const uid = process.getuid!()
  const tree = table(
    [801, 1, 801, 901, uid, 'Ss'],
    [901, 801, 901, 901, uid, 'S+'],
    [802, 1, 802, 802, uid, 'Ss'],
  )
  vi.mocked(discovery.discover).mockResolvedValue([])
  mockPs(tree, `${command(901, 901, 'sleep 10', uid)}\n`)
  mockCwds(`p901\0n${outside}\0p802\0n${app}\0`)

  const result = await inspectTerminals(root, [801, 802], new AbortController().signal)
  expect(result.get(801)).toEqual({ state: 'running', ports: [] })
  expect(result.get(802)).toEqual({ state: 'idle', cwd: app, ports: [] })
  expect(vi.mocked(discovery.runPs)).toHaveBeenCalledTimes(1)
})

mac('rejects commands when pid identity changes and truncates multi-word secrets', async () => {
  const { root, app } = project()
  const uid = process.getuid!()
  const tree = table(
    [1201, 1, 1201, 1301, uid, 'Ss'],
    [1301, 1201, 1301, 1301, uid, 'S+'],
    [1202, 1, 1202, 1302, uid, 'Ss'],
    [1302, 1202, 1302, 1302, uid, 'S+'],
  )
  vi.mocked(discovery.discover).mockResolvedValue([])
  mockPs(
    tree,
    `${command(1301, 1301, 'node old.js --token stale', uid, 'Tue Jan  2 00:00:00 2024')}\n` +
      `${command(1302, 1302, "node app.js --password 'two words secret' --port 3000", uid)}\n`,
  )
  mockCwds(`p1301\0n${app}\0p1302\0n${app}\0`)

  const result = await inspectTerminals(root, [1201, 1202], new AbortController().signal)
  expect(result.get(1201)).toEqual({ state: 'running', cwd: app, ports: [] })
  expect(result.get(1202)).toEqual({
    state: 'running',
    cwd: app,
    command: 'node app.js --password [REDACTED]',
    ports: [],
  })
})

mac('redacts URL credentials in non-flag foreground commands', async () => {
  const { root, app } = project()
  const uid = process.getuid!()
  const tree = table(
    [2101, 1, 2101, 2102, uid, 'Ss'],
    [2102, 2101, 2102, 2102, uid, 'S+'],
  )
  vi.mocked(discovery.discover).mockResolvedValue([])
  mockPs(
    tree,
    `${command(2102, 2102, 'git clone https://user:pass@example.test/repo', uid)}\n`,
  )
  mockCwds(`p2102\0n${app}\0`)

  const result = await inspectTerminals(root, [2101], new AbortController().signal)
  expect(result.get(2101)).toEqual({
    state: 'running',
    cwd: app,
    command: '[REDACTED]',
    ports: [],
  })
})

mac('cancels before or during inspection and handles empty or invalid pid lists', async () => {
  const { root } = project()
  const empty = await inspectTerminals(root, [], new AbortController().signal)
  expect(empty.size).toBe(0)
  expect(discovery.discover).not.toHaveBeenCalled()
  expect(discovery.runPs).not.toHaveBeenCalled()

  const aborted = new AbortController()
  aborted.abort()
  await expect(inspectTerminals(root, [1], aborted.signal)).rejects.toThrow('操作已取消')
  expect(discovery.discover).not.toHaveBeenCalled()
  expect(discovery.runPs).not.toHaveBeenCalled()

  const uid = process.getuid!()
  const tree = table(
    [1001, 1, 1001, 1101, uid, 'Ss'],
    [1101, 1001, 1101, 1101, uid, 'S+'],
  )
  const invalid = await (async () => {
    vi.mocked(discovery.discover).mockResolvedValue([])
    mockPs(tree, '')
    mockCwds('')
    return inspectTerminals(root, [Number.NaN, -1, 0, 1001, 1001], new AbortController().signal)
  })()
  expect([...invalid.keys()]).toEqual([1001])
  expect(discovery.discover).toHaveBeenCalledTimes(1)

  const controller = new AbortController()
  vi.mocked(discovery.discover).mockResolvedValue([])
  mockCwds(`p1101\0n${root}\0`)
  vi.mocked(discovery.runPs).mockImplementation(async (args) => {
    if (args.some((arg) => arg.endsWith(',command='))) {
      controller.abort()
      throw new Error('操作已取消')
    }
    return { code: 0, stdout: tree, stderr: '' }
  })
  await expect(inspectTerminals(root, [1001], controller.signal)).rejects.toThrow('操作已取消')
})
