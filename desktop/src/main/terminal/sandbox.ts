import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import which from 'which'
import { requireTool } from '../projects/access'

export const sandbox = '/usr/bin/sandbox-exec'

const sensitive = String.raw`(require-all (subpath (param "ROOT"))
  (regex #"/(\.git|\.ssh|\.aws|\.gnupg|\.config|\.npmrc|\.netrc|\.env[^/]*|credentials?[^/]*|secrets?[^/]*|id_(rsa|ecdsa|ed25519|dsa)|[^/]*\.(pem|key|p12|pfx|jks|kdbx))(/|$)"))`

export function findNode(project: string) {
  // GUI applications often have no interactive shell PATH. Do not load shell
  // startup files or let project-relative PATH components choose a runtime.
  const nvm = join(homedir(), '.nvm/versions/node')
  const bins = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  bins.push('/opt/homebrew/bin', '/usr/local/bin')
  if (existsSync(nvm)) {
    const versions = readdirSync(nvm).filter(v => /^v\d+\.\d+\.\d+$/.test(v))
    for (const version of versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
      bins.push(join(nvm, version, 'bin'))
    }
  }
  const path = bins.filter(bin => !bin.startsWith(project + '/') && bin !== project).join(delimiter)
  const found = which.sync('node', { nothrow: true, path })
  if (!found) return
  const node = realpathSync.native(found)
  if (!node.endsWith('/node') || node.startsWith(project + '/') || /[:\p{Cc}\p{Cf}]/u.test(node)) return
  const info = statSync(node, { bigint: true })
  return { node, version: [info.dev, info.ino, info.size, info.ctimeNs].join(':') }
}

// The loader and Node's realpath checks need ancestor metadata. Paths are
// supplied as parameters, never interpolated into the sandbox source.
export function sandboxArgs(paths: Record<string, string>, rules: string) {
  const ancestors = new Set<string>()
  for (const path of Object.values(paths)) {
    for (let dir = dirname(path); dir !== '/'; dir = dirname(dir)) {
      requireTool(isAbsolute(dir) && ancestors.size < 100)
      ancestors.add(dir)
    }
  }
  const args = Object.entries(paths).flatMap(([key, path]) => ['-D', key + '=' + path])
  const parents = [...ancestors].map((dir, i) => {
    const name = 'P' + i
    args.push('-D', name + '=' + dir)
    return '(literal (param "' + name + '"))'
  })
  const common = [
    '(version 1)',
    '(deny default)',
    '(allow file-read-metadata (literal "/dev") ' + parents.join(' ') + ')',
    '(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
    '(allow file-write* (literal "/dev/null"))',
    '(allow file-read* file-map-executable (subpath "/usr/lib") (subpath "/System/Library") (subpath (param "ROOT")))',
    '(allow sysctl-read)',
    '(allow signal (target self))',
  ]
  return [...args, '-p', [...common, rules].join('\n')]
}

export const scriptRules = String.raw`(allow process-fork)
(allow file-read* (literal "/private/var/select/sh"))
(allow file-read* file-map-executable process-exec
  (subpath "/bin") (subpath "/usr/bin") (literal (param "NODE")) (subpath (param "ROOT")))
(allow file-read* file-write* (subpath (param "TEMP")))
(deny file-read* file-map-executable process-exec file-write* ` + sensitive + `)`

// Legacy script sandbox: no project writes, no network.
// Writable project mode: sensitive paths stay denied, the root itself and its
// parent chain are never writable, and outbound network stays off unless the
// user explicitly grants local (loopback TCP) or internet (remote TCP).
export function scriptSandboxRules(network: 'none' | 'local' | 'internet') {
  if (network !== 'local' && network !== 'internet') return scriptRules
  const rules = [
    '(allow file-write* (subpath (param "ROOT")))',
    '(deny file-write* (literal (param "ROOT")))',
    '(deny file-read* file-map-executable process-exec file-write* ' + sensitive + ')',
    '(allow file-read-metadata (literal "/etc") (literal "/private/etc"))',
    '(allow file-read* (literal "/etc/hosts") (literal "/private/etc/hosts"))',
    '(allow network-inbound (local tcp "localhost:*"))',
  ]
  if (network === 'internet') {
    rules.push(
      '(allow file-read-metadata (literal "/var"))',
      '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
      '(allow network-outbound (remote tcp))',
    )
  } else {
    rules.push('(allow network-outbound (remote tcp "localhost:*"))')
  }
  return scriptRules + '\n' + rules.join('\n')
}
