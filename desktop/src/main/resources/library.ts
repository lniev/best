import { loadChoice, saveChoice, defaultRoot, oldRoot, ownerOf } from './paths'
import { openResources } from './store'
import { copyWorkspace } from './migration'
import type { ResourceReply, ResourceRequest } from '@best/contracts'

type Store = ReturnType<typeof openResources>

export function createLibrary(documents: string, profile: string, scope: string, notify: () => void) {
  let store: Store | undefined
  let currentRoot = ''
  let previous: string | undefined
  let closed = false
  const abort = new AbortController()
  let tail: Promise<unknown> = Promise.resolve()

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn)
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const assertOpen = (): void => {
    if (closed || abort.signal.aborted) throw new Error('工作区已关闭，请重新登录后再试')
  }

  const location = (): ResourceReply => ({
    op: 'location',
    root: currentRoot,
    defaultRoot: defaultRoot(documents, scope),
    ...(previous !== undefined ? { previous } : {}),
  })

  const init = async (): Promise<void> => {
    assertOpen()
    const chosen = loadChoice(profile, scope)
    const target = chosen ?? defaultRoot(documents, scope)
    let migrated = false
    if (chosen === undefined && ownerOf(target) !== scope) {
      const legacy = oldRoot(documents, scope)
      if (legacy !== undefined && legacy !== target) {
        await copyWorkspace(legacy, target, scope, true, abort.signal)
        assertOpen()
        migrated = true
      }
    }
    const opened = openResources(documents, scope, notify, target)
    assertOpen()
    store = opened
    currentRoot = opened.root
    if (migrated) previous = oldRoot(documents, scope)
    if (chosen === undefined || chosen !== opened.root) {
      try {
        saveChoice(profile, scope, opened.root)
      } catch (err) {
        opened.close()
        store = undefined
        throw err
      }
    }
  }

  const switchTo = async (target: string): Promise<void> => {
    assertOpen()
    if (!store) throw new Error('工作区尚未初始化')
    if (target === currentRoot) return
    const old = store
    const oldRootPath = currentRoot
    await copyWorkspace(oldRootPath, target, scope, false, abort.signal)
    assertOpen()
    const next = openResources(documents, scope, notify, target)
    try {
      assertOpen()
      await next.request({ op: 'list' } as ResourceRequest)
      assertOpen()
      saveChoice(profile, scope, next.root)
    } catch (err) {
      next.close()
      throw err
    }
    old.close()
    store = next
    previous = oldRootPath
    currentRoot = next.root
    notify()
  }

  const handle = async (
    input: ResourceRequest,
    pick?: () => Promise<string | undefined>,
  ): Promise<ResourceReply> => {
    assertOpen()
    if (!store) await init()
    assertOpen()
    const active = store
    if (!active) throw new Error('工作区初始化失败')
    switch (input.op) {
      case 'location':
        return location()
      case 'chooseFolder': {
        if (!pick) throw new Error('当前环境不支持选择文件夹')
        const picked = await pick()
        assertOpen()
        if (picked === undefined) return location()
        await switchTo(picked)
        return location()
      }
      case 'resetFolder':
        await switchTo(defaultRoot(documents, scope))
        return location()
      default:
        return active.request(input)
    }
  }

  return {
    get root(): string {
      return currentRoot
    },
    request(input: ResourceRequest, pick?: () => Promise<string | undefined>): Promise<ResourceReply> {
      return serialize(() => handle(input, pick))
    },
    close(): void {
      if (closed) return
      closed = true
      abort.abort()
      const active = store
      store = undefined
      active?.close()
    },
  }
}
