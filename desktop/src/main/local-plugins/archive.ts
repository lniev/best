import { createHash } from 'node:crypto'
import { PLUGIN_PACKAGE_LIMITS, type PluginPackageInputFile } from '@best/contracts'

export type Snapshot = Readonly<{
  manifest: Uint8Array
  program: Uint8Array
  releaseProof: Uint8Array
  assets: readonly Readonly<{ entry: string; bytes: Uint8Array }>[]
}>

// Bound private allocations independently of the unchanged web transport limits.
// Native custody must enforce its own tighter signed release budget before reading.
const maxSource = 32 * 1024 * 1024
export const maxArchive = 45 * 1024 * 1024

export function check(value: unknown): asserts value {
  if (!value) throw new Error('本机插件存储不可用')
}

export function digest(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex')
}

function copy(snapshot: Snapshot) {
  let remaining = maxSource
  function bytes(data: Uint8Array, max = remaining) {
    check(
      data instanceof Uint8Array &&
        data.buffer instanceof ArrayBuffer &&
        data.byteLength > 0 &&
        data.byteLength <= max &&
        data.byteLength <= remaining,
    )
    remaining -= data.byteLength
    return new Uint8Array(data)
  }
  check(Array.isArray(snapshot.assets) && snapshot.assets.length <= 128)
  const manifest = bytes(snapshot.manifest, PLUGIN_PACKAGE_LIMITS.manifestBytes)
  const program = bytes(snapshot.program)
  const releaseProof = bytes(snapshot.releaseProof)
  const names = new Set(['plugin.json', 'services/reader'])
  const dirs = new Map([['services', 'services']])
  const assets = snapshot.assets
    .map(({ entry, bytes: data }) => {
      check(
        typeof entry === 'string' &&
          entry.length <= PLUGIN_PACKAGE_LIMITS.pathLength &&
          /^(?:ui|assets|services)\//.test(entry),
      )
      const parts = entry.split('/')
      check(parts.length <= PLUGIN_PACKAGE_LIMITS.depth)
      for (const part of parts)
        check(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/.test(part) && !part.includes('..') && !part.endsWith('.'))
      const id = entry.toLowerCase()
      check(!names.has(id) && !dirs.has(id))
      names.add(id)
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/')
        const lower = dir.toLowerCase()
        check(!names.has(lower) && (!dirs.has(lower) || dirs.get(lower) === dir))
        dirs.set(lower, dir)
      }
      return { entry, bytes: bytes(data) }
    })
    .sort((a, b) => (a.entry < b.entry ? -1 : 1))
  return { manifest, program, releaseProof, assets }
}

// Canonical tuple includes the release evidence and every private attachment.
// No entry is resolved against a path or reinterpreted as a launch target.
export function encodeSnapshot(value: Snapshot) {
  const { manifest, program, releaseProof, assets } = copy(value)
  const b64 = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
  const body = Buffer.from(
    JSON.stringify([
      1,
      b64(manifest),
      b64(program),
      b64(releaseProof),
      assets.map(({ entry, bytes }) => [entry, b64(bytes)]),
    ]),
  )
  check(body.byteLength <= maxArchive)
  return body
}

export function decodeSnapshot(body: Buffer): Snapshot {
  check(body.length > 0 && body.length <= maxArchive)
  const value = JSON.parse(body.toString('utf8'))
  check(
    Array.isArray(value) && value.length === 5 && value[0] === 1 && Array.isArray(value[4]) && value[4].length <= 128,
  )
  function from(data: unknown) {
    check(typeof data === 'string')
    return Buffer.from(data, 'base64')
  }
  const result = {
    manifest: from(value[1]),
    program: from(value[2]),
    releaseProof: from(value[3]),
    assets: value[4].map((pair: unknown) => {
      check(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string')
      return { entry: pair[0], bytes: from(pair[1]) }
    }),
  }
  const canonical = encodeSnapshot(result)
  const valid = canonical.equals(body)
  canonical.fill(0)
  check(valid)
  return result
}

export function bundleOf(snapshot: Snapshot): PluginPackageInputFile[] {
  return [
    { kind: 'file', path: 'plugin.json', bytes: snapshot.manifest },
    ...snapshot.assets
      .filter((a) => !a.entry.startsWith('services/'))
      .map((a) => ({
        kind: 'file' as const,
        path: a.entry,
        bytes: a.bytes,
      })),
  ]
}

export function clearSnapshot(snapshot: Snapshot) {
  snapshot.manifest.fill(0)
  snapshot.program.fill(0)
  snapshot.releaseProof.fill(0)
  for (const file of snapshot.assets) file.bytes.fill(0)
}
