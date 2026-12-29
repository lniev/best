import { z } from 'zod';
import { chatActivityPartSchema } from './chat-activity.js';

// Part IDs are scoped to a message. They never grant access to artifacts,
// approval callbacks or the underlying agent session.
const id = z.string().min(1).max(256);
const common = { id, sourceSeq: z.int().positive().optional() };
const text = z.string().max(1024 * 1024);
const name = z.string().min(1).max(1024);
const title = z.string().max(4096);
const status = z.enum([
  'pending', 'running', 'completed', 'failed', 'cancelled', 'denied', 'interrupted',
]);
const generated = z.boolean().optional();
const activity = chatActivityPartSchema.refine((part) => part.data.kind !== 'todo-list').optional();

export const messagePartSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...common, type: z.literal('markdown'), text }),
  z.strictObject({ ...common, type: z.literal('reasoning'), text, activity })
    .refine((part) => part.activity?.data.kind !== 'subagent'),
  z.strictObject({
    ...common, type: z.literal('todo-list'),
    activity: chatActivityPartSchema.refine((part) => part.data.kind === 'todo-list'),
  }).refine((part) => part.id === part.activity.id),
  z.strictObject({
    ...common, type: z.literal('tool'), title, status, activity,
    toolCallId: id.optional(), action: z.string().min(1).max(64).optional(),
  }).refine((part) => {
    const { activity } = part;
    if (activity?.data.kind !== 'subagent') return true;
    return part.id === activity.id && part.status === activity.data.status
      && part.title === activity.data.name && part.toolCallId === undefined && part.action === undefined;
  }),
  z.strictObject({
    ...common, type: z.literal('file'), name, artifactId: id.optional(),
    sizeBytes: z.int().nonnegative().optional(), generated,
  }),
  z.strictObject({ ...common, type: z.literal('image'), artifactId: id, name: name.optional(), generated }),
  z.strictObject({ ...common, type: z.literal('visualization'), artifactId: id, name, index: z.int().nonnegative() }),
  z.strictObject({ ...common, type: z.literal('file_changes'), changeSetId: id, files: z.array(name).max(128) }),
  z.strictObject({ ...common, type: z.literal('approval'), approvalId: id, title, status }),
  z.strictObject({ ...common, type: z.literal('notice'), text, level: z.enum(['info', 'error']).optional() }),
]);
export type MessagePart = z.infer<typeof messagePartSchema>;
export const messagePartsSchema = z.array(messagePartSchema).max(8192)
  .refine((parts) => new Set(parts.map((part) => part.id)).size === parts.length);

export const partMessageSchema = z.strictObject({
  id, role: z.enum(['user', 'assistant']), parts: messagePartsSchema,
});
export type PartMessage = z.infer<typeof partMessageSchema>;

export const messageEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('part.start'), part: messagePartSchema }),
  z.strictObject({ type: z.literal('part.delta'), id, from: z.int().nonnegative(), text }),
  z.strictObject({ type: z.literal('part.update'), part: messagePartSchema }),
]);
export type MessageEvent = z.infer<typeof messageEventSchema>;
