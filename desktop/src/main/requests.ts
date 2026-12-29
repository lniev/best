type Pending = {
  url: string
  method: string
  claimed: boolean
  controller: AbortController
}

// Electron's protocol.handle creates a new Request, without Chromium's request
// ID or abort signal. Pair each dispatch with its preceding onBeforeRequest,
// then keep the ID until the response stream ends, not just until headers arrive.
export class RendererRequests {
  private readonly pending = new Map<number, Pending>()

  begin({ id, url, method }: { id: number; url: string; method: string }, exclusive = false) {
    // Electron drops Chromium's request ID at the protocol boundary. Do not
    // guess which cancellation owns a proof-bearing POST when URLs collide.
    if (exclusive) {
      for (const pending of this.pending.values()) {
        if (pending.method === method && pending.url === url) return false
      }
    }
    this.pending.set(id, { url, method, claimed: false, controller: new AbortController() })
    return true
  }

  claim(request: Request) {
    for (const item of this.pending.values()) {
      if (!item.claimed && item.url === request.url && item.method === request.method) {
        item.claimed = true
        return AbortSignal.any([item.controller.signal, request.signal])
      }
    }
    // The originating fetch was already cancelled or did not pass the window guard.
    return AbortSignal.abort()
  }

  finish(id: number, cancel: boolean) {
    const item = this.pending.get(id)
    this.pending.delete(id)
    if (cancel) item?.controller.abort()
  }

  cancelAll() {
    for (const id of this.pending.keys()) this.finish(id, true)
  }
}
