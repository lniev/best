import type { AgentTurn } from '@best/agent-core'

export type AcpTurn = AgentTurn & {
  /** Aggregate count only. Thought content stays inside the adapter. */
  generatedUnits?(units: number): void
}
