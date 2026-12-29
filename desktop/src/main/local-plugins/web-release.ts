import { createPublicKey, verify } from 'node:crypto'
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs'
import { createRequire } from 'node:module'
import { app } from 'electron'
import { check, clearSnapshot, decodeSnapshot, digest, encodeSnapshot, maxArchive, type Snapshot } from './archive'
import { application, checkReaderImage as checkMachO } from './reader-release'
import { inspectLocalWeb } from './web-install'

export type WebDistribution = Readonly<{
  hostTeam: string
  webTeam: string
  bridgeSha256: string
  sourceId: string
  policyRevision: string
  publicKey: string
  packageVersion: string
  archiveSha256: string
  programSha256: string
  programId: string
  programVersion: string
  pageSha256: string
}>
export type WebInstallSource = Readonly<{
  distribution: WebDistribution
  load(signal: AbortSignal): Promise<Snapshot | null>
}>

const resources = application + '/Contents/Resources'
const archive = resources + '/BestWebService.snapshot'
const bridge = application + '/Contents/Frameworks/BestWebService.node'
export const webExecutable = application + '/Contents/Helpers/BestWebService'
const hash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)

export function webDistribution(approved: WebDistribution | null) {
  check(approved && !('readerTeam' in approved))
  const pins = Object.freeze({ ...approved })
  check(
    pins.programId === 'com.best.desktop.web-service' &&
      pins.programVersion === '1.0.0' &&
      [pins.hostTeam, pins.webTeam].every((v) => typeof v === 'string' && /^[A-Z0-9]{10}$/.test(v)) &&
      [pins.sourceId, pins.policyRevision].every((v) => typeof v === 'string' && /^[0-9A-Za-z._-]{1,128}$/.test(v)) &&
      typeof pins.packageVersion === 'string' &&
      /^[0-9A-Za-z.+-]{1,128}$/.test(pins.packageVersion) &&
      [pins.programSha256, pins.archiveSha256, pins.bridgeSha256, pins.pageSha256].every(hash) &&
      typeof pins.publicKey === 'string' &&
      /^[A-Za-z0-9+/]{59}=$/.test(pins.publicKey),
  )
  const der = Buffer.from(pins.publicKey, 'base64')
  const key = createPublicKey({ key: der, type: 'spki', format: 'der' })
  check(
    key.asymmetricKeyType === 'ed25519' &&
      der.toString('base64') === pins.publicKey &&
      key.export({ type: 'spki', format: 'der' }).equals(der),
  )
  return { pins, key }
}

export async function verifyWeb(snapshot: Snapshot, policy: ReturnType<typeof webDistribution>) {
  const { pins, key } = policy
  const body = encodeSnapshot(snapshot)
  try {
    const archiveSha256 = digest(body)
    check(archiveSha256 === pins.archiveSha256)
    const copy = decodeSnapshot(body)
    try {
      check(copy.assets.length === 0 && copy.releaseProof.length === 64 && digest(copy.program) === pins.programSha256)
      const payload = encodeSnapshot({ ...copy, releaseProof: Uint8Array.of(0) })
      try {
        const message = Buffer.from(
          JSON.stringify([
            'Best.web.v1',
            pins.sourceId,
            pins.policyRevision,
            pins.webTeam,
            pins.programId,
            pins.programVersion,
            'darwin-arm64',
            'services/app',
            '/',
            pins.pageSha256,
            digest(payload),
          ]),
        )
        check(verify(null, message, key, copy.releaseProof))
      } finally {
        payload.fill(0)
      }
      const definition = await inspectLocalWeb(copy.manifest)
      check(definition.packageVersion === pins.packageVersion)
      return { archiveSha256, definition, byteLength: copy.program.length }
    } finally {
      clearSnapshot(copy)
    }
  } finally {
    body.fill(0)
  }
}

type Inspection = Readonly<{
  verify(hostTeam: string, webTeam: string): boolean
  accept(pid: number, webTeam: string): boolean
  idle(): boolean
}>
type File = typeof webExecutable | typeof bridge | typeof archive
const noFollowAny = 0x20000000 // Darwin O_NOFOLLOW_ANY
const identity = (info: BigIntStats) => [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':')

export function webHost() {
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

// The only readable inputs are the three fixed, signed resources. No user
// paths or launch options are accepted. Check ACLs again in the native bridge.
function protectedFile(path: File) {
  let prefix = ''
  let volume: bigint | undefined
  for (const component of path.slice(1).split('/')) {
    prefix += '/' + component
    const info = lstatSync(prefix, { bigint: true })
    volume ??= info.dev
    check(
      info.dev === volume &&
        info.uid === 0n &&
        !(info.mode & 0o6022n) &&
        (prefix === path ? info.isFile() && info.nlink === 1n : info.isDirectory()),
    )
    try {
      accessSync(prefix, constants.W_OK)
    } catch (error) {
      check((error as NodeJS.ErrnoException).code === 'EACCES')
      if (prefix === path) {
        check(path !== archive || !(info.mode & 0o111n))
        return identity(info)
      }
      continue
    }
    check(false)
  }
  throw new Error('本机服务不可用')
}

function pinFile(path: File, expected: string) {
  const tag = protectedFile(path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollowAny)
  let bytes: Buffer | undefined
  try {
    const initial = fstatSync(fd, { bigint: true })
    check(
      identity(initial) === tag &&
        initial.size >= 32n &&
        initial.size <= BigInt(path === archive ? maxArchive : 32 * 1024 * 1024),
    )
    bytes = Buffer.alloc(Number(initial.size))
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, Math.min(65536, bytes.length - offset), offset)
      check(n > 0)
      offset += n
    }
    const current = () =>
      identity(fstatSync(fd, { bigint: true })) === tag && identity(lstatSync(path, { bigint: true })) === tag
    check(current() && digest(bytes) === expected)
    if (path === webExecutable) checkMachO(bytes)
    if (path === bridge)
      check(bytes.readUInt32LE(0) === 0xfeedfacf && bytes.readUInt32LE(4) === 0x100000c && bytes.readUInt32LE(12) === 8)
    if (path !== archive) {
      bytes.fill(0)
      bytes = Buffer.alloc(0)
    }
    return { current, bytes, close: () => closeSync(fd) }
  } catch (error) {
    bytes?.fill(0)
    closeSync(fd)
    throw error
  }
}

// Electron virtualizes the ASAR root on node:fs. The fixed built-in exposes
// only the real on-disk host image to this Main verifier.
function physicalHost() {
  const fs = createRequire(process.execPath)('node:original-fs') as typeof import('node:fs')
  const paths = [application + '/Contents/MacOS', process.execPath, resources, resources + '/app.asar']
  const tags = paths.map((path, index) => {
    const info = fs.lstatSync(path, { bigint: true })
    check(
      info.uid === 0n &&
        !(info.mode & 0o6022n) &&
        (index % 2 === 0 ? info.isDirectory() : info.isFile() && info.nlink === 1n),
    )
    try {
      fs.accessSync(path, constants.W_OK)
    } catch (error) {
      check((error as NodeJS.ErrnoException).code === 'EACCES')
      return identity(info)
    }
    throw new Error('本机服务不可用')
  })
  return () => paths.every((path, i) => identity(fs.lstatSync(path, { bigint: true })) === tags[i])
}

let loaded: { bridge: Inspection; digest: string } | undefined
export function openWebInspector(pins: WebDistribution) {
  check(webHost())
  const hostCurrent = physicalHost()
  const module = pinFile(bridge, pins.bridgeSha256)
  let program: ReturnType<typeof pinFile> | undefined
  try {
    const load = createRequire(process.execPath)
    if (!loaded) {
      check(!Object.hasOwn(load.cache, bridge))
      const native = load(bridge) as Inspection
      check(
        Object.isFrozen(native) &&
          load.cache[bridge]?.filename === bridge &&
          load.cache[bridge]?.exports === native &&
          module.current(),
      )
      loaded = { bridge: native, digest: pins.bridgeSha256 }
    }
    check(loaded.digest === pins.bridgeSha256)
    const native = loaded.bridge
    const image = pinFile(webExecutable, pins.programSha256)
    program = image
    const current = () =>
      webHost() && hostCurrent() && module.current() && image.current() && load.cache[bridge]?.exports === native
    function validate() {
      accessSync('/usr/bin/sandbox-exec', constants.X_OK)
      protectedFile(bridge)
      protectedFile(webExecutable)
      check(current() && native.verify(pins.hostTeam, pins.webTeam) === true && current())
    }
    validate()
    return {
      current,
      validate,
      accept: (pid: number) => current() && native.accept(pid, pins.webTeam) === true && current(),
      idle: () => current() && native.idle() === true,
      close() {
        try {
          image.close()
        } finally {
          module.close()
        }
      },
    }
  } catch (error) {
    try {
      program?.close()
    } finally {
      module.close()
    }
    throw error
  }
}

export function createWebInstallSource(approved: WebDistribution | null): WebInstallSource | null {
  try {
    const policy = webDistribution(approved)
    let loading = false
    let failed = false
    async function load(signal: AbortSignal): Promise<Snapshot | null> {
      if (failed || loading || signal.aborted) return null
      loading = true
      let snapshot: Snapshot | undefined
      try {
        check(webHost())
        const file = pinFile(archive, policy.pins.archiveSha256)
        try {
          snapshot = decodeSnapshot(file.bytes)
          file.bytes.fill(0)
          await verifyWeb(snapshot, policy)
          check(file.current() && webHost() && !signal.aborted)
        } finally {
          file.bytes.fill(0)
          try {
            file.close()
          } catch {
            failed = true
          }
        }
        check(!failed && !signal.aborted && !snapshot.assets.length)
        return Object.freeze({
          manifest: new Uint8Array(snapshot.manifest),
          program: new Uint8Array(snapshot.program),
          releaseProof: new Uint8Array(snapshot.releaseProof),
          assets: Object.freeze([]),
        })
      } catch {
        return null
      } finally {
        if (snapshot) clearSnapshot(snapshot)
        loading = false
      }
    }
    return Object.freeze({ distribution: policy.pins, load })
  } catch {
    return null
  }
}
