import { validatePluginPackage, type PluginManifest, type PluginPackageInputFile } from '@best/contracts'

export type LocalDefinition = Readonly<{
  pluginId: string
  name: string
  packageVersion: string
  bundleDigest: string
  sidebar: boolean
  progress: boolean
  requestsResult: boolean
}>

function requireReader(value: unknown): asserts value {
  if (!value) throw new Error('不支持的本机文档对比包')
}

function checkReader(m: PluginManifest) {
  const [service] = m.services ?? []
  const [pair] = m.fileScopes ?? []
  requireReader(
    m.sdkMajor === 1 &&
      !m.hostedOperations &&
      !m.skills &&
      !m.tools &&
      !m.mcp &&
      !m.entrypoints?.chat &&
      (!m.entrypoints || m.entrypoints.sidebar?.view === 'local') &&
      m.services?.length === 1 &&
      service.kind === 'file' &&
      service.id === 'reader' &&
      service.entry === 'services/reader' &&
      service.target === 'darwin-arm64' &&
      service.operations.length === 1 &&
      m.fileScopes?.length === 1 &&
      pair.id === 'pair' &&
      pair.mode === 'read' &&
      pair.count === 2 &&
      pair.extensions.length === 2 &&
      pair.extensions.includes('.txt') &&
      pair.extensions.includes('.md'),
  )
  const [op] = service.operations
  requireReader(
    op.id === 'compare' &&
      op.inputScope === 'pair' &&
      op.mode === 'task' &&
      op.result === 'localRef' &&
      (!op.progressView || op.progressView === 'progress'),
  )

  const local = m.views.find((view) => view.id === 'local')
  const online = m.views.find((view) => view.id === 'onlineDetail')
  const card = m.views.find((view) => view.id === 'progress')
  requireReader(
    local?.surface === 'workspace' &&
      local.kind === 'page' &&
      local.source.type === 'bundle' &&
      local.requiresService === 'reader' &&
      m.views.length === 1 + Number(!!online) + Number(!!card) &&
      !!card === !!op.progressView,
  )
  if (card)
    requireReader(
      card.surface === 'message' &&
        card.kind === 'declarative' &&
        card.component === 'taskCard' &&
        card.openView === 'local',
    )
  // Recognize the documented online slot for compatibility. Never resolve it
  // or inherit its permissions in the local installation.
  if (online)
    requireReader(
      online.surface === 'workspace' &&
        online.kind === 'page' &&
        online.source.type === 'deployed' &&
        online.source.binding === 'online' &&
        online.source.path === '/compare' &&
        m.bindings?.length === 1 &&
        m.bindings[0].id === 'online',
    )
  else requireReader(!m.bindings?.length)

  const grants = new Set(m.permissions?.map((p) => JSON.stringify([p.view, p.action, p.target])))
  function take(view: string, action: string, target: string) {
    return grants.delete(JSON.stringify([view, action, target]))
  }
  requireReader(take('local', 'services.start', 'reader') && take('local', 'files.selectRead', 'pair'))
  for (const action of ['services.call', 'tasks.observe', 'tasks.cancel']) {
    requireReader(take('local', action, 'reader.compare'))
  }
  if (online) requireReader(take('onlineDetail', 'pages.open', 'online'))
  if (card) requireReader(take('progress', 'views.open', 'local'))
  // A historical declaration is a disclosure only. No result capability
  // is granted to the bundle, even for a fully verified release.
  const requestsResult = take('local', 'tasks.readResult', 'reader.compare')
  requireReader(grants.size === 0)
  return { sidebar: !!m.entrypoints?.sidebar, progress: !!card, requestsResult }
}

export async function inspectLocalReader(files: readonly PluginPackageInputFile[]): Promise<LocalDefinition> {
  // The public validator snapshots the complete UI graph, including exact
  // manifest bytes. Its installable flag applies to synchronized entries only.
  const pack = await validatePluginPackage(files)
  requireReader(!pack.installable && !pack.sdk && !pack.unsupported.includes('host'))
  const { id, name, packageVersion } = pack.manifest
  return Object.freeze({
    pluginId: id,
    name,
    packageVersion,
    bundleDigest: pack.digest,
    ...checkReader(pack.manifest),
  })
}
