import { afterEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { scanMcpConfigs } from '../../../../src/main/mcp/discovery'

const SECRET = 'secret'
const priv = process.platform === 'linux' || process.platform === 'darwin'
const roots: string[] = []

async function makeHome() {
  const dir = await mkdtemp(join(tmpdir(), 'best-mcp-discovery-'))
  roots.push(dir)
  if (priv) await chmod(dir, 0o700)
  return dir
}

async function writeConfig(home: string, rel: string, content: string) {
  const file = join(home, rel)
  if (priv) {
    const parts = rel.split('/')
    let dir = home
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part)
      await mkdir(dir, { recursive: true })
      await chmod(dir, 0o700)
    }
  } else {
    await mkdir(dirname(file), { recursive: true })
  }
  await writeFile(file, content, priv ? { mode: 0o600 } : undefined)
  return file
}

async function writeCodex(home: string, content: string) {
  const codexHome = join(home, 'codex')
  await mkdir(codexHome, { recursive: true })
  if (priv) await chmod(codexHome, 0o700)
  const file = join(codexHome, 'config.toml')
  await writeFile(file, content, priv ? { mode: 0o600 } : undefined)
  return file
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('scanMcpConfigs', () => {
  it('dedupes identical configs across clients and keeps same-name configs with different content', async () => {
    const home = await makeHome()
    const codex = await writeCodex(
      home,
      [
        '[mcp_servers.same]',
        'command = "node"',
        'args = ["a.js"]',
        '',
        '[mcp_servers.same.env]',
        'B = "2"',
        'A = "1"',
        '',
        '[mcp_servers.split]',
        'command = "node"',
        'args = ["one.js"]',
      ].join('\n'),
    )
    await writeConfig(
      home,
      '.claude.json',
      JSON.stringify({
        mcpServers: {
          same: { command: 'node', args: ['a.js'], env: { A: '1', B: '2' } },
          split: { command: 'node', args: ['two.js'] },
        },
      }),
    )

    const { entries, warnings } = await scanMcpConfigs(SECRET, home, { CODEX_HOME: dirname(codex) })
    expect(warnings).toEqual([])
    const same = entries.filter((e) => e.name === 'same')
    expect(same).toHaveLength(1)
    expect([...same[0].sources].sort()).toEqual(['Claude Code', 'Codex'])
    expect(same[0].launch).toEqual({ type: 'stdio', command: 'node', args: ['a.js'], env: { A: '1', B: '2' } })

    const split = entries.filter((e) => e.name === 'split')
    expect(split).toHaveLength(2)
    expect(new Set(split.map((e) => e.id)).size).toBe(2)
    expect(split.map((e) => e.launch?.type === 'stdio' && e.launch.args).sort()).toEqual([['one.js'], ['two.js']])
  })

  it('parses comments and trailing commas, isolates broken files without leaking input, and handles disabled servers', async () => {
    const home = await makeHome()
    const broken = await writeConfig(home, '.gemini/settings.json', '{"mcpServers":{"x":{"command":"${LEAK_TOKEN}')
    await writeConfig(
      home,
      '.cursor/mcp.json',
      [
        '{',
        '  // 注释',
        '  "mcpServers": {',
        '    "cursor-ok": { "command": "node", "args": ["c.js"], },',
        '    "cursor-off": { "command": "node", "args": ["off.js"], "disabled": true },',
        '  },',
        '}',
      ].join('\n'),
    )
    await writeConfig(
      home,
      '.claude.json',
      JSON.stringify({
        mcpServers: {
          'claude-off': { command: 'node', args: ['off.js'], enabled: false },
          'claude-ok': { command: 'node', args: ['ok.js'] },
        },
      }),
    )

    const { entries, warnings } = await scanMcpConfigs(SECRET, home, { CODEX_HOME: join(home, 'codex') })

    expect(warnings.some((w) => w.includes('Gemini CLI'))).toBe(true)
    expect(warnings.join('\n')).not.toContain('LEAK_TOKEN')
    expect(JSON.stringify(entries)).not.toContain('LEAK_TOKEN')

    const byName = (name: string) => entries.filter((e) => e.name === name)
    expect(byName('cursor-ok')).toHaveLength(1)
    expect(byName('cursor-ok')[0].launch).toEqual({ type: 'stdio', command: 'node', args: ['c.js'], env: {} })
    expect(byName('claude-ok')[0].launch).toEqual({ type: 'stdio', command: 'node', args: ['ok.js'], env: {} })

    for (const name of ['claude-off', 'cursor-off']) {
      const list = byName(name)
      expect(list).toHaveLength(1)
      expect(list[0].launch).toBeUndefined()
      expect(list[0].reason).toBeTruthy()
    }
    expect(JSON.stringify(entries)).not.toContain(broken)
  })

  it('excludes denied tools, recognizes approve, keeps empty whitelist, and changes id when config changes', async () => {
    const home = await makeHome()
    const codex = await writeCodex(
      home,
      [
        '[mcp_servers.policy]',
        'command = "node"',
        'args = ["one.js"]',
        '',
        '[mcp_servers.policy.tools.drop]',
        'approval_mode = "deny"',
        '',
        '[mcp_servers.policy.tools.keep]',
        'approval_mode = "approve"',
        '',
        '[mcp_servers.policy.tools.plain]',
        'enabled = true',
        '',
        '[mcp_servers.empty]',
        'command = "node"',
        'args = ["empty.js"]',
        'enabled_tools = []',
      ].join('\n'),
    )
    const env = { CODEX_HOME: dirname(codex) }

    const first = await scanMcpConfigs(SECRET, home, env)
    const policy = first.entries.find((e) => e.name === 'policy')
    expect(policy?.launch).toBeDefined()
    expect(policy?.excluded).toEqual(['drop'])
    expect(policy?.reason).toBeUndefined()

    const empty = first.entries.find((e) => e.name === 'empty')
    expect(empty?.launch).toBeDefined()
    expect(empty?.only).toEqual([])

    await writeCodex(
      home,
      [
        '[mcp_servers.policy]',
        'command = "node"',
        'args = ["two.js"]',
        '',
        '[mcp_servers.policy.tools.drop]',
        'approval_mode = "deny"',
      ].join('\n'),
    )
    const second = await scanMcpConfigs(SECRET, home, env)
    const changed = second.entries.find((e) => e.name === 'policy')
    expect(changed?.id).not.toBe(policy?.id)
    expect(first.warnings).toEqual([])
  })
})
