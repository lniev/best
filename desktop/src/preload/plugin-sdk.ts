/// <reference lib="dom" />
import { ipcRenderer } from 'electron'

// This isolated world is installed only on the one-shot SDK document. Its CSP
// gives it an opaque origin, so the transfer cannot name an HTTPS target origin.
const sdkDocument = /^https:\/\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.invalid\/$/
if (process.isMainFrame) {
  ipcRenderer.once('best:static-sdk-v1', (event, tag: unknown, ...extra: unknown[]) => {
    const { ports } = event
    if (
      extra.length ||
      ports.length !== 1 ||
      typeof tag !== 'string' ||
      !/^best-package:[0-9a-f]{32}:offer$/.test(tag) ||
      window.origin !== 'null' ||
      window.top !== window ||
      !sdkDocument.test(location.href)
    ) {
      for (const port of ports) port.close()
      return
    }
    window.postMessage(tag, '*', ports)
  })
}
