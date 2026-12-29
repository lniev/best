import { z } from 'zod';

// Cloud threads are re-read under the user's existing history permissions.
// Local predictions must specify an available model, never the default chat route.
export const promptSuggestionSchema = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('cloud'),
    conversationId: z.uuid(),
    messageId: z.uuid(),
    modelId: z.uuid().optional(),
  }),
  z.strictObject({
    source: z.literal('local'),
    modelId: z.uuid(),
    prompt: z.string().trim().min(1).max(1200),
    answer: z.string().trim().min(1).max(2400),
  }),
]);
export type PromptSuggestionInput = z.infer<typeof promptSuggestionSchema>;

export const suggestedPromptSchema = z.strictObject({
  suggestion: z.string().min(1).max(180).nullable(),
});

export const nativeSuggestionSchema = z.strictObject({
  userId: z.int().positive(),
  taskId: z.uuid(),
  op: z.enum(['read', 'cancel']),
});
export type NativeSuggestion = z.infer<typeof nativeSuggestionSchema>;

// Adapted from Orca's agent-session-prompt-suggestion-text.ts (MIT).
export function readPromptSuggestionText(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const text = input
    .trim()
    .replace(/^[“"](.+)[”"]$/u, '$1')
    .trim();
  if (
    !text ||
    text.length > 180 ||
    /[\p{Cc}\p{Cf}]|^(?:NO_PREDICTION|null|undefined|[/{#<`@]|\[|(?:suggestion|建议)[：:])/iu.test(
      text,
    )
  )
    return null;
  return text;
}
