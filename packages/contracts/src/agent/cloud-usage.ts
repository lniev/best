import { z } from 'zod';
import { agentUsageSchema } from './local-agent.js';

// Keep data-usage readable by clients that validate the original v1 fields.
// A single optional speed frame immediately precedes its usage report.
export const cloudUsageFrameSchema = z.strictObject({
  type: z.literal('data-usage'),
  data: agentUsageSchema.omit({
    scope: true,
    estimated: true,
    tokensPerSecond: true,
  }),
});
export const cloudSpeedFrameSchema = z.strictObject({
  type: z.literal('data-output-speed'),
  data: agentUsageSchema.shape.tokensPerSecond.unwrap(),
});
