// Adapted from Orca 1.4.214 (MIT, desktop/third-party/orca-LICENSE.txt):
// shared/agent-session/options/model-catalog/agent-model-catalog-ownership.ts,
// main/native-chat/agent-model-catalog/{agent-model-catalog-hydration,agent-model-catalog-failures}.ts.
export const AGENT_MODEL_CATALOG_PERSISTENCE_TTL_MS = 6 * 60 * 60_000
export const EXPIRING_AGENT_MODEL_LISTING_TTL_MS = 15 * 60_000
const AGENT_MODEL_CATALOG_FAILURE_TTL_MS = 30_000
const AGENT_MODEL_CATALOG_MAX_FAILURE_TTL_MS = 15 * 60_000

export function expiresAgentModelListing(agent: string): boolean {
  return (
    agent === 'opencode' ||
    agent === 'opencode2' ||
    agent === 'claude' ||
    agent === 'codex' ||
    agent === 'pi'
  )
}

export function catalogRetryDelay(count: number): number {
  return Math.min(
    AGENT_MODEL_CATALOG_FAILURE_TTL_MS * 2 ** Math.min(count - 1, 10),
    AGENT_MODEL_CATALOG_MAX_FAILURE_TTL_MS
  )
}
