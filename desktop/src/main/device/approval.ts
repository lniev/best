import type { LocalApprovalHooks } from '../mcp'
import { check, uuid } from './channel'

type Phase = 'invoke' | 'release'

// State is scoped to one pre-bound turn and call. No approval ID, decision,
// arguments or output is part of any status message.
export class LocalHandshake implements LocalApprovalHooks {
  private phase: Phase = 'invoke'
  private state: 'start' | 'waiting' | 'reviewed' | 'checking' | 'released' = 'start'
  private pending?: { signal: AbortSignal; resolve: () => void }
  constructor(
    private readonly callId: string,
    private challenge: string,
    private readonly notify: (message: unknown[]) => void,
  ) {}
  waiting(phase: Phase, active: boolean) {
    check(phase === this.phase && this.state === (active ? 'start' : 'waiting'))
    this.state = active ? 'waiting' : 'reviewed'
    this.notify([this.callId, this.challenge, phase, active ? 'wait' : 'resume', Date.now()])
  }
  async approved(phase: Phase, signal: AbortSignal) {
    check(this.state === 'reviewed' && phase === this.phase && !signal.aborted)
    this.state = 'checking'
    let expiresAt = 0
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.pending = undefined
        reject(new Error('cancelled'))
      }
      signal.addEventListener('abort', cancel, { once: true })
      this.pending = {
        signal,
        resolve: () => {
          signal.removeEventListener('abort', cancel)
          expiresAt = this.until
          resolve()
        },
      }
      this.notify([this.callId, this.challenge, phase, 'approved', Date.now()])
    })
    check(!signal.aborted && Date.now() < expiresAt)
  }
  // Recheck at the final synchronous dispatch and release boundaries, even
  // if a native callback held the event loop after the ACK was received.
  current() {
    return (
      !(this.state === 'released' || (this.state === 'start' && this.phase === 'release')) ||
      Date.now() < this.until
    )
  }
  private until = 0
  confirm(data: unknown) {
    const pending = this.pending
    check(
      this.state === 'checking' &&
        pending &&
        !pending.signal.aborted &&
        Array.isArray(data) &&
        data.length === 5,
    )
    const [call, challenge, phase, next, expiresAt] = data
    check(
      call === this.callId &&
        challenge === this.challenge &&
        phase === this.phase &&
        uuid(next) &&
        next !== challenge &&
        Number.isSafeInteger(expiresAt) &&
        expiresAt > Date.now() &&
        expiresAt <= Date.now() + 12_000,
    )
    this.challenge = next
    this.until = expiresAt
    this.pending = undefined
    this.state = phase === 'invoke' ? 'start' : 'released'
    this.phase = 'release'
    pending.resolve()
  }
  reply(success: boolean) {
    check(!success || (this.state === 'released' && Date.now() < this.until))
    return this.challenge
  }
}
