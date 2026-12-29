// From stablyai/orca adbf67786e2a7a593ee57a91f7d246459c3c2691 (MIT), codex-structured-thread-facts.ts
// Accept nested and envelope fields for compatibility across Codex versions.

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function readCodexThreadId(payload: unknown): string | null {
  const root = record(payload)
  if (!root) {
    return null
  }
  return nonEmptyString(record(root.thread)?.id) ?? nonEmptyString(root.threadId)
}

export function readCodexTurnId(payload: unknown): string | null {
  const root = record(payload)
  if (!root) {
    return null
  }
  return nonEmptyString(record(root.turn)?.id) ?? nonEmptyString(root.turnId)
}

export function readCodexTurnStatus(payload: unknown): string | null {
  const root = record(payload)
  if (!root) {
    return null
  }
  return nonEmptyString(record(root.turn)?.status) ?? nonEmptyString(root.status)
}

export function readCodexTurnErrorMessage(payload: unknown): string | null {
  return nonEmptyString(record(record(record(payload)?.turn)?.error)?.message)
}
