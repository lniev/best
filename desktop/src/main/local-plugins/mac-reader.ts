import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { app, dialog } from 'electron'
import { localOrigin } from '../config'
import type { ReaderInstance, Stop } from '../reader'
import type { LocalImage, ReaderContext } from './installations'
import type { LocalBinding, NativeAction, NativeComparison, NativeWorkspace } from './native'
import { blocked, closed, confirm, verified } from './task-result'
import {
  application,
  distribution,
  executable,
  openInspector,
  programId,
  programVersion,
  requireReader,
  verifyArchive,
  type ReaderDistribution,
} from './reader-release'

export type { ReaderDistribution } from './reader-release'
export type ReaderComparison = Pick<
  NativeComparison,
  'grant' | 'approve' | 'launch' | 'accepts' | 'discard' | 'release'
>
export type ReaderService = Pick<NativeWorkspace, 'custody' | 'verify' | 'recover' | 'close'> & {
  comparison(action: NativeAction, context: ReaderContext): ReaderComparison | null
}

const profile =
  '(version 1)\n(deny default)\n(allow process-exec (literal (param "TOOL")))\n(allow file-read-data (literal "/"))\n(allow file-read* file-map-executable (literal (param "TOOL")))'
const limits = Object.freeze({
  readyMs: 2000,
  idleMs: 120000,
  runMs: 15000,
  stopMs: 300,
  inputBytes: 8388608,
  outputBytes: 1048576,
  diagnosticBytes: 8192,
  spans: 4096,
})
type Pin = Awaited<ReturnType<typeof verifyArchive>> & {
  signal: AbortSignal
  image?: LocalImage
  inUse: boolean
}

// The launcher still owns a rejected transfer. The B2 supervisor installs
// its own handlers synchronously on success and alone stops accepted work.
function observe(child: ChildProcessWithoutNullStreams) {
  let exit: [number | null, NodeJS.Signals | null] | undefined
  const onError = () => {}
  for (const port of [child, child.stdin, child.stdout, child.stderr]) port.on('error', onError)
  child.once('exit', (code, signal) => {
    exit = [code, signal]
  })
  const proof = Promise.all([
    new Promise<Stop>((resolve) =>
      child.once('close', (code, signal) => {
        resolve(exit && exit[0] === code && exit[1] === signal && (code !== null || signal !== null) ? closed : blocked)
      }),
    ),
    ...[child.stdin, child.stdout, child.stderr].map(
      (port) => new Promise<void>((resolve) => port.once('close', resolve)),
    ),
  ]).then(([result]) => result)
  return {
    proof,
    refuse() {
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      if (!exit && child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      return proof
    },
  }
}

function foreground(action: NativeAction) {
  return verified(() => {
    const { frame, owner, signal } = action
    const wc = owner.webContents
    return (
      !signal.aborted &&
      !owner.isDestroyed() &&
      owner.isVisible() &&
      owner.isFocused() &&
      !wc.isDestroyed() &&
      !wc.isLoadingMainFrame() &&
      frame === wc.mainFrame &&
      !frame.isDestroyed() &&
      !frame.detached &&
      frame.parent === null &&
      frame.origin === localOrigin &&
      frame.url.split('#', 1)[0] === localOrigin + '/' &&
      !frame.url.startsWith(localOrigin + '/#/login')
    )
  })
}

const issued = new WeakSet<NativeAction>()
let unsafe = false

export function openMacReader(
  binding: LocalBinding,
  deviceScope: string,
  release: ReaderDistribution | null,
): ReaderService | null {
  if (
    !release ||
    unsafe ||
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    process.type !== 'browser' ||
    !app.isPackaged ||
    !app.hasSingleInstanceLock() ||
    app.getAppPath() !== application + '/Contents/Resources/app.asar' ||
    !Object.isFrozen(binding) ||
    binding.signal.aborted ||
    !Number.isSafeInteger(binding.userId) ||
    binding.userId <= 0 ||
    ![binding.realm, binding.loginScope, deviceScope].every((tag) => /^[a-f0-9]{64}$/.test(tag))
  )
    return null
  try {
    const policy = distribution(release)
    const inspector = openInspector(policy.pins)
    return service(binding, deviceScope, policy, inspector)
  } catch {
    return null
  }
}

function service(
  binding: LocalBinding,
  device: string,
  policy: ReturnType<typeof distribution>,
  inspector: ReturnType<typeof openInspector>,
): ReaderService {
  const { pins } = policy
  const handles = new Map<object, Pin>()
  const attempts = new Set<ReaderComparison>()
  const stop = new AbortController()
  const lifetime = AbortSignal.any([stop.signal, binding.signal])
  let closing: Promise<Stop> | undefined
  const current = () =>
    !unsafe && !lifetime.aborted && verified(() => app.hasSingleInstanceLock() && inspector.current())
  function fence() {
    unsafe = true
    stop.abort()
    return blocked
  }

  function comparison(action: NativeAction, context: ReaderContext): ReaderComparison | null {
    const { owner, item } = context
    if (
      !current() ||
      issued.has(action) ||
      !foreground(action) ||
      !Object.isFrozen(context) ||
      !Object.isFrozen(owner) ||
      !Object.isFrozen(item) ||
      owner.userId !== binding.userId ||
      owner.realm !== binding.realm ||
      owner.loginScope !== binding.loginScope ||
      owner.deviceScope !== device ||
      item.kind !== 'local-reader' ||
      item.state !== 'ready' ||
      !item.enabled ||
      item.sourceId !== pins.sourceId ||
      item.programVersion !== programVersion ||
      item.programId !== programId ||
      item.policyRevision !== pins.policyRevision ||
      item.programDigest !== pins.programSha256 ||
      item.pluginId !== 'document-compare' ||
      item.packageVersion !== pins.packageVersion
    )
      return null
    const cancelled = new AbortController()
    const signal = AbortSignal.any([lifetime, context.signal, owner.signal, cancelled.signal])
    let prompt: Promise<boolean> | undefined
    let approval: AbortSignal | undefined
    let launched = false
    let attested = false
    let accepted = false
    let processProof: ReturnType<typeof observe> | undefined
    let instance: ReaderInstance | undefined
    let posting: Promise<Stop> | undefined
    let reclaimed: Promise<Stop> | undefined
    let releasing: Promise<Stop> | undefined
    let pin: Pin | undefined
    const active = () => current() && !signal.aborted
    const grant = Object.freeze({ signal, current: active })
    async function ask(pending: AbortSignal) {
      const intent = AbortSignal.any([signal, pending, action.signal])
      try {
        if (intent.aborted || !active() || !foreground(action)) return false
        inspector.check()
        if (!inspector.idle() || intent.aborted || !foreground(action)) return false
        const answer = await dialog.showMessageBox(action.owner, {
          type: 'question',
          message: '允许启动本机文档对比？',
          detail:
            '来源 ' +
            pins.sourceId +
            '，程序 ' +
            programVersion +
            '，安装版本 ' +
            item.packageVersion +
            '。仅比较你稍后依次选取的两份只读文档，不连接网络。可在本机任务中停止。',
          buttons: ['取消', '允许本次启动'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          signal: intent,
        })
        if (answer.response !== 1 || intent.aborted || !active() || !foreground(action)) return false
        approval = intent
        return true
      } catch {
        return false
      }
    }

    function reclaim(refused: boolean) {
      return (reclaimed ??= confirm(async () => {
        if (processProof) {
          const proof = await (refused ? processProof.refuse() : processProof.proof)
          if (proof.state !== 'closed' || !inspector.idle()) return blocked
        }
        if (pin) pin.inUse = false
        // NativeAction identifies a T11 panel. Each later claimed action on
        // that panel still creates a new comparison and a fresh native prompt.
        issued.delete(action)
        return closed
      }, 200).then((proof) => (proof.state === 'closed' ? closed : fence())))
    }

    function launch(image: LocalImage): ReaderInstance {
      requireReader(approval && !approval.aborted && !launched && active() && foreground(action))
      launched = true
      const record = handles.get(image.handle)
      requireReader(
        record &&
          record.image === image &&
          !record.inUse &&
          !record.signal.aborted &&
          record.signal === owner.signal &&
          record.definition.bundleDigest === item.bundleDigest &&
          record.definition.pluginId === item.pluginId &&
          record.definition.packageVersion === item.packageVersion,
      )
      inspector.check()
      requireReader(inspector.idle() && !approval.aborted && active() && foreground(action))
      record.inUse = true
      pin = record
      try {
        const child = spawn('/usr/bin/sandbox-exec', ['-D', 'TOOL=' + executable, '-p', profile, executable], {
          cwd: application + '/Contents/Helpers',
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { LANG: 'C', __CF_USER_TEXT_ENCODING: '0x0:0:0', NODE_V8_COVERAGE: '' },
        })
        try {
          processProof = observe(child)
        } catch {
          fence()
          if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          throw new Error('本机进程不可用')
        }
        requireReader(child.pid && inspector.accept(child.pid) && !approval.aborted && active() && foreground(action))
        attested = true
        instance = Object.freeze({
          child,
          version: programVersion,
          limits,
          signal,
          current: () => attested && active() && handles.get(image.handle) === record,
          cleanup: () => reclaim(false),
        })
        return instance
      } catch {
        void reclaim(true)
        throw new Error('本机对比启动失败')
      }
    }

    const comparison: ReaderComparison = Object.freeze({
      grant,
      approve(pending: AbortSignal) {
        if (prompt || launched || !active()) return Promise.resolve(false)
        return (prompt = Promise.resolve().then(() => ask(pending)))
      },
      launch,
      accepts(candidate: ReaderInstance) {
        if (
          accepted ||
          !attested ||
          !approval ||
          approval.aborted ||
          !active() ||
          candidate !== instance ||
          !foreground(action)
        )
          return false
        accepted = true
        return true
      },
      discard() {
        cancelled.abort()
        return (posting ??= confirm(async () => {
          await prompt
          return reclaim(true)
        }, 1200).then((proof) => (proof.state === 'closed' ? closed : fence())))
      },
      release() {
        cancelled.abort()
        return (releasing ??= (async () => {
          // Never bypass B2's exit proof after a successful transfer.
          const proof = await (reclaimed ?? posting ?? (accepted ? Promise.resolve(blocked) : comparison.discard()))
          if (proof.state !== 'closed') return fence()
          attempts.delete(comparison)
          return closed
        })())
      },
    })
    if (!active()) return null
    issued.add(action)
    attempts.add(comparison)
    return comparison
  }

  return {
    custody: {
      async pin(snapshot, signal) {
        if (!current() || signal.aborted) return null
        try {
          inspector.check()
          const data = await verifyArchive(snapshot, policy)
          if (!current() || signal.aborted) return null
          const handle = Object.freeze({})
          handles.set(handle, { ...data, signal, inUse: false })
          return {
            image: Object.freeze({
              entry: 'services/reader',
              handle,
              sha256: pins.programSha256,
              byteLength: data.byteLength,
            }),
            digest: data.archive,
          }
        } catch {
          return null
        }
      },
      async release(handle) {
        const pin = handles.get(handle)
        if (!pin || pin.inUse) return fence().state
        handles.delete(handle)
        return 'closed'
      },
    },
    async verify(definition, image, signal) {
      const pin = handles.get(image.handle)
      if (
        !pin ||
        !current() ||
        signal.aborted ||
        pin.signal !== signal ||
        !Object.isFrozen(image) ||
        image.entry !== 'services/reader' ||
        image.sha256 !== pins.programSha256 ||
        image.byteLength !== pin.byteLength ||
        (pin.image && pin.image !== image) ||
        !Object.entries(pin.definition).every(([key, value]) => definition[key as keyof typeof definition] === value)
      )
        return null
      pin.image = image
      return Object.freeze({
        image,
        sourceId: pins.sourceId,
        programId,
        programVersion,
        policyRevision: pins.policyRevision,
        bundleDigest: definition.bundleDigest,
        current: () => current() && !signal.aborted && handles.get(image.handle) === pin,
      })
    },
    async recover() {
      return current() && !attempts.size && verified(() => inspector.idle()) ? 'closed' : fence().state
    },
    comparison,
    close() {
      stop.abort()
      return (closing ??= (async () => {
        const proofs = await Promise.all([...attempts].map((c) => c.release()))
        if (unsafe || proofs.some((p) => p.state !== 'closed') || handles.size || !verified(() => inspector.idle()))
          return fence()
        try {
          inspector.close()
          return closed
        } catch {
          return fence()
        }
      })())
    },
  }
}
