import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, type BigIntStats } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { LocalAgentInfo } from '@best/contracts'

type Agent = LocalAgentInfo['id']

// Adapted from Orca's agent-model-catalog-input-stamp.ts, credential-watch-paths.ts
// and the provider launch specs (MIT, desktop/third-party/orca-LICENSE.txt).
// Best launches probes in a temporary directory, without project settings.
function inputs(id: Agent, env: NodeJS.ProcessEnv, home: string) {
  const dir = (value: string | undefined, fallback: string) => {
    const path = value?.trim()
    if (path?.startsWith('~/')) return join(home, path.slice(2))
    return path && isAbsolute(path) ? path : fallback
  }
  switch (id) {
    case 'codex':
      return {
        root: dir(env.CODEX_HOME, join(home, '.codex')),
        configs: ['config.toml'],
        credentials: ['auth.json'],
        keys: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID'],
      }
    case 'claude':
      return {
        root: dir(env.CLAUDE_CONFIG_DIR, join(home, '.claude')),
        configs: ['settings.json', 'cache/gateway-models.json'],
        credentials: ['.credentials.json'],
        keys: [
          'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL',
          'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
          'CLAUDE_CODE_USE_FOUNDRY',
        ],
      }
    case 'kimi':
      return {
        root: dir(env.KIMI_CODE_HOME, join(home, '.kimi-code')),
        configs: ['config.toml'],
        credentials: ['credentials/kimi-code.json'],
        keys: ['KIMI_CODE_BASE_URL', 'KIMI_CODE_OAUTH_HOST', 'KIMI_OAUTH_HOST', 'KIMI_API_KEY', 'KIMI_CODE_API_KEY'],
      }
    case 'gemini':
      return {
        root: join(dir(env.GEMINI_CLI_HOME, home), '.gemini'),
        configs: ['settings.json'],
        credentials: ['oauth_creds.json'],
        keys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_GENAI_USE_VERTEXAI'],
      }
    case 'qwen': {
      const base = dir(env.QWEN_HOME, join(home, '.qwen'))
      const cliHome = dir(env.QWEN_CLI_HOME, '')
      return {
        root: dir(env.QWEN_CONFIG_DIR, cliHome ? join(cliHome, '.qwen') : base),
        configs: ['settings.json'],
        credentials: ['.env'],
        keys: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL', 'DASHSCOPE_API_KEY'],
      }
    }
    case 'dsh':
      return {
        root: dir(env.DSH_HOME, join(home, '.dsh')),
        configs: ['cordis.patch.yml', 'settings.yml', 'settings.yaml', 'profiles/acp/cordis.patch.yml'],
        credentials: ['.credentials.yaml', '.env'],
        keys: ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'],
      }
  }
}

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const identity = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.birthtimeNs, stat.mode, stat.size, stat.ctimeNs, stat.mtimeNs].join(':')

// Bound the polling cache like Orca's BoundedMap. Both keys and values are
// digests; neither paths, file contents nor credential entries are retained.
const configDigests = new Map<string, string>()
const maxDigests = 24

// An identical rewrite by the CLI must not cause a new probe after each listing.
// Hash only small regular settings files, without decoding or parsing any fields.
function configStamp(path: string, stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1024n * 1024n) return identity(stat)
  const metadata = identity(stat)
  const key = digest(metadata)
  const cached = configDigests.get(key)
  if (cached) return cached
  const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollow)
  try {
    if (identity(fstatSync(fd, { bigint: true })) !== metadata) return 'changed'
    const bytes = Buffer.alloc(Number(stat.size))
    try {
      if (readSync(fd, bytes) !== bytes.length || identity(fstatSync(fd, { bigint: true })) !== metadata)
        return 'changed'
      const result = digest(bytes)
      if (configDigests.size >= maxDigests) configDigests.delete(configDigests.keys().next().value!)
      configDigests.set(key, result)
      return result
    } finally {
      bytes.fill(0)
    }
  } finally {
    closeSync(fd)
  }
}

function fileStamp(path: string, config = false) {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat) return 'missing'
    // Credential files, including .env, are never opened.
    return config ? configStamp(path, stat) : identity(stat)
  } catch {
    return 'unavailable'
  }
}

// Kimi uses a host-specific filename for non-default OAuth endpoints.
function kimiCredentials(root: string) {
  const path = join(root, 'credentials')
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return []
    const dir = opendirSync(path)
    try {
      const names: string[] = []
      for (let i = 0; i < 64; i++) {
        const entry = dir.readSync()
        if (!entry) break
        if (/^kimi-code-env-[0-9a-f]{16}\.json$/.test(entry.name)) names.push(entry.name)
      }
      return names.sort().map(name => [name, fileStamp(join(path, name))])
    } finally {
      dir.closeSync()
    }
  } catch {
    return ['unavailable']
  }
}

// env is the CLI's effective environment, not the entire desktop shell. Best's
// programEnv currently sets HOME and does not inherit provider API keys.
export function catalogInputStamp(id: Agent, env: NodeJS.ProcessEnv = {}, home?: string): string {
  try {
    const spec = inputs(id, env, home ?? env.HOME ?? homedir())
    if (!spec || !isAbsolute(spec.root)) return digest(id)
    const { root, keys, configs, credentials } = spec
    const directory = lstatSync(root, { bigint: true, throwIfNoEntry: false })
    // Exclude directory modification times, session logs and CLI caches.
    const files = directory?.isDirectory() ? [
      directory.dev.toString(), directory.ino.toString(), directory.mode.toString(),
      ...configs.map(file => fileStamp(join(root, file), true)),
      ...credentials.map(file => fileStamp(join(root, file))),
      ...(id === 'kimi' ? kimiCredentials(root) : []),
    ] : directory ? identity(directory) : 'missing'
    const variables = keys.map(key => env[key] === undefined ? null : digest(env[key]!))
    // Re-probe Claude catalogs saved before [1m] routes and picker labels were retained.
    const source = id === 'claude' ? 'claude:v2' : id
    return digest(JSON.stringify([source, root, variables, files]))
  } catch {
    return digest(id + ':unavailable')
  }
}
