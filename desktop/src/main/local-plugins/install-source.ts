import { constants, type BigIntStats } from 'node:fs'
import { access, lstat, open } from 'node:fs/promises'
import { app } from 'electron'
import { clearSnapshot, decodeSnapshot, digest, maxArchive, type Snapshot } from './archive'
import type { InstallSource } from './provider'
import { application, distribution, requireReader, verifyArchive, type ReaderDistribution } from './reader-release'

const resources = application + '/Contents/Resources'
const archive = resources + '/BestReader.snapshot'
// Darwin <sys/fcntl.h>, not exported by Node. Refuse symlinks in every component.
const noFollowAny = 0x20000000

function host() {
  return (
    process.platform === 'darwin' &&
    process.arch === 'arm64' &&
    process.type === 'browser' &&
    process.execPath === application + '/Contents/MacOS/Best' &&
    app.isPackaged &&
    app.getAppPath() === resources + '/app.asar' &&
    app.hasSingleInstanceLock()
  )
}

function identity(info: BigIntStats) {
  requireReader(info.uid === 0n && !(info.mode & 0o6022n))
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

async function protectedSource(signal: AbortSignal) {
  const chain: string[] = []
  let volume: bigint | undefined
  for (const path of ['/Library', '/Library/Best', application, application + '/Contents', resources, archive]) {
    signal.throwIfAborted()
    const info = await lstat(path, { bigint: true })
    volume ??= info.dev
    requireReader(info.dev === volume)
    if (path === archive) {
      requireReader(
        info.isFile() &&
          info.nlink === 1n &&
          !(info.mode & 0o111n) &&
          info.size > 0n &&
          info.size <= BigInt(maxArchive),
      )
    } else requireReader(info.isDirectory())
    chain.push(identity(info))
    try {
      await access(path, constants.W_OK)
    } catch (error) {
      requireReader((error as NodeJS.ErrnoException).code === 'EACCES')
      continue
    }
    requireReader(false)
  }
  return chain
}

// C6 decodes short base64 fields into pooled Buffers. No pooled backing store
// or previous call's mutable data should escape into the installation preview.
function owned(snapshot: Snapshot): Snapshot {
  return Object.freeze({
    manifest: new Uint8Array(snapshot.manifest),
    program: new Uint8Array(snapshot.program),
    releaseProof: new Uint8Array(snapshot.releaseProof),
    assets: Object.freeze(
      snapshot.assets.map(({ entry, bytes }) => Object.freeze({ entry, bytes: new Uint8Array(bytes) })),
    ),
  })
}

export function createInstallSource(approved: ReaderDistribution | null): InstallSource | null {
  try {
    if (!approved) return null
    const policy = distribution(approved)
    let loading = false
    let blocked = false
    async function load(signal: AbortSignal): Promise<Snapshot | null> {
      if (loading || blocked || signal.aborted) return null
      loading = true
      let bytes: Buffer | undefined
      let snapshot: Snapshot | undefined
      try {
        requireReader(host())
        const before = await protectedSource(signal)
        signal.throwIfAborted()
        const file = await open(archive, constants.O_RDONLY | constants.O_NONBLOCK | noFollowAny)
        try {
          const info = await file.stat({ bigint: true })
          requireReader(info.isFile() && info.nlink === 1n && identity(info) === before.at(-1))
          bytes = Buffer.alloc(Number(info.size))
          for (let offset = 0; offset < bytes.length;) {
            signal.throwIfAborted()
            const size = Math.min(64 * 1024, bytes.length - offset)
            const { bytesRead } = await file.read(bytes, offset, size, offset)
            requireReader(bytesRead > 0)
            offset += bytesRead
          }
          signal.throwIfAborted()
          requireReader(digest(bytes) === policy.pins.archiveSha256)
          snapshot = decodeSnapshot(bytes)
          bytes.fill(0)
          bytes = undefined
          const proof = await verifyArchive(snapshot, policy)
          requireReader(proof.archive === policy.pins.archiveSha256 && proof.byteLength === snapshot.program.byteLength)
          const after = await protectedSource(signal)
          requireReader(
            before.every((tag, i) => tag === after[i]) && identity(await file.stat({ bigint: true })) === before.at(-1),
          )
        } finally {
          try {
            await file.close()
          } catch {
            // Never retry a numeric descriptor or issue another snapshot on uncertain cleanup.
            blocked = true
          }
        }
        requireReader(!blocked && host() && !signal.aborted)
        return owned(snapshot)
      } catch {
        return null
      } finally {
        bytes?.fill(0)
        if (snapshot) clearSnapshot(snapshot)
        loading = false
      }
    }
    return Object.freeze({ distribution: policy.pins, load })
  } catch {
    return null
  }
}
