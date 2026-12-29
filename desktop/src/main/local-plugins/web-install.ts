import { validatePluginPackage } from '@best/contracts'
import { check, type Snapshot } from './archive'
import type { LocalImage, LocalRelease, LocalWebContext, Reason, WebItem } from './installations'
import type { LocalDefinition } from './manifest'

export type WebDefinition = Readonly<
  Pick<LocalDefinition, 'pluginId' | 'name' | 'packageVersion' | 'bundleDigest' | 'sidebar'>
>
export type WebImage = Readonly<Omit<LocalImage, 'entry'> & { entry: 'services/app' }>
export type WebRelease = Readonly<
  Omit<LocalRelease, 'image'> & {
    kind: 'local-web'
    image: WebImage
    archiveSha256: string
    pageSha256: string
    permits(view: 'local', action: 'services.start' | 'pages.open', target: 'app'): boolean
  }
>
export type WebSupport = {
  custody: {
    pin(snapshot: Snapshot, signal: AbortSignal): Promise<Readonly<{ image: WebImage; digest: string }> | null>
    release(handle: object): Promise<'closed' | 'blocked'>
  }
  verify(definition: WebDefinition, image: WebImage, signal: AbortSignal): Promise<WebRelease | null>
  recover(item: WebItem | null): Promise<'closed' | 'blocked'>
  idle(scope: object): boolean
  cleanup(
    scope: object,
    item: WebItem,
    reason: Reason,
    context: LocalWebContext | undefined,
  ): Promise<'closed' | 'blocked'>
}

// The service supplies the page. Only the v1 manifest belongs to the public
// validator's resource graph. Its static installability must remain false.
export async function inspectLocalWeb(manifest: Uint8Array): Promise<WebDefinition> {
  const pack = await validatePluginPackage([{ kind: 'file', path: 'plugin.json', bytes: manifest }])
  const m = pack.manifest
  const [view] = m.views
  const [service] = m.services ?? []
  check(
    !pack.installable &&
      !pack.sdk &&
      !pack.unsupported.includes('host') &&
      !m.sdkMajor &&
      !m.hostedOperations &&
      !m.fileScopes &&
      !m.bindings &&
      !m.skills &&
      !m.tools &&
      !m.mcp &&
      (!m.entrypoints || (!m.entrypoints.chat && m.entrypoints.sidebar?.view === 'local')) &&
      m.views.length === 1 &&
      view.id === 'local' &&
      view.surface === 'workspace' &&
      view.kind === 'page' &&
      view.source.type === 'service' &&
      view.source.service === 'app' &&
      view.source.path === '/' &&
      view.requiresService === 'app' &&
      m.services?.length === 1 &&
      service.kind === 'web' &&
      service.id === 'app' &&
      service.target === 'darwin-arm64' &&
      service.entry === 'services/app',
  )
  const grants = m.permissions ?? []
  check(
    grants.length === 2 &&
      grants.every((p) => p.view === 'local' && p.target === 'app') &&
      grants.some((p) => p.action === 'services.start') &&
      grants.some((p) => p.action === 'pages.open'),
  )
  return Object.freeze({
    pluginId: m.id,
    name: m.name,
    packageVersion: m.packageVersion,
    bundleDigest: pack.digest,
    sidebar: !!m.entrypoints,
  })
}

// Only the trusted Web issuer sees the private pin. Keep the role and the
// signed page immutable, and recheck both live policy decisions on every use.
export function bindWebRelease(
  proof: WebRelease | null,
  image: WebImage,
  archive: string,
  held: () => boolean,
): WebRelease | null {
  if (
    !proof ||
    proof.kind !== 'local-web' ||
    proof.image !== image ||
    proof.archiveSha256 !== archive ||
    !/^[a-f0-9]{64}$/.test(archive) ||
    typeof proof.pageSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(proof.pageSha256)
  )
    return null
  const { sourceId, programId, programVersion, policyRevision, bundleDigest, pageSha256 } = proof
  return Object.freeze({
    kind: 'local-web',
    image,
    sourceId,
    programId,
    programVersion,
    policyRevision,
    bundleDigest,
    archiveSha256: archive,
    pageSha256,
    permits: (view: 'local', action: 'services.start' | 'pages.open', target: 'app') =>
      proof.permits(view, action, target) === true,
    current: () =>
      held() &&
      proof.current() === true &&
      proof.permits('local', 'services.start', 'app') === true &&
      proof.permits('local', 'pages.open', 'app') === true &&
      proof.kind === 'local-web' &&
      proof.image === image &&
      proof.archiveSha256 === archive &&
      proof.pageSha256 === pageSha256 &&
      proof.sourceId === sourceId &&
      proof.programId === programId &&
      proof.programVersion === programVersion &&
      proof.policyRevision === policyRevision &&
      proof.bundleDigest === bundleDigest,
  })
}
