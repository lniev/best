/// <reference lib="dom" />
import { ipcRenderer } from 'electron'

function watchTheme() {
  const root = document.getElementById('root')
  if (!root) return
  const dark = matchMedia('(prefers-color-scheme: dark)')
  let previous: boolean | undefined
  function update() {
    const theme = root?.firstElementChild?.getAttribute('data-light')
    const light = theme == null ? !dark.matches : theme === 'true'
    if (light !== previous) ipcRenderer.send('caption:light', light)
    previous = light
  }

  // Watch only the active workspace root, never streaming chat descendants.
  const observer = new MutationObserver(update)
  function bind() {
    observer.disconnect()
    if (root?.firstElementChild) observer.observe(root.firstElementChild, { attributeFilter: ['data-light'] })
    update()
  }
  new MutationObserver(bind).observe(root, { childList: true })
  dark.addEventListener('change', update)
  bind()
}

const platform = process.platform
if (
  process.isMainFrame &&
  (platform === 'darwin' || platform === 'win32') &&
  (location.origin === 'https://best.invalid' || /^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin))
) {
  // Sandboxed preloads can run before the parser has created <html>.
  const ready = new MutationObserver(mark)
  function mark() {
    if (!document.documentElement) return
    ready.disconnect()
    document.documentElement.dataset.bestDesktop = platform
  }
  ready.observe(document, { childList: true })
  mark()
  window.addEventListener('DOMContentLoaded', watchTheme, { once: true })
}
