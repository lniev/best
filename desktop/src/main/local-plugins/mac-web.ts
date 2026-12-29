import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { dirname } from 'node:path'
import type { Stop } from '../reader'
import { deferred } from '../reader/transport'
import type { LocalBinding } from './native'
import { blocked, closed, confirm, verified } from './task-result'
import type { WebImage, WebSupport } from './web-install'
import type { WebContext, WebLaunch } from './web-service'
import { openWebInspector, verifyWeb, webDistribution, webExecutable, type WebDistribution } from './web-release'

export { createWebInstallSource, type WebDistribution, type WebInstallSource } from './web-release'
export type WebApproval = Pick<WebLaunch, 'signal' | 'current' | 'approve' | 'release'>
export type WebPrograms = Pick<WebSupport, 'custody' | 'verify' | 'recover'> & {
  claim(
    context: WebContext,
    access: Readonly<{ image: WebImage; pageSha256: string }>,
    approval: WebApproval,
  ): WebLaunch | null
  close(): Promise<Stop>
}

const profile =
  '(version 1)\n(deny default)\n(allow process-exec (literal (param "TOOL")))\n(allow file-read-data (literal "/"))\n(allow file-read* file-map-executable (literal (param "TOOL")))'
const used = new WeakSet<WebApproval>()
let unsafe = false

type Pin = Awaited<ReturnType<typeof verifyWeb>> & {
  signal: AbortSignal
  image?: WebImage
  occupied: boolean
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('本机服务不可用')
}

// Install listeners before the synchronous native identity check. Even an
// early child exit or refused handoff must produce complete cleanup evidence.
function watch(child: ChildProcessWithoutNullStreams) {
  let exit: [number | null, NodeJS.Signals | null] | undefined
  let failed = false
  const error = () => {
    failed = true
  }
  for (const port of [child, child.stdin, child.stdout, child.stderr]) port.on('error', error)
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
    child,
    current: () =>
      !failed &&
      !exit &&
      child.exitCode === null &&
      child.signalCode === null &&
      !child.stdin.destroyed &&
      !child.stdout.destroyed &&
      !child.stderr.destroyed,
    stop(transferred: boolean) {
      if (!transferred) {
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
        if (!exit && child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      return proof
    },
  }
}

export function openMacWeb(
  binding: LocalBinding,
  deviceScope: string,
  approved: WebDistribution | null,
): WebPrograms | null {
  try {
    if (
      unsafe ||
      !approved ||
      !Object.isFrozen(binding) ||
      binding.signal.aborted ||
      !Number.isSafeInteger(binding.userId) ||
      binding.userId <= 0 ||
      ![binding.realm, binding.loginScope, deviceScope].every(
        (tag) => typeof tag === 'string' && /^[a-f0-9]{64}$/.test(tag),
      )
    )
      return null
    const policy = webDistribution(approved)
    const inspector = openWebInspector(policy.pins)
    return programs(binding, deviceScope, policy, inspector)
  } catch {
    return null
  }
}

function programs(
  binding: LocalBinding,
  deviceScope: string,
  policy: ReturnType<typeof webDistribution>,
  inspector: ReturnType<typeof openWebInspector>,
): WebPrograms {
  const { pins } = policy
  const handles = new Map<object, Pin>()
  const claims = new Set<WebLaunch>()
  const stop = new AbortController()
  const lifetime = AbortSignal.any([stop.signal, binding.signal])
  let closing: Promise<Stop> | undefined
  const live = () => !unsafe && !lifetime.aborted && verified(inspector.current)
  function fence() {
    unsafe = true
    stop.abort()
    return blocked
  }
  function matches(item: WebContext['item']) {
    return (
      item.kind === 'local-web' &&
      item.sourceId === pins.sourceId &&
      item.policyRevision === pins.policyRevision &&
      item.programId === pins.programId &&
      item.programVersion === pins.programVersion &&
      item.programDigest === pins.programSha256 &&
      item.packageVersion === pins.packageVersion
    )
  }

  const claim: WebPrograms['claim'] = (context, access, approval) => {
    if (!live() || !access || !approval || used.has(approval)) return null
    const { owner, item } = context
    const { image, pageSha256 } = access
    const pin = handles.get(image.handle)
    if (
      !pin ||
      pin.occupied ||
      !Object.isFrozen(context) ||
      !Object.isFrozen(owner) ||
      !Object.isFrozen(item) ||
      !matches(item) ||
      item.state !== 'ready' ||
      !item.enabled ||
      pin.image !== image ||
      pin.signal !== owner.signal ||
      owner.userId !== binding.userId ||
      owner.deviceScope !== deviceScope ||
      owner.realm !== binding.realm ||
      owner.loginScope !== binding.loginScope ||
      item.bundleDigest !== pin.definition.bundleDigest ||
      item.pluginId !== pin.definition.pluginId ||
      pageSha256 !== pins.pageSha256 ||
      typeof approval.release !== 'function' ||
      typeof approval.approve !== 'function' ||
      !(approval.signal instanceof AbortSignal)
    )
      return null

    const held = pin
    const end = new AbortController()
    const signal = AbortSignal.any([lifetime, context.signal, owner.signal, approval.signal, end.signal])
    let stage: 'new' | 'asking' | 'approved' | 'starting' | 'offered' | 'transferred' | 'denied' = 'new'
    let prompt: Promise<boolean> | undefined
    let decision: AbortSignal | undefined
    let observed: ReturnType<typeof watch> | undefined
    let accepting = false
    let releasing: Promise<Stop> | undefined
    const current = () =>
      !signal.aborted &&
      !decision?.aborted &&
      stage !== 'denied' &&
      live() &&
      handles.get(image.handle) === pin &&
      verified(() => approval.current()) &&
      !signal.aborted &&
      (!observed || observed.current())
    if (signal.aborted) return null
    used.add(approval)
    pin.occupied = true

    async function ask(pending: AbortSignal) {
      decision = AbortSignal.any([signal, pending])
      try {
        if (!current() || decision.aborted) return false
        inspector.validate()
        if (
          decision.aborted ||
          !current() ||
          (await approval.approve(decision)) !== true ||
          decision.aborted ||
          !current()
        )
          return false
        inspector.validate()
        if (decision.aborted || !current()) return false
        stage = 'approved'
        return true
      } catch {
        return false
      } finally {
        if (stage !== 'approved') stage = 'denied'
      }
    }

    function launch() {
      check(stage === 'approved')
      stage = 'starting'
      try {
        check(current())
        const child = spawn('/usr/bin/sandbox-exec', ['-D', 'TOOL=' + webExecutable, '-p', profile, webExecutable], {
          shell: false,
          cwd: dirname(webExecutable),
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { LANG: 'C', __CF_USER_TEXT_ENCODING: '0x0:0:0', NODE_V8_COVERAGE: '' },
        })
        try {
          observed = watch(child)
        } catch {
          fence()
          if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          throw new Error()
        }
        check(child.pid && inspector.accept(child.pid) && current())
        stage = 'offered'
        return child
      } catch {
        stage = 'denied'
        void release()
        throw new Error('本机服务启动失败')
      }
    }

    function release() {
      if (releasing) return releasing
      const done = deferred<Stop>()
      releasing = done.promise
      end.abort()
      void confirm(async () => {
        // A synchronous revocation can occur inside launch or accepts.
        await Promise.resolve()
        const proofs = await Promise.allSettled([
          observed?.stop(stage === 'transferred') ?? closed,
          approval.release(),
          prompt?.then(() => closed) ?? closed,
        ])
        return proofs.every((p) => p.status === 'fulfilled' && p.value.state === 'closed') ? closed : blocked
      }, 2400).then((proof) => {
        if (proof.state !== 'closed') return done.resolve(fence())
        held.occupied = false
        claims.delete(grant)
        done.resolve(closed)
      })
      return releasing
    }

    const grant: WebLaunch = Object.freeze({
      signal,
      pageSha256,
      current,
      approve(pending: AbortSignal) {
        if (stage !== 'new' || signal.aborted) return Promise.resolve(false)
        stage = 'asking'
        return (prompt = Promise.resolve().then(() => ask(pending)))
      },
      launch,
      accepts(child: ChildProcessWithoutNullStreams) {
        if (accepting || stage !== 'offered' || !observed || observed.child !== child) return false
        accepting = true
        if (!current()) return false
        // No callback or await between this transition and L18 taking over.
        stage = 'transferred'
        return true
      },
      release,
    })
    claims.add(grant)
    return grant
  }

  return {
    custody: {
      async pin(snapshot, signal) {
        if (!live() || signal.aborted) return null
        try {
          inspector.validate()
          const part = await verifyWeb(snapshot, policy)
          if (!live() || signal.aborted) return null
          const handle = Object.freeze({})
          handles.set(handle, { ...part, signal, occupied: false })
          return {
            image: Object.freeze({
              entry: 'services/app',
              handle,
              byteLength: part.byteLength,
              sha256: pins.programSha256,
            }),
            digest: part.archiveSha256,
          }
        } catch {
          return null
        }
      },
      async release(handle) {
        const pin = handles.get(handle)
        if (!pin || pin.occupied || unsafe) return fence().state
        handles.delete(handle)
        return 'closed'
      },
    },
    async verify(definition, image, signal) {
      const pin = handles.get(image.handle)
      if (
        !live() ||
        !pin ||
        signal !== pin.signal ||
        signal.aborted ||
        !Object.isFrozen(image) ||
        image.entry !== 'services/app' ||
        image.sha256 !== pins.programSha256 ||
        image.byteLength !== pin.byteLength ||
        (pin.image && pin.image !== image) ||
        !Object.entries(pin.definition).every(([k, v]) => definition[k as keyof typeof definition] === v)
      )
        return null
      pin.image = image
      const current = () => live() && !signal.aborted && handles.get(image.handle) === pin
      return Object.freeze({
        kind: 'local-web' as const,
        image,
        bundleDigest: definition.bundleDigest,
        archiveSha256: pin.archiveSha256,
        pageSha256: pins.pageSha256,
        sourceId: pins.sourceId,
        programId: pins.programId,
        programVersion: pins.programVersion,
        policyRevision: pins.policyRevision,
        current,
        permits: (view: 'local', action: 'services.start' | 'pages.open', target: 'app') =>
          current() && view === 'local' && target === 'app' && (action === 'services.start' || action === 'pages.open'),
      })
    },
    async recover(item) {
      return live() && !claims.size && (!item || matches(item)) && verified(inspector.idle) ? 'closed' : fence().state
    },
    claim,
    close() {
      if (!closing) {
        const done = deferred<Stop>()
        closing = done.promise
        stop.abort()
        void Promise.all([...claims].map((grant) => grant.release())).then((proofs) => {
          if (unsafe || handles.size || proofs.some((p) => p.state !== 'closed') || !verified(inspector.idle))
            return done.resolve(fence())
          try {
            inspector.close()
            done.resolve(closed)
          } catch {
            done.resolve(fence())
          }
        })
      }
      return closing
    },
  }
}
