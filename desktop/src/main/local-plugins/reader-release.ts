import { createPublicKey, verify } from 'node:crypto'
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { bundleOf, clearSnapshot, decodeSnapshot, digest, encodeSnapshot, type Snapshot } from './archive'
import { inspectLocalReader } from './manifest'

// Only a release-time literal in the signed Main may supply these pins.
export type ReaderDistribution = Readonly<{
  hostTeam: string
  readerTeam: string
  bridgeSha256: string
  sourceId: string
  policyRevision: string
  publicKey: string
  packageVersion: string
  archiveSha256: string
  programSha256: string
}>

export const application = '/Library/Best/Best.app'
export const executable = application + '/Contents/Helpers/BestReader'
const bridge = application + '/Contents/Frameworks/BestReader.node'
export const programId = 'com.best.desktop.reader'
export const programVersion = '1.0.0'

type Inspector = {
  verify(hostTeam: string, readerTeam: string): boolean
  accept(pid: number, readerTeam: string): boolean
  idle(): boolean
}

export function requireReader(ok: unknown): asserts ok {
  if (!ok) throw new Error('本机对比不可用')
}

function matches(value: unknown, re: RegExp) {
  return typeof value === 'string' && re.test(value)
}

export function distribution(value: ReaderDistribution | null) {
  requireReader(value)
  const pins = Object.freeze({ ...value })
  requireReader([pins.hostTeam, pins.readerTeam].every((v) => matches(v, /^[A-Z0-9]{10}$/)))
  requireReader([pins.sourceId, pins.policyRevision].every((v) => matches(v, /^[A-Za-z0-9._-]{1,128}$/)))
  requireReader(matches(pins.packageVersion, /^[0-9A-Za-z.+-]{1,128}$/))
  requireReader([pins.bridgeSha256, pins.archiveSha256, pins.programSha256].every((v) => matches(v, /^[a-f0-9]{64}$/)))
  requireReader(matches(pins.publicKey, /^[A-Za-z0-9+/]{59}=$/))
  const der = Buffer.from(pins.publicKey, 'base64')
  const key = createPublicKey({ format: 'der', type: 'spki', key: der })
  requireReader(
    key.asymmetricKeyType === 'ed25519' &&
      key.export({ format: 'der', type: 'spki' }).equals(der) &&
      der.toString('base64') === pins.publicKey,
  )
  return { pins, key }
}

// The payload is the C6 canonical tuple with one zero byte in place of the
// signature. The separately pinned full archive includes the signature itself.
export async function verifyArchive(snapshot: Snapshot, policy: ReturnType<typeof distribution>) {
  const { pins, key } = policy
  const full = encodeSnapshot(snapshot)
  try {
    const archive = digest(full)
    requireReader(archive === pins.archiveSha256)
    const copy = decodeSnapshot(full)
    try {
      requireReader(
        copy.releaseProof.length === 64 &&
          digest(copy.program) === pins.programSha256 &&
          copy.assets.every((file) => !file.entry.startsWith('services/')),
      )
      const payload = encodeSnapshot({ ...copy, releaseProof: Uint8Array.of(0) })
      try {
        const message = Buffer.from(
          JSON.stringify([
            'Best.reader.v1',
            pins.sourceId,
            pins.policyRevision,
            pins.readerTeam,
            programId,
            programVersion,
            digest(payload),
          ]),
        )
        requireReader(verify(null, message, key, copy.releaseProof))
      } finally {
        payload.fill(0)
      }
      const definition = await inspectLocalReader(bundleOf(copy))
      requireReader(definition.pluginId === 'document-compare' && definition.packageVersion === pins.packageVersion)
      return { archive, definition, byteLength: copy.program.length }
    } finally {
      clearSnapshot(copy)
    }
  } finally {
    full.fill(0)
  }
}

// Neither the package nor a per-user staging directory supplies an exec path.
// Check every component before loading native code, including effective ACLs.
function sealed(path: string) {
  requireReader(process.getuid?.() !== 0)
  let next = ''
  for (const part of path.slice(1).split('/')) {
    next += '/' + part
    const st = lstatSync(next, { bigint: true })
    requireReader(
      st.uid === 0n && !(st.mode & 0o6022n) && (next === path ? st.isFile() && st.nlink === 1n : st.isDirectory()),
    )
    try {
      accessSync(next, constants.W_OK)
    } catch (error) {
      requireReader((error as NodeJS.ErrnoException).code === 'EACCES')
      continue
    }
    requireReader(false)
  }
  requireReader(realpathSync.native(path) === path)
}

function identity(fd: number) {
  const st = fstatSync(fd, { bigint: true })
  requireReader(
    st.isFile() &&
      st.uid === 0n &&
      st.nlink === 1n &&
      !(st.mode & 0o6022n) &&
      st.size >= 32n &&
      st.size <= 32n * 1024n * 1024n,
  )
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':')
}

// X6's build has exactly one dependency. Unknown commands, interpreter
// images, alternate loaders, re-exports and run-path searches are rejected.
export function checkReaderImage(bytes: Buffer) {
  requireReader(
    bytes.length >= 32 &&
      bytes.readUInt32LE(0) === 0xfeedfacf &&
      bytes.readUInt32LE(4) === 0x100000c &&
      bytes.readUInt32LE(12) === 2,
  )
  const count = bytes.readUInt32LE(16)
  const end = 32 + bytes.readUInt32LE(20)
  const metadata = new Set([0x19, 0x80000034, 0x80000033, 0x2, 0xb, 0x1b, 0x32, 0x2a, 0x26, 0x29])
  const required = new Set([0xe, 0xc, 0x80000028, 0x1d])
  let at = 32
  requireReader(end <= bytes.length && count <= 256)
  for (let n = 0; n < count; n++) {
    requireReader(at + 8 <= end)
    const type = bytes.readUInt32LE(at)
    const size = bytes.readUInt32LE(at + 4)
    requireReader(size >= 8 && size % 8 === 0 && at + size <= end && (metadata.has(type) || required.delete(type)))
    if (type === 0xe || type === 0xc) {
      const offset = type === 0xe ? 12 : 24
      const name = Buffer.from(type === 0xe ? '/usr/lib/dyld\0' : '/usr/lib/libSystem.B.dylib\0')
      requireReader(
        size >= offset + name.length &&
          bytes.readUInt32LE(at + 8) === offset &&
          bytes.subarray(at + offset, at + offset + name.length).equals(name),
      )
    }
    at += size
  }
  requireReader(at === end && required.size === 0)
}

function locked(path: string, sha: string, kind: number) {
  sealed(path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const tag = identity(fd)
    const bytes = Buffer.alloc(fstatSync(fd).size)
    try {
      for (let pos = 0; pos < bytes.length;) {
        const n = readSync(fd, bytes, pos, bytes.length - pos, pos)
        requireReader(n > 0)
        pos += n
      }
      if (kind === 2) checkReaderImage(bytes)
      requireReader(
        bytes.readUInt32LE(0) === 0xfeedfacf &&
          bytes.readUInt32LE(4) === 0x100000c &&
          bytes.readUInt32LE(12) === kind &&
          digest(bytes) === sha &&
          identity(fd) === tag,
      )
    } finally {
      bytes.fill(0)
    }
    let open = true
    return {
      current() {
        if (!open || identity(fd) !== tag) return false
        const st = lstatSync(path, { bigint: true })
        return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':') === tag
      },
      close() {
        if (open) {
          open = false
          closeSync(fd)
        }
      },
    }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function openInspector(pins: ReaderDistribution) {
  requireReader(
    process.platform === 'darwin' &&
      process.arch === 'arm64' &&
      process.type === 'browser' &&
      process.execPath === application + '/Contents/MacOS/Best',
  )
  sealed(process.execPath)
  sealed(application + '/Contents/Resources/app.asar')
  const moduleFile = locked(bridge, pins.bridgeSha256, 8)
  let tool: ReturnType<typeof locked> | undefined
  try {
    const inspector = createRequire(process.execPath)(bridge) as Inspector
    const reader = locked(executable, pins.programSha256, 2)
    tool = reader
    function check() {
      accessSync('/usr/bin/sandbox-exec', constants.X_OK)
      sealed(executable)
      sealed(bridge)
      requireReader(
        moduleFile.current() &&
          reader.current() &&
          inspector.verify(pins.hostTeam, pins.readerTeam) === true &&
          moduleFile.current() &&
          reader.current(),
      )
    }
    check()
    return {
      check,
      current: () => reader.current() && moduleFile.current(),
      idle: () => inspector.idle() === true,
      accept: (pid: number) =>
        inspector.accept(pid, pins.readerTeam) === true && reader.current() && moduleFile.current(),
      close() {
        try {
          reader.close()
        } finally {
          moduleFile.close()
        }
      },
    }
  } catch (error) {
    try {
      tool?.close()
    } finally {
      moduleFile.close()
    }
    throw error
  }
}
