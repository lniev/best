import type { AgentCommand } from '@best/agent-core'
import { readFirstString, readRecord } from './codex/orca/item-fields'

export const maxCommandChars = 64 * 1024
const cwdKeys = ['cwd', 'workdir', 'working_directory', 'workingDirectory', 'workingDir']

// For the host's path scanner only. Never run a reconstructed command or
// publish it in the activity journal. Preserve quotes inside inline scripts.
function commandText(command: unknown, args: unknown) {
  const parts = Array.isArray(command) ? command : typeof command === 'string' ? [command] : []
  const extra = Array.isArray(args) ? args : typeof args === 'string' ? [args] : []
  if (typeof command === 'string' && !extra.length) return command
  if (command == null && typeof args === 'string') return args
  if (parts.length + extra.length > 256) return
  const argv = [...parts, ...extra]
  let size = 0
  for (const part of argv) {
    if (typeof part !== 'string' || (size += part.length) > maxCommandChars) return
  }
  if (argv.length >= 3 && /(?:^|\/)(?:ba|da|z|k)?sh$/.test(argv[0]) && /^-[a-z]*c$/i.test(argv[1]))
    return argv[2]
  return argv.map(part =>
    !part || /[\s"'\\<>|;&]/.test(part) ? '"' + part.replace(/["\\]/g, '\\$&') + '"' : part,
  ).join(' ')
}

export function commandHints(input: unknown): Omit<AgentCommand, 'id' | 'phase'> {
  const raw = readRecord(input)
  const fields = readRecord(raw.arguments ?? raw.args)
  const direct = typeof input === 'string' || Array.isArray(input)
  const command = commandText(
    direct ? input : raw.command ?? raw.cmd ?? raw.script ?? fields.command ?? fields.cmd ?? fields.script,
    direct ? undefined : raw.argv ?? fields.args ?? raw.args,
  )
  const cwd = readFirstString(raw, cwdKeys) ?? readFirstString(fields, cwdKeys)
  return {
    ...(command && command.length <= maxCommandChars && { command }),
    ...(cwd && { cwd }),
  }
}
