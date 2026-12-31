import { createHash } from 'node:crypto'
import type { LocalAgentInfo } from '@best/contracts'
import type { HostAdapter } from '../agent/registry'
import { AgentError, AgentSignInRequired } from '../agent/errors'
import type { StoredModelCatalog } from '../storage/persistence'
import {
  AGENT_MODEL_CATALOG_PERSISTENCE_TTL_MS,
  EXPIRING_AGENT_MODEL_LISTING_TTL_MS,
  catalogRetryDelay,
  expiresAgentModelListing,
} from './catalog-policy'

type AgentId = LocalAgentInfo['id']
type Failure = { count: number; retryAt: number }
type Listing = { controller: AbortController; done: Promise<void> }
const maxBackground = 2

export function automaticModels(engine: HostAdapter) {
  return !!engine.info.autoListModels && !engine.requireModelConfirmation && !engine.info.customPath && engine.info.id !== 'acp'
}

function programKey(engine: HostAdapter) {
  return createHash('sha256')
    .update(JSON.stringify([engine.info.id, engine.executable, engine.fingerprint, automaticModels(engine)]))
    .digest('hex')
}

function inputStamp(engine: HostAdapter) {
  return engine.modelInputStamp?.() ?? programKey(engine)
}

// One process-local catalog per authenticated Best profile. Like Orca's
// AgentModelCatalogInputs, a change retires both a held answer and its in-flight reader.
export class ModelCatalogs {
  private readonly entries = new Map<AgentId, StoredModelCatalog>()
  private readonly stamps = new Map<AgentId, string>()
  private readonly retired = new Set<AgentId>()
  private readonly staleOnDisk = new Set<AgentId>()
  private readonly failures = new Map<AgentId, Failure>()
  private readonly pending = new Map<AgentId, Listing>()
  private readonly probes = new Map<AgentId, Map<string, Listing>>()
  private readonly unstableReads = new Map<AgentId, number>()
  private readonly queue = new Map<AgentId, () => Promise<void>>()
  private running = 0
  private stopped = false

  constructor(saved: StoredModelCatalog[] = []) {
    const now = Date.now()
    for (const entry of saved) {
      const { agentId: id, checkedAt, inputStamp } = entry
      if (!inputStamp || entry.models.length <= 1) {
        this.retired.add(id)
        continue
      }
      this.entries.set(id, entry)
      this.stamps.set(id, inputStamp)
      // Refresh pre-capability catalogs once, keeping their saved names visible.
      if (entry.models[0]?.name === '使用本机默认模型' || now < checkedAt || now - checkedAt >= AGENT_MODEL_CATALOG_PERSISTENCE_TTL_MS)
        this.staleOnDisk.add(id)
    }
  }

  // File I/O happens at the observation boundaries, never on chat deltas/snapshots.
  observe(engine: HostAdapter) {
    const id = engine.info.id
    const next = inputStamp(engine)
    const before = this.stamps.get(id)
    const entry = this.entries.get(id)
    const changed = (before !== undefined && before !== next) ||
      (!!entry && entry.program !== programKey(engine))
    if (changed) this.invalidate(id)
    this.stamps.set(id, next)
    return changed
  }

  // Do not resurrect an old account's model via a preference or conversation
  // while waiting for the new list. Explicit false distinguishes this from a cold start.
  needsVerification(id: AgentId) {
    return this.retired.has(id)
  }

  // Include the interval between invalidation and the background queue
  // starting the read. A failed check stays visible during retry backoff.
  rechecking(engine: HostAdapter) {
    const id = engine.info.id
    return !this.stopped && this.retired.has(id) && !!engine.models &&
      automaticModels(engine) && !this.failures.has(id)
  }

  private deadline(id: AgentId) {
    const failure = this.failures.get(id)
    if (failure) return failure.retryAt
    const entry = this.entries.get(id)
    if (!entry || this.staleOnDisk.has(id) || entry.checkedAt > Date.now()) return 0
    return expiresAgentModelListing(id) ? entry.checkedAt + EXPIRING_AGENT_MODEL_LISTING_TTL_MS : Infinity
  }

  nextRefresh(engines: HostAdapter[]) {
    let next = Infinity
    for (const engine of engines) {
      const id = engine.info.id
      if (!engine.models || !automaticModels(engine) || this.pending.has(id) || this.queue.has(id)) continue
      next = Math.min(next, this.deadline(id))
    }
    return next
  }

  lookup(engine: HostAdapter) {
    const record = this.entries.get(engine.info.id)
    if (!record || record.program !== programKey(engine)) return
    const due = this.deadline(record.agentId)
    return {
      models: record.models,
      modelsLoaded: true,
      ...(Number.isFinite(due) && { modelRefreshAfter: due }),
    }
  }

  persisted(available: (id: AgentId) => HostAdapter | undefined) {
    const records = [...this.entries.values()].filter(entry => {
      const engine = available(entry.agentId)
      return engine && automaticModels(engine) && engine.executable && engine.fingerprint &&
        entry.program === programKey(engine) && entry.models.length > 1 &&
        Buffer.byteLength(JSON.stringify(entry)) <= 64 * 1024
    })
    return records.length ? records : undefined
  }

  private due(engine: HostAdapter) {
    return this.deadline(engine.info.id) <= Date.now()
  }

  warm(engines: HostAdapter[], load: (id: AgentId) => Promise<void>) {
    if (this.stopped) return
    for (const engine of engines) {
      const id = engine.info.id
      if (engine.models && automaticModels(engine) && this.due(engine) && !this.pending.has(id))
        this.queue.set(id, () => load(id))
    }
    this.drain()
  }

  private drain() {
    while (!this.stopped && this.running < maxBackground && this.queue.size) {
      const [id, run] = this.queue.entries().next().value!
      this.queue.delete(id)
      this.running++
      // A failed or logged-out provider must never block startup or its peers.
      void run().catch(() => {}).finally(() => {
        this.running--
        this.drain()
      })
    }
  }

  async read(
    engine: HostAdapter,
    automatic: boolean,
    run: (signal: AbortSignal) => Promise<LocalAgentInfo['models'] | undefined>,
    changed: () => void,
  ) {
    const id = engine.info.id
    const current = this.pending.get(id)
    if (current) return current.done
    if (this.stopped || (automatic && !this.due(engine))) return
    this.queue.delete(id)
    const controller = new AbortController()
    const stillCurrent = () => {
      if (this.stopped || controller.signal.aborted) return false
      const retiredReads = this.unstableReads.get(id) ?? 0
      if (!this.observe(engine)) return true
      // Some CLIs rotate a credential while listing. Allow one immediate recheck,
      // then back off rather than continually respawning a self-updating program.
      this.unstableReads.set(id, retiredReads + 1)
      if (retiredReads > 0)
        this.failures.set(id, { count: retiredReads, retryAt: Date.now() + catalogRetryDelay(retiredReads) })
      changed()
      return false
    }
    const done = Promise.resolve().then(async () => {
      if (!stillCurrent()) return
      const models = await run(controller.signal)
      if (!models || !stillCurrent()) return
      // Independent listings are complete or failed. ACP may legitimately offer only its default.
      if (models.length <= 1 && (expiresAgentModelListing(id) || (this.entries.get(id)?.models.length ?? 0) > 1))
        throw new AgentError('模型列表暂时不完整，请稍后再试')
      this.entries.set(id, {
        agentId: id, program: programKey(engine), checkedAt: Date.now(),
        inputStamp: this.stamps.get(id), models,
      })
      this.retired.delete(id)
      this.unstableReads.delete(id)
      this.staleOnDisk.delete(id)
      this.failures.delete(id)
      changed()
    }).catch(error => {
      if (!stillCurrent()) return
      const unavailable = error instanceof AgentSignInRequired
      const count = unavailable ? 0 : (this.failures.get(id)?.count ?? 0) + 1
      const delay = catalogRetryDelay(Math.max(1, count))
      this.failures.set(id, { count, retryAt: Date.now() + delay })
      if (unavailable) {
        this.entries.delete(id)
        this.retired.add(id)
      }
      // Even a transient failure ends the checking state. A usable, unchanged
      // catalog still survives ordinary refresh failures as before.
      if (this.retired.has(id)) changed()
      throw error
    }).finally(() => {
      if (this.pending.get(id)?.controller === controller) this.pending.delete(id)
    })
    this.pending.set(id, { controller, done })
    return done
  }

  // Kimi exposes thinking levels on the active model only. Share the probe
  // across panes and never let a late result overwrite a newer full listing.
  async details(
    engine: HostAdapter,
    modelId: string,
    run: (signal: AbortSignal) => Promise<LocalAgentInfo['models'] | undefined>,
    changed: () => void,
  ) {
    const id = engine.info.id
    const listing = this.pending.get(id)
    if (listing) await listing.done
    const entry = this.entries.get(id)
    const current = entry?.models.find(row => row.id === modelId)
    if (!entry || !current || this.stopped || current.efforts !== undefined) return
    const requests = this.probes.get(id) ?? new Map<string, Listing>()
    while (requests.size >= maxBackground && !requests.has(modelId)) {
      await Promise.race([...requests.values()].map(item => item.done.catch(() => {})))
      if (this.stopped || this.entries.get(id) !== entry) return
    }
    const existing = requests.get(modelId)
    if (existing) return existing.done
    if (entry.models.find(row => row.id === modelId)?.efforts !== undefined) return
    const controller = new AbortController()
    const done = Promise.resolve().then(async () => {
      const models = await run(controller.signal)
      if (!models || this.stopped || controller.signal.aborted || this.entries.get(id) !== entry) return
      if (this.observe(engine)) {
        changed()
        return
      }
      const row = models.find(item => item.id === modelId)
      if (!row) throw new AgentError('该模型已不可用，请刷新模型列表')
      entry.models = entry.models.map(item => item.id === modelId
        ? { ...row, name: item.name, isDefault: item.isDefault, efforts: row.efforts ?? [] }
        : item)
      changed()
    }).finally(() => {
      if (requests.get(modelId)?.controller === controller) requests.delete(modelId)
    })
    requests.set(modelId, { controller, done })
    this.probes.set(id, requests)
    return done
  }

  invalidate(id: AgentId) {
    for (const probe of this.probes.get(id)?.values() ?? []) probe.controller.abort()
    this.probes.delete(id)
    this.entries.delete(id)
    this.retired.add(id)
    this.unstableReads.delete(id)
    this.stamps.delete(id)
    this.staleOnDisk.delete(id)
    this.failures.delete(id)
    this.queue.delete(id)
    this.pending.get(id)?.controller.abort()
    this.pending.delete(id)
  }

  stop() {
    this.stopped = true
    this.queue.clear()
    for (const request of this.pending.values()) request.controller.abort()
    this.pending.clear()
    for (const requests of this.probes.values()) for (const probe of requests.values()) probe.controller.abort()
    this.probes.clear()
  }
}
