import type { LocalStreamBatch, LocalStreamChange } from '@best/contracts'

const MAX_FRAMES = 256
const MAX_TEXT = 256 * 1024 // UTF-16 code units

// Text append frames follow Orca's from-offset logic
// (desktop/third-party/orca-LICENSE.txt and agent-session-text-append.ts).
type Frame = { revision: number; change: LocalStreamChange; text: number }

/** Keeps the newest contiguous incremental changes for stream readers; anything else
 *  forces the manager back to a full snapshot. */
export class StreamUpdates {
  private frames: Frame[] = []
  private retained = 0
  private last: number | undefined

  record(revision: number, change?: LocalStreamChange): void {
    if (!change) {
      this.frames = []
      this.retained = 0
      this.last = revision
      return
    }
    if (this.last === undefined || revision !== this.last + 1) {
      this.frames = []
      this.retained = 0
    }
    this.last = revision
    const text = 'event' in change ? change.event.text.length : 0
    // Detach from the live task so later appends cannot mutate buffered frames.
    const copy: LocalStreamChange =
      'event' in change
        ? {
            taskId: change.taskId,
            from: change.from,
            event: {
              ...change.event,
              ...(change.event.activity && { activity: { ...change.event.activity } }),
            },
          }
        : 'liveOutputRate' in change
          ? { taskId: change.taskId, liveOutputRate: { ...change.liveOutputRate } }
          : { taskId: change.taskId, usage: { ...change.usage } }
    this.frames.push({ revision, change: copy, text })
    this.retained += text
    while (
      this.frames.length > MAX_FRAMES ||
      (this.retained > MAX_TEXT && this.frames.length > 1)
    ) {
      const oldest = this.frames.shift()!
      this.retained -= oldest.text
    }
  }

  read(userId: number, baseRevision: number, revision: number): LocalStreamBatch | undefined {
    if (
      !Number.isInteger(revision) ||
      !Number.isInteger(baseRevision) ||
      baseRevision < 0 ||
      baseRevision > revision ||
      revision > (this.last ?? 0)
    )
      return undefined
    if (baseRevision === revision) {
      if (baseRevision !== this.last) return undefined
      return { userId, baseRevision, revision, changes: [] }
    }
    if (revision !== this.last) return undefined
    const count = revision - baseRevision
    if (count > this.frames.length) return undefined
    const slice = this.frames.slice(-count)
    if (slice[0].revision !== baseRevision + 1) return undefined
    return {
      userId,
      baseRevision,
      revision,
      changes: slice.map((x) => x.change),
    }
  }
}
