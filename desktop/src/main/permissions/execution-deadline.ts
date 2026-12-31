// Only active execution consumes the turn budget. Approval requests keep their
// own expiry, and cancellation/revocation still use independent abort signals.
export class ExecutionDeadline {
  private readonly controller = new AbortController()
  readonly signal = this.controller.signal
  private timer?: NodeJS.Timeout
  private startedAt = 0
  private disposed = false

  constructor(private remaining: number) {
    this.setWaiting(false)
  }

  setWaiting(waiting: boolean) {
    if (this.disposed || this.signal.aborted) return
    if (waiting) {
      if (!this.timer) return
      clearTimeout(this.timer)
      this.timer = undefined
      this.remaining -= performance.now() - this.startedAt
      if (this.remaining <= 0) this.expire()
    } else if (!this.timer) {
      this.startedAt = performance.now()
      this.timer = setTimeout(() => this.expire(), Math.ceil(this.remaining))
      this.timer.unref()
    }
  }

  private expire() {
    this.controller.abort(new DOMException('任务执行时间已到', 'TimeoutError'))
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
