import type { LocalTask } from '@best/contracts'

// Skip blocked conversations so their reservations do not hold up other
// turns, including independent conversations in the same worktree.
export class Schedule {
  private timer?: NodeJS.Timeout
  clear() {
    clearTimeout(this.timer)
  }

  refresh(
    tasks: Iterable<LocalTask>,
    dispatch: (task: LocalTask) => void,
    available: (task: LocalTask) => boolean,
  ) {
    this.clear()
    const next = Array.from(tasks)
      .filter((t) => t.status === 'scheduled')
      .sort((a, b) => a.scheduledAt! - b.scheduledAt!)
      .find(available)
    if (next) this.timer = setTimeout(() => dispatch(next), Math.max(0, next.scheduledAt! - Date.now()))
  }
}
