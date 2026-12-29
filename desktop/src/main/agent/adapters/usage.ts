export function tokenCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

// A window is one observation. Never combine a fresh capacity with stale usage.
export function contextWindow(current: unknown, capacity: unknown) {
  const used = tokenCount(current)
  const window = tokenCount(capacity)
  return used !== undefined && window ? { used, window } : undefined
}
