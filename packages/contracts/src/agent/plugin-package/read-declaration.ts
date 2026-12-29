import { z } from 'zod';
import { check } from './files.js';
import { identifier, identifiers } from './hosted.js';
import { manifestSchema } from './manifest.js';
import {
  hasLegacyReadFeatures,
  validReadReferences,
} from './read-references.js';
import {
  pluginPackageSummary,
  pluginPackageSummarySchema,
  projectSummary,
  type PluginPackageSummary,
} from './summary.js';
import type { PluginPackagePreview } from './validate.js';

// Reuse the author's strict v1 shapes. A slot and a wire name identify a
// candidate only. Neither is a connection, an enabled tool or a read grant.
export const pluginReadDeclarationSchema = z
  .strictObject({
    kind: z.literal('remote-read'),
    version: z.literal(1),
    mcp: manifestSchema.shape.mcp.unwrap().min(1),
    tools: manifestSchema.shape.tools.unwrap().min(1),
    chatTools: identifiers.min(1),
  })
  .refine(validReadReferences);
export type PluginReadDeclaration = z.infer<typeof pluginReadDeclarationSchema>;

export function validPluginReadSummary(
  item: PluginPackageSummary & { readDeclaration?: PluginReadDeclaration },
) {
  if (!item.readDeclaration) return true;
  return (
    !item.unsupported.length &&
    (item.kind === 'hybrid' || item.kind === 'chat') &&
    (item.sidebarView === null ||
      identifier.safeParse(item.sidebarView).success) &&
    (item.sdk !== undefined || !item.requestedPermissions.length)
  );
}

export const pluginRevisionSummarySchema = pluginPackageSummarySchema
  .safeExtend({ readDeclaration: pluginReadDeclarationSchema.optional() })
  .refine(validPluginReadSummary);
export type PluginRevisionSummary = z.infer<typeof pluginRevisionSummarySchema>;

export { legacyReadFeatures } from './read-references.js';

type Preview = Omit<PluginPackagePreview, 'files'>;

// A registered preview already carries its v2 read declaration. Validate it
// together with the SDK projection instead of discarding it in a v1 parse.
export function pluginRevisionSummary(
  preview: Preview & Pick<PluginRevisionSummary, 'readDeclaration'>,
): PluginRevisionSummary {
  const { readDeclaration } = preview;
  const summary = projectSummary(preview);
  return pluginRevisionSummarySchema.parse(
    readDeclaration === undefined ? summary : { ...summary, readDeclaration },
  );
}

// The legacy summary remains the default, even for identical package bytes.
// Only use this projection after full validation, for a versioned preview,
// its confirmed write or verification of a revision already in that branch.
export function pluginReadPackageSummary(p: Preview): PluginRevisionSummary {
  const original = pluginPackageSummary(p);
  const { mcp, tools, entrypoints, views } = p.manifest;
  const chat = entrypoints?.chat;
  const card = p.sdk?.taskCards[0]?.view;
  check(
    hasLegacyReadFeatures(original.unsupported) &&
      !views.some((v) => v.surface === 'message' && v.id !== card) &&
      (p.sdk || (!chat?.cards?.length && !chat?.panels?.length)),
    'reference',
  );
  const result = pluginRevisionSummarySchema.safeParse({
    ...original,
    unsupported: [],
    readDeclaration: {
      kind: 'remote-read',
      version: 1,
      mcp,
      tools,
      chatTools: chat?.tools,
    },
  });
  check(result.success, 'reference');
  return result.data;
}

// The discriminator comes from the immutable revision, never the client.
// Compare normalized schema outputs (JSONB may reorder object keys).
export function pluginPackageReadbackSummary(
  p: Preview,
  stored: unknown,
): PluginRevisionSummary {
  const parsed = pluginRevisionSummarySchema.safeParse(stored);
  check(parsed.success, 'integrity');
  const expected = parsed.data.readDeclaration
    ? pluginReadPackageSummary(p)
    : pluginPackageSummary(p);
  check(JSON.stringify(expected) === JSON.stringify(parsed.data), 'integrity');
  return expected;
}

// R3 independently checks the owner, live installation and exact bytes.
// Return detached declarations only, never a binding or permission.
export function readPluginToolDeclaration(
  revision: Readonly<{ source: string; state: string; summary: unknown }>,
): Pick<PluginReadDeclaration, 'kind' | 'tools' | 'mcp'> | null {
  if (revision.source !== 'directory' || revision.state !== 'live') return null;
  const parsed = pluginRevisionSummarySchema.safeParse(revision.summary);
  if (!parsed.success || !parsed.data.readDeclaration) return null;
  const { kind, tools, mcp } = parsed.data.readDeclaration;
  return { kind, tools, mcp };
}
