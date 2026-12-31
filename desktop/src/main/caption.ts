function overlay(light: boolean): Electron.TitleBarOverlay {
  return { height: 44, color: '#00000000', symbolColor: light ? '#171719' : '#f2f2f2' }
}

export function captionOptions(platform: NodeJS.Platform, dark: boolean): Electron.BrowserWindowConstructorOptions {
  if (platform === 'darwin') {
    return { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 15 }, titleBarOverlay: true }
  }
  if (platform === 'win32') {
    // Keep the menu accessible via Alt without reserving a second row.
    return { titleBarStyle: 'hidden', autoHideMenuBar: true, titleBarOverlay: overlay(!dark) }
  }
  return {}
}

// The latest light observation for each live owner window. Prompts read this
// instead of consulting the page or the OS, so an unknown window falls back
// to the native theme.
const lightThemes = new WeakMap<Electron.BrowserWindow, boolean>()
const observers = new WeakMap<Electron.BrowserWindow, Set<() => void>>()

export function captionLight(owner: Electron.BrowserWindow) {
  return lightThemes.get(owner)
}

export function onCaptionLightChange(owner: Electron.BrowserWindow, listener: () => void) {
  const listeners = observers.get(owner) ?? new Set<() => void>()
  listeners.add(listener)
  observers.set(owner, listeners)
  return () => {
    if (listeners.delete(listener) && !listeners.size) observers.delete(owner)
  }
}

// Only the owner's isolated preload can select between two fixed palettes.
// macOS records the palette for prompts; Windows also repaints its overlay.
export function syncCaptionTheme(
  owner: Electron.BrowserWindow, origin: string, platform: NodeJS.Platform = process.platform,
) {
  if (platform !== 'darwin' && platform !== 'win32') return
  const contents = owner.webContents
  const ipc = contents.ipc
  function update(event: Electron.IpcMainEvent, light: unknown, ...extra: unknown[]) {
    if (typeof light !== 'boolean' || extra.length || owner.isDestroyed() || contents.isDestroyed()) return
    const frame = event.senderFrame
    if (
      event.sender !== contents ||
      !frame ||
      frame.detached ||
      frame !== contents.mainFrame ||
      !frame.url.startsWith(origin + '/')
    )
      return
    if (lightThemes.get(owner) === light) return
    lightThemes.set(owner, light)
    if (platform === 'win32') owner.setTitleBarOverlay(overlay(light))
    observers.get(owner)?.forEach(listener => listener())
  }
  ipc.on('caption:light', update)
  owner.once('closed', () => {
    ipc.off('caption:light', update)
    lightThemes.delete(owner)
    observers.delete(owner)
  })
}
