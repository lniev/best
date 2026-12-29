import type { PluginManifest } from './manifest.js';

export const legacyReadFeatures = ['chat', 'tools', 'mcp'] as const;

export function hasLegacyReadFeatures(unsupported: string[]) {
  return (
    unsupported.length === legacyReadFeatures.length &&
    legacyReadFeatures.every((key, i) => unsupported[i] === key)
  );
}

// Validate the same remote tool references in a manifest and in its v2
// projection. Neither a tool name nor an SDK grant supplies a connection.
export function validReadReferences({
  mcp,
  tools,
  chatTools,
}: Pick<PluginManifest, 'mcp' | 'tools'> & { chatTools?: string[] }) {
  if (!mcp?.length || !tools?.length || !chatTools?.length) return false;
  const slots = new Set(mcp.map(({ id }) => id));
  const refs = new Set(tools.map(({ id }) => id));
  const used = new Set(tools.map(({ binding }) => binding));
  const targets = new Set(
    tools.map(({ binding, name }) => binding + ':' + name),
  );
  return (
    slots.size === mcp.length &&
    refs.size === tools.length &&
    targets.size === tools.length &&
    used.size === slots.size &&
    tools.every(({ binding }) => slots.has(binding)) &&
    chatTools.length === refs.size &&
    chatTools.every((id) => refs.has(id))
  );
}
