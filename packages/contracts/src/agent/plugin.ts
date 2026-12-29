import { z } from 'zod';

const id = z.uuidv4().refine((value) => value === value.toLowerCase());
const positiveInt = z.int().positive().max(2_147_483_647);
const maxPins = 100;
const maxUrlLength = 2048;
const name = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) =>
      value === value.trim() &&
      value.length <= 64 &&
      !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value),
  );
const icon = z.enum(['calendar', 'globe', 'grid', 'book']).nullable();

const unsupportedHost =
  /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|arpa|onion|invalid|test|example|localdomain|alt|svc|nip\.io|sslip\.io|localtest\.me|lvh\.me)$/;

// Syntax only. The host must separately enforce allowed destinations, DNS,
// session isolation and navigation policy before loading any page.
export function parsePluginBinding(value: string) {
  if (value.length > maxUrlLength) return null;
  const parts =
    /^https:\/\/([a-zA-Z0-9.-]+)(?::443)?(\/[a-zA-Z0-9._~/-]*)?$/.exec(value);
  if (!parts) return null;
  const host = parts[1].toLowerCase();
  const path = parts[2] ?? '/';
  if (
    host.length > 253 ||
    !/\.[a-z]{2,63}$/.test(host) ||
    unsupportedHost.test(host) ||
    host
      .split('.')
      .some(
        (label) =>
          label.startsWith('xn--') ||
          !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
      ) ||
    path.includes('//') ||
    path.split('/').some((segment) => segment === '.' || segment === '..')
  )
    return null;
  const origin = 'https://' + host;
  return { url: origin + path, origin, path };
}

export const pluginBindingSchema = z
  .strictObject({
    url: z.string().max(maxUrlLength),
    origin: z.string(),
    path: z.string(),
  })
  .refine(({ url, origin, path }) => {
    const binding = parsePluginBinding(url);
    return (
      binding?.url === url && binding.origin === origin && binding.path === path
    );
  });
export type PluginBinding = z.infer<typeof pluginBindingSchema>;

export const pluginInputSchema = z.strictObject({
  name,
  url: z
    .string()
    .max(maxUrlLength)
    .refine((value) => parsePluginBinding(value) !== null),
  icon: icon.optional(),
});
export type PluginInput = z.infer<typeof pluginInputSchema>;

export const pluginParamsSchema = z.strictObject({ installationId: id });
export type PluginParams = z.infer<typeof pluginParamsSchema>;

export const pluginOperationParamsSchema = z.strictObject({ operationId: id });
export type PluginOperationParams = z.infer<typeof pluginOperationParamsSchema>;

export const resolvePluginSchema = z.strictObject({
  expectedVersion: positiveInt,
});
export type ResolvePlugin = z.infer<typeof resolvePluginSchema>;

export const pluginRefSchema = pluginParamsSchema.extend(
  resolvePluginSchema.shape,
);
export type PluginRef = z.infer<typeof pluginRefSchema>;

export const createPluginSchema = pluginOperationParamsSchema.extend(
  pluginInputSchema.shape,
);
export type CreatePlugin = z.infer<typeof createPluginSchema>;

export const removePluginSchema = pluginOperationParamsSchema.extend(
  resolvePluginSchema.shape,
);
export type RemovePlugin = z.infer<typeof removePluginSchema>;

export const replacePluginSchema = removePluginSchema.extend(
  pluginInputSchema.shape,
);
export type ReplacePlugin = z.infer<typeof replacePluginSchema>;

export const setPluginEnabledSchema = removePluginSchema.extend({
  enabled: z.boolean(),
});
export type SetPluginEnabled = z.infer<typeof setPluginEnabledSchema>;

export const replacePluginPinsSchema = pluginOperationParamsSchema.extend({
  expectedPinsVersion: positiveInt,
  pins: z
    .array(pluginRefSchema)
    .max(maxPins)
    .refine(
      (pins) =>
        new Set(pins.map((pin) => pin.installationId)).size === pins.length,
    ),
});
export type ReplacePluginPins = z.infer<typeof replacePluginPinsSchema>;

export const pluginInstallationSchema = pluginParamsSchema.extend({
  name,
  icon,
  binding: pluginBindingSchema,
  enabled: z.boolean(),
  version: positiveInt,
});
export type PluginInstallation = z.infer<typeof pluginInstallationSchema>;

export const pluginListSchema = z
  .strictObject({
    userId: positiveInt,
    catalogVersion: positiveInt,
    pinsVersion: positiveInt,
    list: z.array(pluginInstallationSchema),
    pinnedIds: z.array(id).max(maxPins),
  })
  .refine(({ catalogVersion, pinsVersion, list, pinnedIds }) => {
    // A disabled installation can retain a pin, but a removed one cannot.
    const ids = new Set(list.map((item) => item.installationId));
    return (
      pinsVersion <= catalogVersion &&
      list.every((item) => item.version <= catalogVersion) &&
      ids.size === list.length &&
      new Set(list.map((item) => item.binding.url)).size === list.length &&
      new Set(pinnedIds).size === pinnedIds.length &&
      pinnedIds.every((pin) => ids.has(pin))
    );
  });
export type PluginList = z.infer<typeof pluginListSchema>;

export const pluginReceiptSchema = pluginOperationParamsSchema.extend({
  userId: positiveInt,
  installationId: id.nullable(),
  catalogVersion: positiveInt,
});
export type PluginReceipt = z.infer<typeof pluginReceiptSchema>;

export const pluginTargetSchema = pluginInstallationSchema
  .pick({
    installationId: true,
    version: true,
    binding: true,
  })
  .extend({ userId: positiveInt });
export type PluginTarget = z.infer<typeof pluginTargetSchema>;
