import { z } from 'zod';
import { pluginSdkCapabilitySchema } from '../plugin-sdk.js';
import { PLUGIN_SQUARES_TARGET } from '../plugin-task.js';
import { check } from './files.js';
import type { PluginManifest } from './manifest.js';
import { validReadReferences } from './read-references.js';

export const identifier = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
export const identifiers = z
  .array(identifier)
  .max(64)
  .refine((items) => new Set(items).size === items.length);

const target = z.literal(PLUGIN_SQUARES_TARGET);
export const hostedOperation = z.strictObject({
  target,
  progressView: identifier.optional(),
});

export const pluginPackageSdkSchema = z
  .strictObject({
    sdkMajor: z.literal(1),
    views: identifiers.min(1),
    chatPanels: identifiers,
    taskCards: z
      .array(z.strictObject({ target, view: identifier, openView: identifier }))
      .max(1),
  })
  .refine(
    ({ views, chatPanels, taskCards }) =>
      chatPanels.every((id) => views.includes(id)) &&
      taskCards.every(
        ({ view, openView }) =>
          !views.includes(view) && chatPanels.includes(openView),
      ),
  );
export type PluginPackageSdk = z.infer<typeof pluginPackageSdkSchema>;

type Permission = { view: string; action: string; target: string };

export function sidebarHostOnly(
  sidebar: string | null,
  permissions: Permission[],
) {
  return (
    !!sidebar &&
    permissions.length > 0 &&
    permissions.every((p) => p.view === sidebar && p.action === 'host.call')
  );
}

export function acyclicViewLinks(permissions: Permission[]) {
  const opens = new Map<string, string[]>();
  for (const { view, action, target } of permissions)
    if (action === 'views.open')
      opens.set(view, [...(opens.get(view) ?? []), target]);
  const active = new Set<string>();
  const visited = new Set<string>();
  function visit(view: string): boolean {
    if (visited.has(view)) return true;
    if (active.has(view)) return false;
    active.add(view);
    for (const target of opens.get(view) ?? [])
      if (!visit(target)) return false;
    active.delete(view);
    visited.add(view);
    return true;
  }
  return [...opens.keys()].every(visit);
}

// The catalog is validated without the package. Keep the same closure checks
// for projected IDs and grants as for the original manifest.
export function validHostedPermissions(
  sdk: PluginPackageSdk,
  sidebar: string | null,
  permissions: Permission[],
) {
  const pages = new Set(sdk.chatPanels);
  if (sidebar !== null) pages.add(sidebar);
  const [card] = sdk.taskCards;
  if (pages.size + sdk.taskCards.length > 64 || (card && pages.has(card.view)))
    return false;
  const declared = new Set<string>();
  const sources = new Set<string>();
  let call = false;
  let hostCall = false;
  let taskPermission = false;
  let opensCardTarget = false;
  let observesCardTask = false;
  for (const { view, action, target } of permissions) {
    const key = JSON.stringify([view, action, target]);
    if (declared.has(key)) return false;
    declared.add(key);
    if (card && view === card.view) {
      if (action !== 'views.open' || target !== card.openView) return false;
      opensCardTarget = true;
      continue;
    }
    if (
      !pages.has(view) ||
      !pluginSdkCapabilitySchema.safeParse({ action, target }).success
    )
      return false;
    sources.add(view);
    if (action === 'views.open') {
      if (!pages.has(target)) return false;
    } else if (action === 'host.call') {
      hostCall = true;
    } else {
      taskPermission = true;
      if (target !== PLUGIN_SQUARES_TARGET) return false;
      if (action === 'services.call') call = true;
      if (action === 'tasks.observe' && view === card?.openView)
        observesCardTask = true;
    }
  }
  return (
    (call || (hostCall && !taskPermission && !card)) &&
    (!card || (opensCardTarget && observesCardTask)) &&
    sources.size === sdk.views.length &&
    sdk.views.every((view) => sources.has(view))
  );
}

// Only a new, explicit declaration opts into this path. Neither a service
// name, an SDK version nor a legacy permissions array can enable a bridge.
export function projectPluginSdk(
  m: PluginManifest,
): PluginPackageSdk | undefined {
  const permissions = m.permissions ?? [];
  if (!m.hostedOperations && !permissions.some((p) => p.action === 'host.call'))
    return undefined;
  const progressView = m.hostedOperations?.[0]?.progressView;
  if (m.hostedOperations)
    check(
      permissions.some(
        (p) =>
          p.action === 'services.call' && p.target === PLUGIN_SQUARES_TARGET,
      ),
      'reference',
    );
  const { sidebar, chat } = m.entrypoints ?? {};
  const panels = chat?.panels ?? [];
  const cards = chat?.cards ?? [];
  check(m.sdkMajor === 1 && m.entrypoints, 'reference');
  // Remote read tools have no panel of their own. Only the explicitly named
  // sidebar receives the host bridge; chat.tools never acquires SDK grants.
  if (chat && !panels.length)
    check(
      sidebarHostOnly(sidebar?.view ?? null, permissions) &&
        !m.hostedOperations &&
        !m.services?.length &&
        !m.bindings?.length &&
        !m.fileScopes?.length &&
        !m.skills?.length &&
        m.views.every((v) => v.surface === 'workspace' && v.kind === 'page') &&
        validReadReferences({
          mcp: m.mcp,
          tools: m.tools,
          chatTools: chat.tools,
        }),
      'reference',
    );
  check(
    !m.services?.some(
      (s) =>
        s.id === PLUGIN_SQUARES_TARGET.split('.')[0] ||
        (s.kind === 'file' &&
          progressView &&
          s.operations.some((op) => op.progressView === progressView)),
    ),
    'reference',
  );
  const taskCards: PluginPackageSdk['taskCards'] = [];
  if (progressView) {
    const v = m.views.find((v) => v.id === progressView);
    check(
      cards.length === 1 &&
        cards[0] === progressView &&
        v?.kind === 'declarative' &&
        v.surface === 'message' &&
        v.component === 'taskCard' &&
        v.openView &&
        panels.includes(v.openView),
      'reference',
    );
    taskCards.push({
      target: PLUGIN_SQUARES_TARGET,
      view: progressView,
      openView: v.openView,
    });
  } else check(!cards.length, 'reference');

  const views: string[] = [];
  for (const v of m.views) {
    if (v.id !== sidebar?.view && !panels.includes(v.id)) continue;
    check(
      v.kind === 'page' &&
        v.surface === 'workspace' &&
        v.source.type === 'bundle' &&
        !v.requiresService,
      'reference',
    );
    if (permissions.some((p) => p.view === v.id)) views.push(v.id);
  }
  const result = pluginPackageSdkSchema.safeParse({
    sdkMajor: 1,
    views,
    chatPanels: panels,
    taskCards,
  });
  check(
    result.success &&
      validHostedPermissions(result.data, sidebar?.view ?? null, permissions),
    'reference',
  );
  return result.data;
}
