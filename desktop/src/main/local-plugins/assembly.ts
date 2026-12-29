import { createRequire } from 'node:module'
import { app, safeStorage } from 'electron'
import type { FileBridge } from '../reader/local-files'
import { createDeviceOpener } from './device-writer'
import { createInstallSource } from './install-source'
import type { LocalProvider } from './native'
import { createLocalProvider } from './provider'
import { application, openInspector, type ReaderDistribution } from './reader-release'
import { releaseInputs } from './release-inputs'

function verifiedFiles(pins: ReaderDistribution): FileBridge | null {
  const file = application + '/Contents/Frameworks/BestReader.node'
  const { cache } = createRequire(process.execPath)
  // The first Main assembly owns the load. Never reuse an unknown image,
  // evict a live addon or resolve another copy through node_modules.
  if (Object.hasOwn(cache, file)) return null
  const inspector = openInspector(pins)
  try {
    // openInspector loaded this exact combined image after checking its
    // digest, then verified the host, verifier and reader signatures.
    const entry = cache[file]
    if (!entry?.loaded || entry.filename !== file || !inspector.current()) return null
    const image = entry.exports as FileBridge & { filesVersion: number }
    if (!Object.isFrozen(image) || image.filesVersion !== 1 || typeof image.start !== 'function') return null
    return Object.freeze({ start: image.start })
  } finally {
    // No picker or device is open here. Each actual login holds its own
    // inspector through T16 until reader shutdown, before writer release.
    inspector.close()
  }
}

export function createDesktopProvider(): LocalProvider | null {
  try {
    const { reader, web, boundary } = releaseInputs
    const source = reader ? createInstallSource(reader) : null
    if (
      (!source && !web) ||
      (reader && !source) ||
      !app.isPackaged ||
      !app.isReady() ||
      app.getAppPath() !== application + '/Contents/Resources/app.asar'
    )
      return null
    const device = createDeviceOpener(app, safeStorage, boundary)
    if (!device) return null
    // Web's own bridge is verified by openMacWeb under the login lock.
    // A Web-only release must never inspect or load the reader image.
    if (!source) return createLocalProvider(null, device, null, web)
    const files = verifiedFiles(source.distribution)
    return files ? createLocalProvider(source, device, files, web) : null
  } catch {
    return null
  }
}
