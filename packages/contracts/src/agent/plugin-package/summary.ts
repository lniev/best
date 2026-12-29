import { z } from 'zod';
import { pluginInstallationSchema } from '../plugin.js';
import { check } from './files.js';
import {
  acyclicViewLinks,
  identifier,
  pluginPackageSdkSchema,
  sidebarHostOnly,
  validHostedPermissions,
} from './hosted.js';
import { hasLegacyReadFeatures } from './read-references.js';
import type { PluginPackagePreview } from './validate.js';

const viewId = z.string().min(1).max(64);
const summary = z.strictObject({
  name: pluginInstallationSchema.shape.name,
  kind: z.enum(['app', 'hybrid', 'legacy', 'chat']),
  sidebarView: viewId.nullable(),
  openViews: z.array(viewId).max(64),
  requestedPermissions: z
    .array(
      z.strictObject({
        view: viewId,
        action: z.string().min(1).max(64),
        target: z.string().min(1).max(129),
      }),
    )
    .max(256),
  unsupported: z.array(z.string().min(1).max(64)).max(64),
  sdk: pluginPackageSdkSchema.optional(),
});
export type PluginPackageSummary = z.infer<typeof summary>;

export function validPluginPackageSummary(item: PluginPackageSummary) {
  const {
    kind,
    sidebarView,
    openViews,
    requestedPermissions,
    sdk,
    unsupported,
  } = item;
  if (new Set(openViews).size !== openViews.length) return false;
  if (kind === 'legacy')
    return !sdk && sidebarView === null && openViews.length > 0;
  if (kind === 'chat') {
    if (!sdk || sidebarView !== null || openViews.length) return false;
  } else if (openViews.length !== 1 || openViews[0] !== sidebarView)
    return false;
  // Historic app/hybrid metadata may list unsupported declarations. It
  // carries no SDK projection and must round-trip without inferred grants.
  if (!sdk) return true;
  if (sidebarView !== null && !identifier.safeParse(sidebarView).success)
    return false;
  // The strict v1 shape only carries unsupported markers. In v2 safeExtend
  // validates the declaration itself before it can stand in for those markers.
  const readOnlyChat =
    kind === 'hybrid' &&
    !sdk.chatPanels.length &&
    !sdk.taskCards.length &&
    sidebarHostOnly(sidebarView, requestedPermissions) &&
    (hasLegacyReadFeatures(unsupported) ||
      (!unsupported.length &&
        'readDeclaration' in item &&
        !!item.readDeclaration));
  return (
    (kind === 'app'
      ? !sdk.chatPanels.length
      : sdk.chatPanels.length > 0 || readOnlyChat) &&
    !unsupported.some((feature) =>
      ['host', 'sdk', 'permissions'].includes(feature),
    ) &&
    validHostedPermissions(sdk, sidebarView, requestedPermissions) &&
    acyclicViewLinks(requestedPermissions)
  );
}

export const pluginPackageSummarySchema = summary.refine(
  validPluginPackageSummary,
);

export function projectSummary(
  p: Omit<PluginPackagePreview, 'files'>,
): PluginPackageSummary {
  check(p.installable, 'reference');
  return {
    name: p.manifest.name,
    kind: p.kind,
    sidebarView: p.sidebar?.view ?? null,
    openViews: p.entries.map(({ view }) => view),
    requestedPermissions: p.manifest.permissions ?? [],
    unsupported: p.unsupported,
    ...(p.sdk ? { sdk: p.sdk } : {}),
  };
}

export function pluginPackageSummary(
  p: Omit<PluginPackagePreview, 'files'>,
): PluginPackageSummary {
  return pluginPackageSummarySchema.parse(projectSummary(p));
}

// Reachability only. Neither the summary nor a valid view ID proves current
// identity, activation, ownership, a trusted chat origin or a user grant.
export function hasPluginPackageView(
  item: PluginPackageSummary,
  viewId: string,
) {
  return (
    item.openViews.includes(viewId) ||
    item.sdk?.chatPanels.includes(viewId) === true
  );
}
