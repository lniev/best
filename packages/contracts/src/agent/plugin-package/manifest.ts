import { z } from 'zod';
import { pluginHostActionSchema } from '../plugin-host.js';
import { looksSensitive } from '../skill-files.js';
import {
  acyclicViewLinks,
  hostedOperation,
  identifier as id,
  identifiers as ids,
  projectPluginSdk,
} from './hosted.js';
import {
  check,
  checkPath,
  pluginPackageRole,
  PluginPackageError,
  PLUGIN_PACKAGE_LIMITS,
  readText,
} from './files.js';

// Compatibility level of Best's plugin host, independent of app build numbers.
export const PLUGIN_HOST_VERSION = '1.0.0';
const version = z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/);

export function comparePluginVersions(left: string, right: string) {
  check(
    version.safeParse(left).success && version.safeParse(right).success,
    'manifest',
  );
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

const label = z
  .string()
  .min(1)
  .refine(
    (s) =>
      s === s.trim() &&
      !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s) &&
      !looksSensitive(s),
  );
const name = label.max(64);
const path = z.string().max(PLUGIN_PACKAGE_LIMITS.pathLength);
const route = path
  .regex(/^\/[a-zA-Z0-9_~./-]*$/)
  .refine(
    (s) =>
      !s.includes('//') && !s.split('/').some((p) => p === '.' || p === '..'),
  );

const source = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('bundle'), path }),
  z.strictObject({ type: z.literal('deployed'), binding: id, path: route }),
  z.strictObject({ type: z.literal('service'), service: id, path: route }),
]);

const view = z.discriminatedUnion('kind', [
  z.strictObject({
    id,
    surface: z.enum(['workspace', 'message']),
    kind: z.literal('page'),
    source,
    requiresService: id.optional(),
  }),
  z.strictObject({
    id,
    surface: z.enum(['workspace', 'message']),
    kind: z.literal('declarative'),
    component: z.enum(['summaryCard', 'taskCard']),
    openView: id.optional(),
  }),
]);

const operation = z.strictObject({
  id,
  inputScope: id,
  mode: z.literal('task'),
  result: z.literal('localRef'),
  progressView: id.optional(),
});
const serviceFields = {
  id,
  target: z.string().regex(/^[a-z][a-z0-9]{0,30}-[a-z0-9_]{1,32}$/),
  entry: path,
};
const service = z.discriminatedUnion('kind', [
  z.strictObject({ ...serviceFields, kind: z.literal('web') }),
  z.strictObject({
    ...serviceFields,
    kind: z.literal('file'),
    operations: z.array(operation).min(1).max(64),
  }),
]);

const permission = z.strictObject({
  view: id,
  action: z.enum([
    'host.call',
    'pages.open',
    'views.open',
    'services.start',
    'files.selectRead',
    'services.call',
    'tasks.observe',
    'tasks.cancel',
    'tasks.readResult',
  ]),
  target: z.string().max(129),
});

const chat = z
  .strictObject({
    tools: ids.optional(),
    cards: ids.optional(),
    panels: ids.optional(),
  })
  .refine((v) => v.tools?.length || v.cards?.length || v.panels?.length);

export const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  name,
  packageVersion: version,
  minHostVersion: version.optional(),
  sdkMajor: z.int().positive().optional(),
  hostedOperations: z.array(hostedOperation).length(1).optional(),
  description: label.max(512).optional(),
  icon: path.optional(),
  views: z.array(view).min(1).max(64),
  entrypoints: z
    .strictObject({
      sidebar: z.strictObject({ view: id }).optional(),
      chat: chat.optional(),
    })
    .refine((v) => v.sidebar || v.chat)
    .optional(),
  bindings: z
    .array(z.strictObject({ id, kind: z.literal('page'), label: name }))
    .max(64)
    .optional(),
  fileScopes: z
    .array(
      z.strictObject({
        id,
        count: z.int().positive(),
        mode: z.literal('read'),
        extensions: z
          .array(z.string().regex(/^\.[a-z0-9]{1,16}$/))
          .min(1)
          .max(64)
          .refine((items) => new Set(items).size === items.length),
      }),
    )
    .max(64)
    .optional(),
  services: z.array(service).max(64).optional(),
  permissions: z.array(permission).max(256).optional(),
  skills: z
    .array(z.strictObject({ id, path, requiresTools: ids.optional() }))
    .max(64)
    .optional(),
  tools: z
    .array(
      z.strictObject({
        id,
        binding: id,
        name: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/),
      }),
    )
    .max(64)
    .optional(),
  mcp: z
    .array(z.strictObject({ id, label: name, transport: z.literal('remote') }))
    .max(64)
    .optional(),
});

export type PluginManifest = z.infer<typeof manifestSchema>;

function index<T extends { id: string }>(items: T[] = []) {
  const map = new Map(items.map((item) => [item.id, item]));
  check(map.size === items.length, 'reference');
  return map;
}

function checkReferences(m: PluginManifest) {
  const views = index(m.views);
  const services = index(m.services);
  const scopes = index(m.fileScopes);
  const bindings = index(m.bindings);
  const tools = index(m.tools);
  const mcp = index(m.mcp);
  const skills = index(m.skills);
  const operations = new Set<string>();
  if (m.icon !== undefined)
    check(pluginPackageRole(m.icon) === 'image', 'role');

  const sidebar = m.entrypoints?.sidebar;
  const chat = m.entrypoints?.chat;
  if (sidebar)
    check(views.get(sidebar.view)?.surface === 'workspace', 'reference');
  for (const tool of chat?.tools ?? []) check(tools.has(tool), 'reference');
  for (const panel of chat?.panels ?? [])
    check(views.get(panel)?.surface === 'workspace', 'reference');
  for (const card of chat?.cards ?? []) {
    const v = views.get(card);
    check(v?.surface === 'message', 'reference');
    if (v.kind === 'declarative' && v.openView)
      check(chat?.panels?.includes(v.openView), 'reference');
  }

  for (const v of views.values()) {
    if (v.kind === 'declarative') {
      // Only a message card can point to a workspace, so cycles are impossible.
      if (v.openView)
        check(
          v.surface === 'message' &&
            views.get(v.openView)?.surface === 'workspace',
          'reference',
        );
      continue;
    }
    if (v.requiresService) check(services.has(v.requiresService), 'reference');
    const src = v.source;
    if (src.type === 'bundle')
      check(pluginPackageRole(src.path) === 'page', 'role');
    if (src.type === 'deployed')
      check(bindings.has(src.binding) && !v.requiresService, 'reference');
    if (src.type === 'service')
      check(
        services.get(src.service)?.kind === 'web' &&
          v.requiresService === src.service,
        'reference',
      );
  }
  for (const s of services.values()) {
    checkPath(s.entry);
    check(s.entry.startsWith('services/'), 'path');
    if (s.kind !== 'file') continue;
    for (const op of index(s.operations).values()) {
      check(scopes.has(op.inputScope), 'reference');
      if (op.progressView) {
        const progress = views.get(op.progressView);
        check(
          progress?.surface === 'message' &&
            progress.kind === 'declarative' &&
            progress.component === 'taskCard',
          'reference',
        );
      }
      operations.add(s.id + '.' + op.id);
    }
  }
  for (const t of tools.values()) check(mcp.has(t.binding), 'reference');
  for (const s of skills.values()) {
    checkPath(s.path);
    check(/^skills\/[^/]+$/.test(s.path), 'path');
    for (const tool of s.requiresTools ?? [])
      check(tools.has(tool), 'reference');
  }

  for (const op of m.hostedOperations ?? []) {
    check(!operations.has(op.target), 'reference');
    operations.add(op.target);
  }
  const grants = new Set<string>();
  for (const { view, action, target } of m.permissions ?? []) {
    const v = views.get(view);
    const key = JSON.stringify([view, action, target]);
    check(v && !grants.has(key), 'reference');
    grants.add(key);
    switch (action) {
      case 'host.call':
        check(
          m.sdkMajor === 1 &&
            v.kind === 'page' &&
            v.surface === 'workspace' &&
            v.source.type === 'bundle' &&
            !v.requiresService &&
            pluginHostActionSchema.safeParse(target).success,
          'reference',
        );
        break;
      case 'views.open':
        check(
          views.get(target)?.surface === 'workspace' &&
            view !== target &&
            (v.kind !== 'declarative' || v.openView === target),
          'reference',
        );
        break;
      case 'pages.open':
        check(
          v.kind === 'page' &&
            ((v.source.type === 'deployed' && v.source.binding === target) ||
              (v.source.type === 'service' && v.source.service === target)),
          'reference',
        );
        break;
      case 'services.start':
        check(v.kind === 'page' && v.requiresService === target, 'reference');
        break;
      case 'files.selectRead':
        check(scopes.has(target), 'reference');
        break;
      default:
        check(operations.has(target), 'reference');
    }
  }
  check(acyclicViewLinks(m.permissions ?? []), 'reference');
}

// JSON.parse validates the full grammar first. Then walk the original tokens
// before trusting the parsed values: escapes can hide duplicates and fractions
// can round to an integer. No YAML extensions or recursive descent here.
function parseJson(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PluginPackageError('json');
  }
  const stack: Set<string>[] = [];
  for (const [token] of text.matchAll(
    /"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|[-0-9][0-9.eE+-]*/g,
  )) {
    if (token === '{' || token === '[') {
      check(stack.length < 16, 'json');
      stack.push(new Set());
    } else if (token === '}' || token === ']') stack.pop();
    else if (token.endsWith(':')) {
      const key: string = JSON.parse(token.slice(0, -1));
      const seen = stack[stack.length - 1];
      check(key !== '__proto__' && !seen.has(key), 'key');
      seen.add(key);
    } else if (!token.startsWith('"')) check(/^\d+$/.test(token), 'json');
  }
  return value;
}

export function parsePluginDefinition(bytes: Uint8Array) {
  const data = parseJson(readText(bytes, PLUGIN_PACKAGE_LIMITS.manifestBytes));
  if (data && typeof data === 'object' && 'schemaVersion' in data)
    check(data.schemaVersion === 1, 'schema');
  const parsed = manifestSchema.safeParse(data);
  check(parsed.success, 'manifest');
  checkReferences(parsed.data);
  return { manifest: parsed.data, sdk: projectPluginSdk(parsed.data) };
}

export function parsePluginManifest(bytes: Uint8Array): PluginManifest {
  return parsePluginDefinition(bytes).manifest;
}
