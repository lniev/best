import { z } from 'zod';
import { automationResultSchema, automationSpecSchema } from './automation.js';

const id = z.uuid();
const option = z.strictObject({ id: z.string(), name: z.string() });
export const automationDesktopSchema = z.strictObject({
  deviceId: id,
  projects: z.array(option),
  agents: z.array(option),
});
export type AutomationDesktop = z.infer<typeof automationDesktopSchema>;

// The renderer cannot choose an executable, path, command or prompt when
// executing a lease. Main resolves it directly against the signed-in service.
export const automationBridgeRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('prepare'), spec: automationSpecSchema }),
  z.strictObject({
    op: z.literal('commit'),
    subscriptionId: id,
    ticket: id,
  }),
  z.strictObject({ op: z.literal('execute'), id, token: id }),
]);
export type AutomationBridgeRequest = z.infer<
  typeof automationBridgeRequestSchema
>;
export const automationBridgeReplySchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list'), desktop: automationDesktopSchema }),
  z.strictObject({ op: z.literal('prepare'), ticket: id }),
  z.strictObject({ op: z.literal('commit') }),
  z.strictObject({ op: z.literal('execute'), output: automationResultSchema }),
]);
export type AutomationBridgeReply = z.infer<typeof automationBridgeReplySchema>;
export interface AutomationBridge {
  request(
    userId: number,
    request: AutomationBridgeRequest,
  ): Promise<AutomationBridgeReply>;
}
