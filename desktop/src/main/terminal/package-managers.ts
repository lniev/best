import { mkdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'

const safe = (p: string) => isAbsolute(p) && !/[\p{Cc}\p{Cf}:]/u.test(p)

const PINNED = /^(\d+\.\d+\.\d+)(?:\+sha(?:224|256|384|512)\.[0-9a-f]+)?$/i

async function canonical(p: string, directory: boolean) {
  try {
    if (!safe(p) || await realpath(p) !== p) return false
    return directory ? (await stat(p)).isDirectory() : (await stat(p)).isFile() && !/\/$/.test(p)
  } catch { return false }
}

async function versionOf(manifestText: string) {
  const spec = String(JSON.parse(manifestText)?.packageManager ?? '')
  if (spec) return spec.startsWith('pnpm@') ? PINNED.exec(spec.slice(5))?.[1] : undefined
  const cached = join(homedir(), '.cache/node/corepack/lastKnownGood.json')
  if (!await canonical(cached, false) || (await stat(cached)).size >= 65536) return undefined
  const last: unknown = JSON.parse(await readFile(cached, 'utf8'))
  const pnpm = (last as { pnpm?: unknown } | null)?.pnpm
  const match = typeof pnpm === 'string' ? PINNED.exec(pnpm) : null
  return match ? match[1] : undefined
}

// 为预装的 npm、pnpm 与 Corepack 补充只读、离线的沙箱路径与临时目录环境。
export async function preparePackageManagers(node: string, temp: string, manifestText: string) {
  const paths: Record<string, string> = {}
  const env: Record<string, string> = {}
  const rules: string[] = []
  const prefix = dirname(dirname(node))
  const allow = (key: string, dir: string, bin?: string, entry?: string) => {
    paths[key + '_DIR'] = dir
    rules.push('(allow file-read* (subpath (param "' + key + '_DIR")))')
    if (!bin || !entry) return
    paths[key + '_BIN'] = bin
    paths[key + '_ENTRY'] = entry
    rules.push('(allow file-read* process-exec (literal (param "' + key + '_BIN")) (literal (param "' + key + '_ENTRY")))')
  }
  if (!safe(node) || node !== join(prefix, 'bin/node')) return { paths, rules: '', env }
  let corepack = false
  const entries: [string, [string, string][]][] = [
    ['npm', [['npm', 'bin/npm-cli.js']]],
    ['pnpm', [['corepack', 'dist/pnpm.js'], ['pnpm', 'bin/pnpm.cjs']]],
  ]
  for (const [name, pkgs] of entries) {
    for (const [pkg, file] of pkgs) {
      const root = join(prefix, 'lib/node_modules', pkg)
      const entry = join(root, file)
      const bin = join(prefix, 'bin', name)
      if (!await canonical(root, true) || !await canonical(entry, false)) continue
      if (await realpath(bin).catch(() => undefined) !== entry) continue
      allow('PM_' + name.toUpperCase(), root, bin, entry)
      corepack ||= pkg === 'corepack'
      break
    }
  }
  if (corepack) Object.assign(env, { COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_AUTO_PIN: '0' })
  const version = corepack ? await versionOf(manifestText).catch(() => undefined) : undefined
  const dir = version && join(homedir(), '.cache/node/corepack/v1/pnpm', version)
  if (dir && await canonical(dir, true)) {
    const home = join(temp, 'corepack')
    const folder = join(home, 'v1/pnpm')
    try {
      await mkdir(folder, { recursive: true })
      await symlink(dir, join(folder, basename(dir)))
      await writeFile(join(home, 'lastKnownGood.json'), JSON.stringify({ pnpm: basename(dir) }))
      allow('PM_COREPACK', dir)
      env.COREPACK_HOME = home
    } catch { /* 临时目录不可写时保持原有脚本行为 */ }
  }
  return { paths, rules: rules.join('\n'), env }
}
