import type { IPty } from 'node-pty'
import { loginShell } from '../login-shell'

export function launch(
  pty: typeof import('node-pty'),
  root: string,
  cols: number,
  rows: number,
): IPty {
  const { shell, env } = loginShell()
  // Login interactive shell through the PTY; the user's own startup files load
  // real npm/pnpm (nvm) configuration.
  return pty.spawn(shell, ['-l'], {
    cwd: root,
    cols,
    rows,
    encoding: 'utf8',
    name: 'xterm-256color',
    env,
  })
}
