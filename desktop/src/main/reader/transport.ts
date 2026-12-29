import type { Writable } from 'node:stream'

// A write callback alone does not mean the stream is ready for more input.
export function write(stream: Writable, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let flushed = false
    let writable = false
    const finish = (failed: boolean) => {
      if (!failed && !(flushed && writable)) return
      signal.removeEventListener('abort', abort)
      stream.off('drain', drained)
      stream.off('close', abort)
      if (failed) reject(new Error('Reader channel closed'))
      else resolve()
    }
    const abort = () => finish(true)
    const drained = () => {
      writable = true
      finish(false)
    }
    if (signal.aborted || !stream.writable) return abort()
    signal.addEventListener('abort', abort, { once: true })
    stream.once('close', abort)
    stream.once('drain', drained)
    try {
      if (
        stream.write(bytes, (error) => {
          flushed = true
          finish(!!error)
        })
      )
        drained()
    } catch {
      abort()
    }
  })
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
