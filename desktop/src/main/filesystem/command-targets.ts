import { basename, isAbsolute, relative, resolve } from 'node:path'
import type { AgentCommand } from '@best/agent-core'
import { reviewable } from './explorer'

const maxLength = 64 * 1024
const maxTargets = 48
const readOnly = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'rg', 'grep', 'egrep', 'ls', 'pwd', 'which', 'whoami',
  'wc', 'stat', 'diff', 'echo', 'printf', 'true', 'false', 'sleep', 'date', 'realpath', 'nl',
])

// Only literal destinations are hints. Never expand globs, variables, substitutions
// or traversal. The caller still has to verify ordinary files and compare versions.
function within(root: string, cwd: string, input: string) {
  if (!input || input.length > 4096 || input.startsWith('-') || input.startsWith('~') ||
    /[\p{Cc}\p{Cf}\p{Cs}\\:$`*?[\]{}<>]|(?:^|\/)\.\.(?:\/|$)/u.test(input)) return
  const absolute = resolve(cwd, input)
  const path = relative(root, absolute)
  if (path === '' || reviewable(path)) return absolute
}

type Segment = { args: string[]; outputs: string[]; script?: string }

// Bounded lexical scan. Keep quoted arguments intact (including empty sed -i
// suffixes), and never interpret heredoc contents as a sequence of shell commands.
function* segments(source: string) {
  let segment: Segment = { args: [], outputs: [] }
  let redirect = ''
  let delimiter = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i++]
    if (ch === '#' && !redirect) {
      while (i < source.length && source[i] !== '\n') i++
    } else if (';|&\n'.includes(ch)) {
      if (delimiter) {
        if (ch !== '\n' || !/^[\w-]{1,64}$/.test(delimiter)) return
        const begin = i
        while (i < source.length) {
          const next = source.indexOf('\n', i)
          const end = next < 0 ? source.length : next
          if (source.slice(i, end).trimEnd() === delimiter) {
            segment.script = source.slice(begin, i)
            i = end + 1
            delimiter = ''
            break
          }
          i = end + 1
        }
        if (delimiter) return
      }
      yield segment
      segment = { args: [], outputs: [] }
      redirect = ''
    } else if (ch === '>' || ch === '<') {
      redirect = ch
      if (source[i] === ch) redirect += source[i++]
      if (source[i] === '&') {
        i++
        redirect = '<' // fd duplication, e.g. 2>&1
      }
    } else if (!/\s/.test(ch)) {
      let word = ''
      let quote = ''
      i--
      while (i < source.length) {
        const c = source[i]
        if (!quote && /[\s;|&<>]/.test(c)) break
        i++
        if (c === quote) quote = ''
        else if (!quote && (c === '"' || c === "'")) quote = c
        else if (c === '\\' && quote !== "'") {
          if (i >= source.length) return
          if (source[i] !== '\n') word += source[i]
          i++
        } else word += c
      }
      if (quote) return
      if (redirect === '<<') delimiter = word
      else if (redirect.startsWith('>')) segment.outputs.push(word)
      else if (!redirect && !(/^[0-9]+$/.test(word) && /[<>]/.test(source[i] ?? ''))) segment.args.push(word)
      redirect = ''
    }
  }
  if (!delimiter) yield segment
}

// Scan literal file arguments in inline Python/JS, not arbitrary quoted strings
// (which often contain the input file, a replacement string or generated code).
function scriptTargets(script: string, add: (path: string) => void) {
  const tokens = script.match(/'''[\s\S]*?'''|"""[\s\S]*?"""|#[^\n]*|\/\/[^\n]*|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`|[\w$]+|\n|[^\s]/g) ?? []
  const variables = new Map<string, string>()
  let read = false
  let write = false
  const value = (i: number) => {
    const token = tokens[i]
    if (!token || !/^(?:\n|;|,|\)|#.*|\/\/.*)$/.test(tokens[i + 1] ?? ';')) return
    if (/^['"`]/.test(token) && token.at(-1) === token[0]) return token.slice(1, -1)
    return variables.get(token)
  }
  const mode = (i: number) => /^[wax]|^[rbta]+\+/.test(value(tokens[i] === 'mode' ? i + 2 : i) ?? '')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === '=' && i && /^\w+$/.test(tokens[i - 1])) {
      const j = tokens[i + 1] === 'pathlib' && tokens[i + 2] === '.' ? i + 3 : i + 1
      const path = tokens[j] === 'Path' && tokens[j + 1] === '(' && tokens[j + 3] === ')' &&
          !['/', '.', '+'].includes(tokens[j + 4]) ? value(j + 2) : value(j)
      if (path) variables.set(tokens[i - 1], path)
      else variables.delete(tokens[i - 1])
    }
    if (tokens[i + 1] !== '(') continue
    if (/^(readFile|readFileSync|read_text|read_bytes|read|print)$/.test(token)) read = true
    if (tokens[i - 1] === '.' && /^(write_text|write_bytes|touch|unlink|open|rename)$/.test(token)) {
      const receiver = tokens[i - 2] === ')' && tokens[i - 5] === 'Path'
        ? value(i - 3) : variables.get(tokens[i - 2])
      if (receiver) {
        if (token === 'open' && !mode(i + 2)) {
          read = true
          continue
        }
        write = true
        add(receiver)
        if (token === 'rename') {
          const destination = value(i + 2)
          if (destination) add(destination)
        }
        continue
      }
    }
    if (/^(writeFile|appendFile|createWriteStream|unlink|remove|rm|rename|copyFile|open)(Sync)?$/.test(token)) {
      if (token.startsWith('open') && !mode(i + 4)) {
        read = true
        continue
      }
      write = true
      const path = value(i + 2)
      if (path && !token.startsWith('copy')) add(path)
      const destination = value(i + 4)
      if (/^(copyFile|rename)/.test(token) && destination) add(destination)
    }
    if (token === 'write_text' || token === 'write_bytes') write = true
  }
  return write || !read
}

function inPlace(args: string[], add: (path: string) => void) {
  let script = false
  let edit = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-i' || arg === '--in-place' || arg.startsWith('--in-place=') || /^-[a-zA-Z]*i/.test(arg)) {
      edit = true
      if (args[i + 1] === '') i++
    } else if (/^-(?:e|f|-expression|-file)/.test(arg)) {
      script = true
      if (/^(-e|-f|--expression|--file)$/.test(arg)) i++
    } else if (!arg.startsWith('-')) {
      if (script && edit) add(arg)
      script = true
    }
  }
  return edit
}

export function analyzeCommand(root: string, event: AgentCommand): { paths: string[]; writes: boolean } {
  const paths = new Set<string>()
  const source = event.command ?? ''
  const initial = within(root, root, event.cwd || '.')
  if (!isAbsolute(root) || !initial || source.length > maxLength || source.includes('\0'))
    return { paths: [], writes: false }
  let opaque = !source.trim()
  let explicit = false
  const addPath = (directory: string, raw: string) => {
    explicit = true
    if (paths.size >= maxTargets) return
    const absolute = within(root, directory, raw)
    if (absolute && absolute !== root) paths.add(relative(root, absolute))
  }
  function scan(input: string, directory: string, depth: number) {
    for (const { args, outputs, script } of segments(input)) {
      const add = (raw: string) => addPath(directory, raw)
      for (const path of outputs) add(path)
      let first = 0
      while (first < args.length && (/^\w+=/.test(args[first]) || /^(env|command|exec)$/.test(args[first]))) first++
      const tool = basename(args[first] ?? '')
      if (!tool) continue
      const rest = args.slice(first + 1)
      if (tool === 'cd') {
        const next = within(root, directory, rest[0])
        if (!next) return
        directory = next
        continue
      }
      if (/^(?:ba|z|da|k)?sh$/.test(tool) && depth < 2) {
        const flag = rest.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg))
        const command = flag < 0 ? script : rest[flag + 1]
        if (command) {
          scan(command, directory, depth + 1)
          continue
        }
      }
      if (readOnly.has(tool)) continue
      if (tool === 'git' && /^(status|diff|show|log|ls-files|rev-parse)$/.test(rest[0])) continue
      if (tool === 'sed' || tool === 'perl') {
        if (inPlace(rest, add)) opaque = true
        continue
      }
      if (/^(python[23]?(?:\.\d+)?|node(?:js)?|bun|deno)$/.test(tool)) {
        const flag = rest.findIndex(arg => arg === '-c' || arg === '-e' || arg === '--eval')
        const code = flag < 0 ? script : rest[flag + 1]
        if (!code || scriptTargets(code, add)) opaque = true
      } else if (tool === 'apply_patch' && script) {
        for (const line of script.split('\n')) {
          const change = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
          if (change) add(change[1])
        }
      } else if (/^(tee|rm|unlink|touch)$/.test(tool)) {
        for (const path of rest) if (!path.startsWith('-')) add(path)
      } else if (/^(cp|mv)$/.test(tool)) {
        const files = rest.filter(path => !path.startsWith('-'))
        if (files.length !== 2) {
          opaque = true
          continue
        }
        if (tool === 'mv') add(files[0])
        add(files[1].endsWith('/') ? files[1] + basename(files[0]) : files[1])
      } else opaque = true
    }
  }
  scan(source, initial, 0)
  if (opaque && !explicit) {
    for (const raw of event.paths?.slice(0, maxTargets) ?? []) {
      if (typeof raw === 'string') addPath(initial, raw)
    }
  }
  // An excluded destination must not open a broad observation window.
  return { paths: [...paths], writes: paths.size > 0 || (opaque && !explicit) }
}
