import type { ReaderInstance, Stop } from '../reader'
import { bindReaderOwner, type OwnedJob, type ReaderIds } from '../reader/ownership'
import type { DiffCandidate, DiffLimits, DiffResultSession, TrustedDiff } from '../reader/projection'
import { bindPairSelection, type NativePair, type PairSelection } from '../reader/selection'
import type { LocalImage, ReaderContext } from './installations'
import { confirm, verified } from './task-result'

export type LocalIntent = Readonly<{
  context: ReaderContext
  view: object
  closed: AbortSignal
  pending(): boolean
  grant: Readonly<{ signal: AbortSignal; current(): boolean }>
  approve(signal: AbortSignal): Promise<boolean>
  launch(image: LocalImage): ReaderInstance
  accepts(instance: ReaderInstance): boolean
  discard(): Promise<Stop>
  pair(): NativePair | null
}>

type Run = {
  ids: ReaderIds
  context: ReaderContext
  image(): LocalImage | undefined
  limits: DiffLimits
  signal: AbortSignal
  current(): boolean
  session: DiffResultSession
  execution: AbortSignal
  accepted(job: OwnedJob<DiffCandidate>): void
  checkpoint(completed: number, total: number): Promise<void>
  block(): void
}

function requireLive(ok: unknown): asserts ok {
  if (!ok) throw new Error('Local comparison unavailable')
}

// The caller has already claimed this request. Before admission the view
// owns the action. After synchronous transfer only the task can stop the job.
export async function compare(
  run: Run,
  intent: LocalIntent,
): Promise<TrustedDiff | 'stopped' | 'failed' | 'interrupted'> {
  const { signal, context, limits, ids, current, session, execution, block } = run
  const pending = AbortSignal.any([signal, intent.closed, execution, AbortSignal.timeout(limits.ttlMs)])
  const allowed = () => !pending.aborted && verified(() => intent.pending()) && current() && !pending.aborted
  requireLive(allowed())
  let job: OwnedJob<DiffCandidate> | undefined
  const owner = bindReaderOwner(context.scope, {
    signal,
    // B3 checks this inside commit, after checking the instance. A synchronous
    // revoke/close inside either check must still prevent admission.
    current: () => (job ? current() : allowed()),
    cleanupMs: limits.cleanupMs,
    accepts: (instance) => instance.version === context.item.programVersion && intent.accepts(instance) === true,
  })
  requireLive(owner)
  let native: NativePair | null = null
  let selection: PairSelection<DiffCandidate> | undefined
  try {
    const attempt = owner.prepare(pending, () => intent.discard())
    requireLive(attempt && allowed())
    // B3 waits for discard even when an in-flight prompt does not return.
    const approved = await Promise.race([intent.approve(attempt.signal), attempt.closed.then(() => false)])
    requireLive(approved === true && !attempt.signal.aborted && allowed())
    const image = run.image()
    requireLive(image && allowed())
    requireLive(attempt.adopt(intent.launch(image)))
    requireLive((await attempt.ready) && allowed())
    native = intent.pair()
    requireLive(native && allowed())
    const { view } = intent
    selection = bindPairSelection(
      { context, view, closed: pending, authority: signal, owner, attempt },
      {
        current: (binding, action, request) =>
          binding.context === context &&
          binding.view === view &&
          (action === 'select' || (request?.taskId === ids.taskId && request.requestId === ids.requestId)) &&
          allowed(),
        block,
      },
      native,
      session.policy,
    )
    requireLive(selection)
    const picked = await selection.selectRead(view)
    requireLive(picked && allowed())
    const reservation = await selection.reserve(view, picked.ref, ids, pending)
    requireLive(reservation)
    // No asynchronous store or unconfirmed write here. Commit and publish the
    // in-memory receipt on one stack before allowing any observer to run.
    try {
      requireLive(reservation.current() && allowed())
      job = reservation.commit(ids)
    } catch {
      await reservation.rollback()
      throw new Error('Local admission unavailable')
    }
    run.accepted(job)
    requireLive(current() && !execution.aborted)
    const outcome = await job.execute({ signal: execution, checkpoint: run.checkpoint })
    const proof = await selection.closed
    requireLive(proof.state === 'closed' && current())
    if (outcome.state !== 'ok') return outcome.state
    requireLive(!execution.aborted)
    return await session.commit(outcome.value, proof, execution)
  } finally {
    // Drain also covers a failed adopt, reservation or dispatch. Only the
    // unbound native pair remains the caller's responsibility.
    const draining = owner.drain('fault')
    selection?.detach()
    const input = selection ? selection.closed : native && confirm(() => native!.release(), limits.cleanupMs)
    const [reader, files] = await Promise.all([draining, input])
    if (reader.state !== 'closed' || (files && files.state !== 'closed')) block()
  }
}
