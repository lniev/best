import {
  PLUGIN_PACKAGE_LIMITS,
  PluginPackageError,
  check,
  pluginPackageRole,
  readText,
  type PluginPackageInputFile,
  type PluginPackageFile,
  type PluginPackageResource,
} from './files.js';
import { checkImage } from './image.js';
import {
  comparePluginVersions,
  parsePluginDefinition,
  PLUGIN_HOST_VERSION,
  type PluginManifest,
} from './manifest.js';
import { checkScript, checkStyle, parsePluginPage } from './page.js';
import type { PluginPackageSdk } from './hosted.js';

export type PluginPackageEntry = { view: string; path: string };
export type PluginPackageFeature =
  | 'host'
  | 'chat'
  | 'sdk'
  | 'service'
  | 'deployed'
  | 'declarative'
  | 'files'
  | 'skills'
  | 'tools'
  | 'mcp'
  | 'permissions';

export type PluginPackagePreview = {
  manifest: PluginManifest;
  files: PluginPackageFile[];
  resources: PluginPackageResource[];
  totalBytes: number;
  digest: string;
  kind: 'app' | 'chat' | 'hybrid' | 'legacy';
  sidebar: PluginPackageEntry | null;
  entries: PluginPackageEntry[];
  sdk?: PluginPackageSdk;
  panelEntries?: PluginPackageEntry[];
  installable: boolean;
  unsupported: PluginPackageFeature[];
};

export function findPluginPackageEntry(
  p: PluginPackagePreview,
  viewId: string,
) {
  if (!p.installable) return undefined;
  return (
    p.entries.find((entry) => entry.view === viewId) ??
    p.panelEntries?.find((entry) => entry.view === viewId)
  );
}

function capabilities(m: PluginManifest, sdk: PluginPackageSdk | undefined) {
  const { sidebar, chat } = m.entrypoints ?? {};
  const kind: PluginPackagePreview['kind'] = sidebar
    ? chat
      ? 'hybrid'
      : 'app'
    : chat
      ? 'chat'
      : 'legacy';
  const hostOk =
    !m.minHostVersion ||
    comparePluginVersions(PLUGIN_HOST_VERSION, m.minHostVersion) >= 0;
  const unsupported: PluginPackageFeature[] = [];
  if (!hostOk) unsupported.push('host');
  const card = sdk?.taskCards[0]?.view;
  if (
    (chat && (!sdk || chat.tools?.length)) ||
    m.views.some((v) => v.surface === 'message' && v.id !== card)
  )
    unsupported.push('chat');
  if (m.sdkMajor && !sdk) unsupported.push('sdk');
  if (m.services?.length) unsupported.push('service');
  if (m.bindings?.length) unsupported.push('deployed');
  if (m.views.some((v) => v.kind === 'declarative' && v.id !== card))
    unsupported.push('declarative');
  if (m.fileScopes?.length) unsupported.push('files');
  if (m.skills?.length) unsupported.push('skills');
  if (m.tools?.length) unsupported.push('tools');
  if (m.mcp?.length) unsupported.push('mcp');
  if (m.permissions?.length && !sdk) unsupported.push('permissions');

  // A permission ceiling is never a grant. A package-wide SDK declaration
  // does not require a bridge for a separate plain, permissionless page.
  const entries: PluginPackageEntry[] = [];
  for (const v of m.views) {
    if (
      !hostOk ||
      v.kind !== 'page' ||
      v.surface !== 'workspace' ||
      v.source.type !== 'bundle' ||
      v.requiresService ||
      (m.entrypoints && v.id !== sidebar?.view)
    )
      continue;
    if (!sdk && m.permissions?.some((p) => p.view === v.id)) continue;
    entries.push({ view: v.id, path: v.source.path });
  }
  const panelEntries =
    hostOk && sdk
      ? sdk.chatPanels.map((view) => {
          const v = m.views.find((v) => v.id === view);
          check(v?.kind === 'page' && v.source.type === 'bundle', 'reference');
          return { view, path: v.source.path };
        })
      : [];
  return {
    kind,
    unsupported,
    entries,
    sidebar: sidebar ? (entries[0] ?? null) : null,
    ...(hostOk && sdk ? { sdk, panelEntries } : {}),
    installable: entries.length > 0 || panelEntries.length > 0,
  };
}

async function hash(bytes: Uint8Array<ArrayBuffer>) {
  try {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  } catch {
    throw new PluginPackageError('crypto');
  }
}

// Copy before the first await (including when the caller passes Node Buffers).
// Preview, consent and subsequent upload must use the same bytes.
function snapshot(files: readonly PluginPackageInputFile[]) {
  const limits = PLUGIN_PACKAGE_LIMITS;
  check(
    Array.isArray(files) && files.length > 0 && files.length <= limits.files,
    'files',
  );
  const names = new Set<string>();
  const directories = new Map<string, string>();
  let totalBytes = 0;
  const copies = [];
  for (const file of files) {
    check(
      file?.kind === 'file' &&
        file.bytes instanceof Uint8Array &&
        Object.keys(file).every((key) =>
          ['path', 'kind', 'bytes', 'role', 'size', 'sha256'].includes(key),
        ),
      'files',
    );
    const { path, bytes } = file;
    const role = pluginPackageRole(path);
    const key = path.toLowerCase();
    check(!names.has(key) && !directories.has(key), 'duplicate');
    names.add(key);
    for (
      let slash = path.indexOf('/');
      slash !== -1;
      slash = path.indexOf('/', slash + 1)
    ) {
      const dir = path.slice(0, slash);
      const lower = dir.toLowerCase();
      check(
        !names.has(lower) &&
          (!directories.has(lower) || directories.get(lower) === dir),
        'duplicate',
      );
      directories.set(lower, dir);
    }
    const size = bytes.byteLength;
    totalBytes += size;
    check(
      size &&
        size <=
          (role === 'manifest' ? limits.manifestBytes : limits.fileBytes) &&
        totalBytes <= limits.totalBytes,
      'size',
    );
    check(file.role === undefined || file.role === role, 'role');
    check(file.size === undefined || file.size === size, 'integrity');
    copies.push({
      path,
      role,
      size,
      bytes: new Uint8Array(bytes),
      expected: file.sha256,
    });
  }
  copies.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { copies, totalBytes };
}

export async function validatePluginPackage(
  input: readonly PluginPackageInputFile[],
  expectedDigest?: string,
): Promise<PluginPackagePreview> {
  const { copies, totalBytes } = snapshot(input);
  const root = copies.find((file) => file.role === 'manifest');
  check(root, 'missing');
  const { manifest, sdk } = parsePluginDefinition(root.bytes);
  const referenced = new Set(['plugin.json']);
  if (manifest.icon) referenced.add(manifest.icon);
  for (const v of manifest.views) {
    if (v.kind === 'page' && v.source.type === 'bundle')
      referenced.add(v.source.path);
  }
  for (const file of copies) {
    if (file.role !== 'page') continue;
    check(referenced.has(file.path), 'unused');
    const page = parsePluginPage(file.path, file.bytes);
    for (const item of [...page.scripts, ...page.styles]) {
      if ('path' in item) referenced.add(item.path);
    }
    for (const path of page.images) referenced.add(path);
  }
  const paths = new Set(copies.map((file) => file.path));
  for (const path of referenced) check(paths.has(path), 'missing');
  check(paths.size === referenced.size, 'unused');

  const files: PluginPackageFile[] = [];
  const resources: PluginPackageResource[] = [];
  let pixelsLeft = 4_194_304;
  for (const { path, role, bytes, size, expected } of copies) {
    if (role === 'style') checkStyle(readText(bytes));
    if (role === 'script') checkScript(readText(bytes));
    if (role === 'image') pixelsLeft -= await checkImage(bytes, pixelsLeft);
    const sha256 = await hash(bytes);
    check(expected === undefined || expected === sha256, 'integrity');
    const resource = { path, role, size, sha256 };
    resources.push(resource);
    files.push({ ...resource, bytes });
  }
  const tuples = resources.map(({ path, role, size, sha256 }) => [
    path,
    role,
    size,
    sha256,
  ]);
  const digest = await hash(new TextEncoder().encode(JSON.stringify(tuples)));
  check(expectedDigest === undefined || expectedDigest === digest, 'integrity');
  return {
    manifest,
    files,
    resources,
    totalBytes,
    digest,
    ...capabilities(manifest, sdk),
  };
}
