import { z } from 'zod';
import {
  installPluginPackageSchema,
  pluginCatalogSnapshotSchema,
  staticPluginInstallationSchema,
  upgradePluginPackageSchema,
  type PluginCatalogSnapshot,
} from '../plugin-install.js';
import { pluginInstallationSchema, pluginParamsSchema } from '../plugin.js';
import { check } from './files.js';
import {
  legacyReadFeatures,
  pluginReadDeclarationSchema,
  pluginReadPackageSummary,
  validPluginReadSummary,
  type PluginRevisionSummary,
} from './read-declaration.js';
import { pluginPackageSummary } from './summary.js';
import { validatePluginPackage } from './validate.js';

// Keep v1 strict. These discriminators belong to the reviewed operation,
// never to plugin.json, the package digest or the serialized object.
const support = z.literal('remote-read-v1');
export const installPluginPackageV2Schema = installPluginPackageSchema.extend({
  readSupport: support,
});
export type InstallPluginPackageV2 = z.infer<
  typeof installPluginPackageV2Schema
>;

export const upgradePluginPackageV2Schema = upgradePluginPackageSchema.extend({
  readSupport: z.union([support, z.literal('none-v1')]),
});
export type UpgradePluginPackageV2 = z.infer<
  typeof upgradePluginPackageV2Schema
>;

export const staticPluginInstallationV2Schema = staticPluginInstallationSchema
  .safeExtend({ readDeclaration: pluginReadDeclarationSchema.optional() })
  .refine(validPluginReadSummary);
export type StaticPluginInstallationV2 = z.infer<
  typeof staticPluginInstallationV2Schema
>;

export const pluginCatalogSnapshotV2Schema =
  pluginCatalogSnapshotSchema.safeExtend({
    protocolVersion: z.literal(2),
    list: z.array(
      z.union([pluginInstallationSchema, staticPluginInstallationV2Schema]),
    ),
  });
export type PluginCatalogSnapshotV2 = z.infer<
  typeof pluginCatalogSnapshotV2Schema
>;

// Only for the old response. Never feed this lossy projection back into
// upgrade checks, read verification or source authorization.
export function legacyPluginCatalogSnapshot(
  snapshot: PluginCatalogSnapshotV2,
): PluginCatalogSnapshot {
  const { userId, catalogVersion, pinsVersion, list, pinnedIds } =
    pluginCatalogSnapshotV2Schema.parse(snapshot);
  return pluginCatalogSnapshotSchema.parse({
    userId,
    catalogVersion,
    pinsVersion,
    pinnedIds,
    list: list.map((item) => {
      if (!('source' in item)) return item;
      const { readDeclaration, ...original } = item;
      if (readDeclaration) original.unsupported = [...legacyReadFeatures];
      return original;
    }),
  });
}

const install = z.union([
  installPluginPackageSchema,
  installPluginPackageV2Schema,
]);
const upgrade = z.union([
  upgradePluginPackageSchema,
  upgradePluginPackageV2Schema,
]);

// Parse and detach the exact request before awaiting. Do not accept a
// caller-supplied projection or an independently obtained preview.
export async function inspectPluginPackageWrite(
  installationId: string | null,
  input: unknown,
) {
  if (installationId !== null)
    check(
      pluginParamsSchema.safeParse({ installationId }).success,
      'reference',
    );
  const parsed = (installationId === null ? install : upgrade).safeParse(input);
  check(parsed.success, 'manifest');
  const body = parsed.data;
  const preview = await validatePluginPackage(
    body.files.map(({ path, base64 }) => ({
      kind: 'file',
      path,
      bytes: Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
    })),
    body.packageDigest,
  );
  const mode = 'readSupport' in body ? body.readSupport : undefined;
  if (mode === 'none-v1')
    check(
      !preview.manifest.tools?.length && !preview.manifest.mcp?.length,
      'reference',
    );
  const summary: PluginRevisionSummary =
    mode === 'remote-read-v1'
      ? pluginReadPackageSummary(preview)
      : pluginPackageSummary(preview);
  return { body, preview, summary };
}

// Apply after receipt lookup, both before staging and at commit. The caller
// also checks the route, owner, plugin ID and increasing package version.
export function checkPluginPackageUpgrade(
  current: unknown,
  body: unknown,
): void {
  const prior = staticPluginInstallationV2Schema.safeParse(current);
  const next = upgrade.safeParse(body);
  check(prior.success && next.success, 'reference');
  const item = prior.data;
  const request = next.data;
  check(
    !item.removing &&
      item.version === request.expectedVersion &&
      item.revisionId === request.expectedRevisionId,
    'reference',
  );
  if (!('readSupport' in request)) check(!item.readDeclaration, 'reference');
  else if (request.readSupport === 'none-v1')
    check(item.readDeclaration, 'reference');
}
