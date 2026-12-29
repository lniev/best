// The renderer sends only a task id and an ordinal. The main process derives
// the path from the saved answer, never from the preview URL.
export const visualizationOrigin = 'https://best-preview.invalid'
const start = '\uE200visualize\uE202'
const end = '\uE201'

type Part = { kind: 'text'; text: string } | { kind: 'preview'; path?: string }

function parsePath(payload: string) {
  if (payload.length > 8192) return
  try {
    const data = JSON.parse(payload)
    const path = data?.path
    if (typeof path === 'string' && path.length <= 4096 && /\.html$/i.test(path) && !/[\p{C}]/u.test(path))
      return path
  } catch {
    // Malformed model output must not become a filesystem request.
  }
}

export function splitVisualizations(text: string, streaming = false): Part[] {
  const parts: Part[] = []
  let cursor = 0
  while (cursor < text.length) {
    const position = text.indexOf(start, cursor)
    if (position === -1) break
    if (position > cursor) parts.push({ kind: 'text', text: text.slice(cursor, position) })
    const payload = position + start.length
    const close = text.indexOf(end, payload)
    if (close === -1) {
      if (!streaming) parts.push({ kind: 'preview' })
      return parts
    }
    parts.push({ kind: 'preview', path: parsePath(text.slice(payload, close)) })
    cursor = close + end.length
  }
  let rest = text.slice(cursor)
  if (streaming) {
    const last = rest.lastIndexOf(start[0])
    if (last !== -1 && start.startsWith(rest.slice(last))) rest = rest.slice(0, last)
  }
  if (rest) parts.push({ kind: 'text', text: rest })
  return parts
}

export function visualizationPaths(text: string): string[] {
  return splitVisualizations(text).flatMap(part => part.kind === 'preview' && part.path ? [part.path] : [])
}
