import { z } from 'zod';
import { pluginReadAtSchema, pluginReadLinkSchema } from './plugin-read.js';
import { mcpInvocationSchema, mcpResultSchema } from './mcp.js';

// Private desktop Main → Best. Never expose the device credential to the UI.
export const LOCAL_PLUGIN_TOOLS_PATH = '/api/agent/local-plugin-tools';
export const LOCAL_PLUGIN_TOOLS_MAX_BYTES = 512 * 1024;

const binding = {
  deviceId: z.uuid(),
  deviceSecret: z.string().regex(/^[a-f0-9]{64}$/),
};
const argumentsSchema = mcpInvocationSchema.shape.arguments;

export const localPluginRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ ...binding, op: z.literal('list') }),
  z.strictObject({
    ...binding,
    op: z.literal('call'),
    at: pluginReadAtSchema,
    link: pluginReadLinkSchema,
    args: argumentsSchema,
  }),
]);
export type LocalPluginRequest = z.infer<typeof localPluginRequestSchema>;

const pluginToolName = z.string().min(1).max(128);

export const localPluginDirectorySchema = z
  .strictObject({
    tools: z
      .array(
        z.strictObject({
          at: pluginReadAtSchema,
          link: pluginReadLinkSchema,
          pluginName: pluginToolName,
          name: pluginToolName,
          inputSchema: z.record(z.string(), z.unknown()),
          description: z.string().max(4096).optional(),
        }),
      )
      .max(64),
  })
  .refine(({ tools }) => new Set(tools.map(({ link }) => link.linkId)).size === tools.length);
export type LocalPluginDirectory = z.infer<typeof localPluginDirectorySchema>;

export const localPluginOutputSchema = z.strictObject({
  output: mcpResultSchema.shape.output,
});
export type LocalPluginOutput = z.infer<typeof localPluginOutputSchema>;

export const pluginToolInputShape = {
  op: z.enum(['list', 'call']),
  linkId: z.uuid().optional(),
  args: z.record(z.string(), z.json()).optional(),
};

export const pluginToolInputSchema = z
  .strictObject(pluginToolInputShape)
  .superRefine((value, ctx) => {
    if (value.op === 'list') {
      if (value.linkId !== undefined)
        ctx.addIssue({ code: 'custom', path: ['linkId'], message: 'list 操作不接受 linkId' });
      if (value.args !== undefined)
        ctx.addIssue({ code: 'custom', path: ['args'], message: 'list 操作不接受 args' });
      return;
    }
    if (value.linkId === undefined)
      ctx.addIssue({ code: 'custom', path: ['linkId'], message: 'call 操作必须提供 linkId' });
    if (value.args === undefined) {
      ctx.addIssue({ code: 'custom', path: ['args'], message: 'call 操作必须提供 args' });
      return;
    }
    if (!argumentsSchema.safeParse(value.args).success)
      ctx.addIssue({ code: 'custom', path: ['args'], message: 'args 超出大小限制或格式无效' });
  });
export type PluginToolInput = z.infer<typeof pluginToolInputSchema>;
