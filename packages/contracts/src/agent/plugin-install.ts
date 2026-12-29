import { z } from 'zod';
import {
  pluginPackageSummarySchema,
  validPluginPackageSummary,
} from './plugin-package/summary.js';
import {
  pluginInstallationSchema,
  pluginListSchema,
  pluginOperationParamsSchema,
  pluginParamsSchema,
  pluginReceiptSchema,
  resolvePluginSchema,
} from './plugin.js';

// Only the two package writes need a larger JSON parser. This transport
// bounds allocation before decoding. Package validation still owns the
// manifest, path rules, resource closure, executable roles and digest.
export const PLUGIN_UPLOAD_JSON_BYTES = 1_572_864;
const maxFileBytes = 524_288;
const maxTotalBytes = 1_048_576;
const uuid = pluginParamsSchema.shape.installationId;
const version = resolvePluginSchema.shape.expectedVersion;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const viewId = z.string().min(1).max(64);
const source = z.literal('directory');

function decodedLength(value: string) {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function canonicalBase64(value: string) {
  if (value.length % 4 || decodedLength(value) > maxFileBytes) return false;
  // RFC 4648 requires zero pad bits. Avoid a repeated group over the entire
  // string, which can exhaust the regexp stack on larger files.
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  if (value.endsWith('==')) return /[AQgw]==$/.test(value);
  if (value.endsWith('=')) return /[AEIMQUYcgkosw048]=$/.test(value);
  return true;
}

export const pluginTransferFileSchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(160)
    .regex(/^[a-zA-Z0-9._/-]+$/),
  base64: z
    .string()
    .min(4)
    .max(4 * Math.ceil(maxFileBytes / 3))
    .refine(canonicalBase64),
});
export type PluginTransferFile = z.infer<typeof pluginTransferFileSchema>;

const files = z
  .array(pluginTransferFileSchema)
  .min(2)
  .max(64)
  .refine((items) => {
    let total = 0;
    const paths = new Set<string>();
    for (const { path, base64 } of items) {
      const size = decodedLength(base64);
      if (path === 'plugin.json' && size > 32_768) return false;
      if (paths.has(path)) return false;
      paths.add(path);
      total += size;
    }
    return paths.has('plugin.json') && total <= maxTotalBytes;
  });

const upload = pluginOperationParamsSchema.extend({
  source,
  packageDigest: digest,
  files,
});
export const installPluginPackageSchema = upload.extend({
  expectedCatalogVersion: version,
});
export type InstallPluginPackage = z.infer<typeof installPluginPackageSchema>;

export const upgradePluginPackageSchema = upload.extend({
  expectedVersion: version,
  expectedRevisionId: uuid,
});
export type UpgradePluginPackage = z.infer<typeof upgradePluginPackageSchema>;

export const readPluginResourcesSchema = resolvePluginSchema.extend({
  revisionId: uuid,
  viewId,
});
export type ReadPluginResources = z.infer<typeof readPluginResourcesSchema>;

export const pluginResourcesSchema = pluginParamsSchema.extend({
  userId: pluginReceiptSchema.shape.userId,
  version,
  revisionId: uuid,
  viewId,
  packageDigest: digest,
  files,
});
export type PluginResources = z.infer<typeof pluginResourcesSchema>;

// A directory selection is not publisher verification. Expose only the
// display projection needed for comparing an upgrade, never storage handles.
export const staticPluginInstallationSchema = pluginInstallationSchema
  .omit({ binding: true })
  .extend({
    source,
    icon: z.null(),
    revisionId: uuid,
    pluginId: z.string().min(1).max(64),
    packageVersion: z.string().min(1).max(64),
    packageDigest: digest,
    ...pluginPackageSummarySchema.shape,
    removing: z.boolean(),
  })
  .refine(
    (item) =>
      !(item.removing && item.enabled) && validPluginPackageSummary(item),
  );
export type StaticPluginInstallation = z.infer<
  typeof staticPluginInstallationSchema
>;

export const pluginCatalogItemSchema = z.union([
  pluginInstallationSchema,
  staticPluginInstallationSchema,
]);
export type PluginCatalogItem = z.infer<typeof pluginCatalogItemSchema>;

export const pluginCatalogSnapshotSchema = z
  .strictObject({
    ...pluginListSchema.shape,
    list: z.array(pluginCatalogItemSchema),
  })
  .refine(({ catalogVersion, pinsVersion, list, pinnedIds }) => {
    const ids = new Set<string>();
    const pinnable = new Set<string>();
    const sources = new Set<string>();
    for (const item of list) {
      if (ids.has(item.installationId) || item.version > catalogVersion)
        return false;
      ids.add(item.installationId);
      const key =
        'binding' in item
          ? item.binding.url
          : item.source + ':' + item.pluginId;
      if (sources.has(key)) return false;
      sources.add(key);
      if ('binding' in item || (!item.removing && item.sidebarView !== null))
        pinnable.add(item.installationId);
    }
    return (
      pinsVersion <= catalogVersion &&
      new Set(pinnedIds).size === pinnedIds.length &&
      pinnedIds.every((id) => pinnable.has(id))
    );
  });
export type PluginCatalogSnapshot = z.infer<typeof pluginCatalogSnapshotSchema>;
