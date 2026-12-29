import { it, expect } from 'vitest'
import { skillRoots } from '../../../../src/main/skills/sources'
import { mkdtemp, realpath, mkdir, writeFile, symlink, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

async function withHome(fn: (home: string, root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'skills-test-')))
  const home = join(root, 'home')
  try {
    await mkdir(home, { mode: 0o700 })
    await fn(home, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
async function put(file: string, content: string) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, content, { mode: 0o600 })
}

it('uses env overrides and keeps distinct roots', () =>
  withHome(async (home, root) => {
    const dirs = [
      '.agents/skills',
      '.codex/skills',
      '.codex/skills/.system',
      '.claude/skills',
      '.dsh/skills',
    ].map((d) => join(home, d))
    const override = join(root, 'dsh-override', 'skills')
    for (const d of dirs) await mkdir(d, { recursive: true, mode: 0o700 })
    await mkdir(override, { recursive: true, mode: 0o700 })
    const roots = await skillRoots(home, { DSH_HOME: dirname(override), CODEX_HOME: 'relative/codex' })
    const paths = roots.map((r) => r.path)
    expect(paths).toEqual(
      [
        join(home, '.agents/skills'),
        join(home, '.codex/skills'),
        join(home, '.codex/skills/.system'),
        join(home, '.claude/skills'),
        override,
      ].sort(),
    )
    expect(roots.find((r) => r.path === override)?.label).toBeTruthy()
  }))

it('includes only enabled Codex plugins that stay inside home', () =>
  withHome(async (home, root) => {
    await put(
      join(home, '.codex/config.toml'),
      '[plugins."widget@hub"]\nenabled = true\n[plugins."off@hub"]\nenabled = false\n[plugins."bad@hub"]\nenabled = true\n',
    )
    const cache = join(home, '.codex/plugins/cache/hub')
    const widget = join(cache, 'widget/1.10.0/skills')
    await mkdir(widget, { recursive: true, mode: 0o700 })
    await mkdir(join(cache, 'widget/1.9.0/skills'), { recursive: true, mode: 0o700 })
    await mkdir(join(cache, 'off/1.0.0/skills'), { recursive: true, mode: 0o700 })
    await mkdir(join(root, 'outside/skills'), { recursive: true, mode: 0o700 })
    await mkdir(join(cache, 'bad'), { recursive: true, mode: 0o700 })
    await symlink(join(root, 'outside'), join(cache, 'bad/1.0.0'))
    const paths = (await skillRoots(home, {})).map((r) => r.path)
    expect(paths).toEqual([widget])
  }))

it('requires enabledPlugins and installed_plugins to agree', () =>
  withHome(async (home, root) => {
    const pluginData = join(home, '.claude/plugins/cache/hub/demo/2')
    await mkdir(join(pluginData, 'skills'), { recursive: true, mode: 0o700 })
    const project = join(home, '.claude/plugins/cache/hub/proj/1')
    await mkdir(join(project, 'skills'), { recursive: true, mode: 0o700 })
    await mkdir(join(root, 'outside/skills'), { recursive: true, mode: 0o700 })
    await put(
      join(home, '.claude/settings.json'),
      JSON.stringify({ enabledPlugins: { 'demo@hub': true, 'proj@hub': true, 'escape@hub': true } }),
    )
    await put(
      join(home, '.claude/plugins/installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'demo@hub': [{ scope: 'user', installPath: pluginData, version: '2' }],
          'proj@hub': [{ scope: 'project', installPath: project, version: '1' }],
          'escape@hub': [{ scope: 'user', installPath: join(root, 'outside'), version: '1' }],
        },
      }),
    )
    const paths = (await skillRoots(home, {})).map((r) => r.path)
    expect(paths).toEqual([join(pluginData, 'skills')])
  }))

it('skips symlinked config and dsh skills directories', () =>
  withHome(async (home, root) => {
    const configRoot = join(root, 'codex-config')
    await put(join(configRoot, 'config.toml'), '[plugins."widget@hub"]\nenabled = true\n')
    await mkdir(join(home, '.codex'), { recursive: true, mode: 0o700 })
    await symlink(join(configRoot, 'config.toml'), join(home, '.codex/config.toml'))
    await mkdir(join(home, '.dsh'), { recursive: true, mode: 0o700 })

    const widget = join(home, '.codex/plugins/cache/hub/widget/1.0.0/skills')
    await mkdir(widget, { recursive: true, mode: 0o700 })

    const dshTarget = join(root, 'dsh-skills')
    await mkdir(dshTarget, { recursive: true, mode: 0o700 })
    await symlink(dshTarget, join(home, '.dsh/skills'))

    const agents = join(home, '.agents/skills')
    await mkdir(agents, { recursive: true, mode: 0o700 })

    const paths = (await skillRoots(home, {})).map((r) => r.path)
    expect(paths).toEqual([agents])
  }))
