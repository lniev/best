// Keep the IPC payload bounded. Reject unsupported text rather than truncating it.
export function isCopyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 2 * 1024 * 1024 &&
    !value.includes('\0')
}
