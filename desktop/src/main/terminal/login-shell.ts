import { accessSync, constants, statSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute } from 'node:path'

// Environment defaults adapted from Orca
// src/main/providers/local-pty/local-pty-launch-plan.ts and
// src/main/providers/local-pty/local-pty-spawn-environment.ts
// (MIT, desktop/third-party/orca-LICENSE.txt).
// Build from a whitelist: never pass the Electron session, inherited tokens,
// product tokens, proxy settings or the parent's actual environment to the shell.

// Standard macOS directories plus common Homebrew locations. The user's login
// startup files are responsible for the final PATH.
const basePath = [
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
]

const fallbackShell = '/bin/zsh'

// Local trusted account shell: absolute, printable, executable regular file and
// not a nologin/false shell. Fall back to the macOS default zsh.
function accountShell(shell: string | null) {
  if (
    typeof shell !== 'string' ||
    !isAbsolute(shell) ||
    /[\p{Cc}\p{Cf}]/u.test(shell) ||
    /(^|\/)(nologin|false)$/.test(shell)
  )
    return fallbackShell
  try {
    accessSync(shell, constants.X_OK)
    if (!statSync(shell).isFile()) return fallbackShell
  } catch {
    return fallbackShell
  }
  return shell
}

const passthrough = [
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LC_NUMERIC',
  'LC_TIME',
  'LC_COLLATE',
  'LC_MONETARY',
  'LC_PAPER',
  'LC_NAME',
  'LC_ADDRESS',
  'LC_TELEPHONE',
  'LC_MEASUREMENT',
  'LC_IDENTIFICATION',
  'SSH_AUTH_SOCK',
]

export function loginShell(): { shell: string; env: Record<string, string> } {
  const account = userInfo()
  const shell = accountShell(account.shell)
  const env: Record<string, string> = {
    HOME: account.homedir,
    USER: account.username,
    LOGNAME: account.username,
    SHELL: shell,
    TMPDIR: tmpdir(),
    PATH: basePath.join(':'),
    LANG: 'en_US.UTF-8',
    TERM: 'xterm-256color',
    TERM_PROGRAM: 'Best',
    COLORTERM: 'truecolor',
  }
  for (const key of passthrough) {
    const value = process.env[key]
    if (value && !/[\p{Cc}\p{Cf}]/u.test(value)) env[key] = value
  }
  return { shell, env }
}
