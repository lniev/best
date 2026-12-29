import { dialog } from 'electron'
import type { Stop } from '../reader'
import { bindLocalFiles, type FileBridge, type LocalFiles } from '../reader/local-files'
import type { MacPairSource } from '../reader/mac-pair'
import type { LocalItem, ReaderContext } from './installations'
import { foreground, takeInput } from './gesture'
import { openMacReader, type ReaderComparison, type ReaderDistribution, type ReaderService } from './mac-reader'
import {
  createWebInstallSource,
  openMacWeb,
  type WebDistribution,
  type WebInstallSource,
  type WebPrograms,
} from './mac-web'
import type { LocalBinding, LocalProvider, NativeAction, NativeComparison, NativeWorkspace } from './native'
import type { LocalStorage, Snapshot } from './persistent'
import { blocked, closed, verified } from './task-result'

export type InstallSource = Readonly<{
  distribution: ReaderDistribution
  load(signal: AbortSignal): Promise<Snapshot | null>
}>
export type DeviceWriter = Readonly<{
  deviceScope: string
  storage: LocalStorage
  recover(item: LocalItem | null): Promise<'closed' | 'blocked'>
  close(): Promise<Stop>
}>
export type OpenDevice = (binding: LocalBinding) => Promise<DeviceWriter | null>

const limits = Object.freeze({ fileBytes: 8388608, inputBytes: 8388608, ttlMs: 120000, cleanupMs: 6000 })

async function collect(...work: (() => Promise<Stop>)[]): Promise<Stop> {
  const results = await Promise.allSettled(work.map((fn) => Promise.resolve().then(fn)))
  return results.every((r) => r.status === 'fulfilled' && r.value?.state === 'closed') ? closed : blocked
}

function comparison(
  reader: ReaderComparison,
  bridge: FileBridge,
  action: NativeAction,
  context: ReaderContext,
  live: () => boolean,
): NativeComparison {
  let files: LocalFiles | null = null
  let selected: MacPairSource | undefined
  let prompted = false
  let consumed = false
  let released: Promise<Stop> | undefined
  const { signal } = reader.grant
  const current = () =>
    !released &&
    !signal.aborted &&
    !context.signal.aborted &&
    !context.owner.signal.aborted &&
    live() &&
    reader.grant.current() === true
  const grant = Object.freeze({ signal, current })

  // Use the original, confirmed descriptors. Do not repeat the picker or
  // read any input until B3 is ready and F4 has the one-shot handoff.
  function ready(pair: MacPairSource) {
    return verified(
      () =>
        current() &&
        foreground(action) &&
        pair.current(pair.descriptor('original'), pair.descriptor('revision')) === true,
    )
  }
  return {
    grant,
    async approve(pending) {
      if (prompted || pending.aborted || !current() || !foreground(action)) return false
      prompted = true
      if ((await reader.approve(pending)) !== true || pending.aborted || !current()) return false
      let available = true
      files = bindLocalFiles(
        bridge,
        action,
        Object.freeze({
          signal,
          current,
          claim(candidate: NativeAction) {
            if (!available || candidate !== action || pending.aborted || !current()) return false
            available = false
            return true
          },
        }),
        limits,
      )
      const pair = files?.source()
      if (!pair || pending.aborted) return false
      const decision = await pair.choose(pending)
      if (decision !== 'selected' || pending.aborted || !ready(pair)) return false
      selected = pair
      return true
    },
    launch(image) {
      if (!selected || !ready(selected)) throw new Error('本机选件已失效')
      return reader.launch(image)
    },
    accepts: (instance) => !!selected && ready(selected) && reader.accepts(instance) === true,
    source() {
      const pair = selected
      selected = undefined
      if (!pair || !ready(pair)) return null
      return {
        ...pair,
        async choose(pending) {
          if (consumed || pending.aborted || !ready(pair)) throw new Error('本机选件已失效')
          consumed = true
          return 'selected' as const
        },
      }
    },
    discard: () =>
      collect(
        () => reader.discard(),
        async () => files?.release() ?? closed,
      ),
    save: () => null,
    release() {
      selected = undefined
      return (released ??= collect(
        () => reader.release(),
        async () => files?.release() ?? closed,
      ))
    },
  }
}

function workspace(
  binding: LocalBinding,
  writer: DeviceWriter,
  source: InstallSource | null,
  reader: ReaderService | null,
  web: { source: WebInstallSource; programs: WebPrograms } | null,
  bridge: FileBridge | null,
  retire: (safe: boolean) => void,
): NativeWorkspace {
  let closing: Promise<Stop> | undefined
  const installing = new WeakMap<NativeAction, 'install' | 'installWeb'>()
  const comparing = new WeakMap<NativeAction, LocalItem>()
  const live = () => !closing && !binding.signal.aborted && verified(() => writer.storage.current())
  return {
    deviceScope: writer.deviceScope,
    storage: writer.storage,
    limits,
    readerAvailable: !!reader,
    // L19 receives only the core host for a Web-only login.
    get custody() {
      if (!reader) throw new Error('Reader unavailable')
      return reader.custody
    },
    verify: (...args) => (reader ? reader.verify(...args) : Promise.resolve(null)),
    web: web
      ? {
          programs: web.programs,
          current: live,
          async choose(action) {
            if (installing.get(action) !== 'installWeb' || !installing.delete(action) || !live() || !foreground(action))
              return null
            return web.source.load(AbortSignal.any([binding.signal, action.signal]))
          },
          async approve(action, item, pending) {
            const signal = AbortSignal.any([binding.signal, action.signal, pending])
            if (!live() || signal.aborted || !foreground(action)) return false
            const answer = await dialog.showMessageBox(action.owner, {
              type: 'question',
              message: '启动“' + item.name + '”并打开本机页面？',
              detail:
                '来源 ' +
                item.sourceId +
                '，版本 ' +
                item.packageVersion +
                '。允许本次运行隔离服务并展示它的只读页面。不能读取个人文件或访问外网。关闭页面或在本机目录中停止服务即可退出。',
              buttons: ['取消', '启动并打开'],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
              signal,
            })
            return answer.response === 1 && !signal.aborted && live() && foreground(action)
          },
        }
      : undefined,
    async recover(item) {
      const proof = await collect(
        async () => ({ state: await writer.recover(item) }),
        async () => (reader && item?.kind !== 'local-web' ? { state: await reader.recover(item) } : closed),
      )
      return proof.state
    },
    availability(operation) {
      if (operation === 'save') return 'save'
      if (!live() || !reader) return 'issuer'
      return operation === 'compare' && !bridge ? 'picker' : null
    },
    claim(action, intent, target) {
      if (!takeInput(action, intent) || !live()) return false
      if (intent === 'install' || intent === 'installWeb') {
        if (intent === 'installWeb' ? !web : !reader) return false
        installing.set(action, intent)
        queueMicrotask(() => installing.delete(action))
      } else if (intent === 'openWeb' || intent === 'stopWeb') {
        return (
          !!web &&
          !!target &&
          'kind' in target &&
          target.kind === 'local-web' &&
          target.enabled &&
          target.state === 'ready'
        )
      } else if (intent === 'compare') {
        if (
          !reader ||
          !bridge ||
          !target ||
          !('localId' in target) ||
          target.kind === 'local-web' ||
          !target.enabled ||
          target.state !== 'ready'
        )
          return false
        comparing.set(action, target)
        queueMicrotask(() => comparing.delete(action))
      }
      return true
    },
    async choose(action) {
      if (
        !source ||
        installing.get(action) !== 'install' ||
        !installing.delete(action) ||
        !live() ||
        !foreground(action)
      )
        return null
      return source.load(AbortSignal.any([binding.signal, action.signal]))
    },
    async confirm(action, preview) {
      const { next, previous } = preview
      const selected = next.kind === 'local-web' ? web?.source : source
      if (!selected) return false
      if (
        !live() ||
        !foreground(action) ||
        next.sourceId !== selected.distribution.sourceId ||
        next.packageVersion !== selected.distribution.packageVersion ||
        next.programDigest !== selected.distribution.programSha256
      )
        return false
      const signal = AbortSignal.any([binding.signal, action.signal])
      const operation = previous ? '升级' : '安装'
      const answer = await dialog.showMessageBox(action.owner, {
        type: 'question',
        message: operation + '本机应用“' + next.name + '”？',
        detail:
          '来源 ' +
          next.sourceId +
          '，版本 ' +
          next.packageVersion +
          (next.kind === 'local-web'
            ? '。仅安装到本机当前账号，启动和展示需另行授权。'
            : '。仅保存在本机当前账号，启动程序和读取文件另行授权。'),
        buttons: ['取消', operation],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      })
      return answer.response === 1 && !signal.aborted && live() && foreground(action)
    },
    comparison(action, context) {
      const item = comparing.get(action)
      comparing.delete(action)
      if (!reader || !bridge || item !== context.item || !live() || !foreground(action)) return null
      const execution = reader.comparison(action, context)
      return execution ? comparison(execution, bridge, action, context, live) : null
    },
    close() {
      return (closing ??= (async () => {
        // Never return the writer before the reader proves its own closure.
        const stopped = await collect(
          async () => reader?.close() ?? closed,
          async () => web?.programs.close() ?? closed,
        )
        const proof = stopped === closed ? await collect(() => writer.close()) : blocked
        retire(proof === closed)
        return proof
      })())
    },
  }
}

// Only Main's static release composition supplies these dependencies. There
// is no fallback to a development reader, session key or renderer path.
export function createLocalProvider(
  source: InstallSource | null,
  device: OpenDevice | null,
  bridge: FileBridge | null,
  web: WebDistribution | null = null,
): LocalProvider | null {
  const page = web ? createWebInstallSource(web) : null
  if ((!source && !page) || !device) return null
  const approved =
    source &&
    Object.freeze({
      distribution: Object.freeze({ ...source.distribution }),
      load: source.load.bind(source),
    })
  let occupied = false
  return {
    async open(binding) {
      if (occupied || binding.signal.aborted || !Object.isFrozen(binding)) return null
      occupied = true
      let writer: DeviceWriter | null = null
      try {
        writer = await device(binding)
        if (!writer) {
          occupied = false
          return null
        }
        if (!binding.signal.aborted && writer.storage.current() === true) {
          const reader = approved && openMacReader(binding, writer.deviceScope, approved.distribution)
          let programs: WebPrograms | null = null
          try {
            programs = page && openMacWeb(binding, writer.deviceScope, page.distribution)
            if (reader || programs)
              return workspace(
                binding,
                writer,
                approved,
                reader,
                page && programs ? { source: page, programs } : null,
                bridge,
                (safe) => {
                  occupied = !safe
                },
              )
          } catch {
            if (
              (await collect(
                async () => reader?.close() ?? closed,
                async () => programs?.close() ?? closed,
              )) !== closed
            )
              return null
          }
        }
      } catch {
        // The device owner must reclaim any resources not handed off.
      }
      if (writer && (await collect(() => writer!.close())) === closed) occupied = false
      return null
    },
  }
}
