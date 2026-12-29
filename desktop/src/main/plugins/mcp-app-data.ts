export type McpAppOwner = { userId: number; expire(): void }

type Session = Pick<Electron.Session, 'isPersistent' | 'closeAllConnections' | 'clearCache' | 'clearData'>

type Entry = {
  clear(): Promise<void>
}

const apps = new Map<number, Set<Entry>>()
const CLEAR_ERROR = '清理 MCP 应用数据失败，请稍后重试'
const DESTROY_TIMEOUT_MS = 5000

export function trackMcpAppData(owner: McpAppOwner, isolated: Session): () => void {
  const userId = owner.userId
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new RangeError('无效的用户ID')
  if (isolated.isPersistent()) throw new Error('禁止登记持久分区')

  let expireView: (() => void) | undefined = owner.expire
  let destroyed = false
  const gone = Promise.withResolvers<void>()
  let inFlight: Promise<void> | undefined

  const entry: Entry = {
    clear() {
      if (inFlight) return inFlight
      const run = Promise.resolve().then(async () => {
        if (!destroyed) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            expireView?.()
            await Promise.race([
              gone.promise,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(CLEAR_ERROR)), DESTROY_TIMEOUT_MS)
              }),
            ])
          } finally {
            if (timer !== undefined) clearTimeout(timer)
          }
          if (!destroyed) throw new Error(CLEAR_ERROR)
        }
        const results = await Promise.allSettled([
          Promise.resolve().then(() => isolated.closeAllConnections()),
          Promise.resolve().then(() => isolated.clearCache()),
          Promise.resolve().then(() => isolated.clearData()),
        ])
        if (results.some((result) => result.status === 'rejected')) throw new Error(CLEAR_ERROR)
        const set = apps.get(userId)
        set?.delete(entry)
        if (set?.size === 0) apps.delete(userId)
      })
      inFlight = run.catch(() => {
        inFlight = undefined
        throw new Error(CLEAR_ERROR)
      })
      return inFlight
    },
  }

  let set = apps.get(userId)
  if (!set) apps.set(userId, (set = new Set()))
  set.add(entry)

  return () => {
    if (destroyed) return
    destroyed = true
    expireView = undefined
    gone.resolve()
    if (!inFlight) void entry.clear().catch(() => {})
  }
}

export function mcpAppDataCount(userId: number): number {
  return apps.get(userId)?.size ?? 0
}

export async function clearMcpAppData(userId: number): Promise<void> {
  const set = apps.get(userId)
  if (!set || set.size === 0) return
  const entries = [...set]
  const results = await Promise.allSettled(entries.map((entry) => entry.clear()))
  if (results.some((result) => result.status === 'rejected')) {
    throw new Error(CLEAR_ERROR)
  }
}
