import { PLUGIN_SDK_LIMITS } from '@best/contracts'

export type Span = Readonly<{ leftStart: number; leftEnd: number; rightStart: number; rightEnd: number }>
export type Evidence = Readonly<{ changed: boolean; spans: readonly Span[] }>
export type Reply =
  | { state: 'ok'; value: Evidence }
  | { state: 'failed'; cause: 'unsupported' | 'invalid' | 'limit' | 'internal' }
  | { state: 'stopped' }

function check(value: unknown): asserts value {
  if (!value) throw new Error('Invalid reader frame')
}

function integer(text: string) {
  check(/^(0|[1-9][0-9]*)$/.test(text))
  const n = Number(text)
  check(Number.isSafeInteger(n))
  return n
}

// Reject non-ASCII bytes before decoding. Keep at most one incomplete control line.
export class Lines {
  private pending = ''
  private received = 0

  constructor(private readonly budget: number) {}

  *push(chunk: Buffer) {
    check(Buffer.isBuffer(chunk) && chunk.length <= this.budget - this.received)
    this.received += chunk.length
    for (const byte of chunk) {
      if (byte === 10) {
        check(this.pending.length)
        const line = this.pending
        this.pending = ''
        yield line
      } else {
        check(byte >= 32 && byte <= 126 && this.pending.length < 256)
        this.pending += String.fromCharCode(byte)
      }
    }
  }

  boundary() {
    check(!this.pending)
  }
}

export type Boundary = (side: 0 | 1, offset: number) => boolean

// Compare intervening bytes as the ranges arrive. The reader cannot hide an
// edit in a gap, invent an edit on identical inputs or return arbitrary text.
export class Transcript {
  private seq = 0
  private completed = -1
  private total?: number
  private spans: Span[] = []
  private left = 0
  private right = 0
  private terminal = false

  constructor(
    private readonly instance: string,
    private readonly task: string,
    private readonly pair: readonly [Buffer, Buffer],
    private readonly boundary: Boundary,
    private readonly maxSpans: number,
  ) {}

  receive(
    line: string,
    cancelling: boolean,
  ): Reply | { state: 'progress'; completed: number; total: number } | undefined {
    const [kind, instance, task, seq, ...args] = line.split(' ')
    check(!this.terminal && instance === this.instance && task === this.task && seq === String(++this.seq))
    if (kind === 'PROGRESS') {
      check(args.length === 2)
      const [completed, total] = args.map(integer)
      check(
        total > 0 &&
          total <= PLUGIN_SDK_LIMITS.count &&
          completed <= total &&
          completed > this.completed &&
          (this.total === undefined || total === this.total),
      )
      this.completed = completed
      this.total = total
      return { state: 'progress', completed, total }
    }
    const [a, b] = this.pair
    if (kind === 'SPAN') {
      check(args.length === 4 && this.spans.length < this.maxSpans)
      const [leftStart, leftEnd, rightStart, rightEnd] = args.map(integer)
      check(
        this.left <= leftStart &&
          leftStart <= leftEnd &&
          leftEnd <= a.length &&
          this.right <= rightStart &&
          rightStart <= rightEnd &&
          rightEnd <= b.length,
      )
      check(
        this.boundary(0, leftStart) === true &&
          this.boundary(0, leftEnd) === true &&
          this.boundary(1, rightStart) === true &&
          this.boundary(1, rightEnd) === true,
      )
      check(a.subarray(this.left, leftStart).equals(b.subarray(this.right, rightStart)))
      check(!a.subarray(leftStart, leftEnd).equals(b.subarray(rightStart, rightEnd)))
      this.spans.push(Object.freeze({ leftStart, leftEnd, rightStart, rightEnd }))
      this.left = leftEnd
      this.right = rightEnd
      return
    }
    this.terminal = true
    if (kind === 'STOPPED') {
      check(cancelling && args.length === 0)
      return { state: 'stopped' }
    }
    check(args.length === 1)
    if (kind === 'ERROR') {
      const [cause] = args
      check(cause === 'unsupported' || cause === 'invalid' || cause === 'limit' || cause === 'internal')
      return { state: 'failed', cause }
    }
    check(
      kind === 'RESULT' &&
        integer(args[0]) === this.spans.length &&
        (this.total === undefined || this.completed === this.total),
    )
    const changed = this.spans.length > 0
    check(changed === !a.equals(b) && a.subarray(this.left).equals(b.subarray(this.right)))
    return { state: 'ok', value: Object.freeze({ changed, spans: Object.freeze(this.spans) }) }
  }
}
