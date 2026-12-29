import type { Conversation } from '../../../generated/prisma/client.js';

type Binding = Pick<Conversation, 'modelId'> &
  Partial<Pick<Conversation, 'creationModelId'>>;

// Rows written before per-turn models all used the creation model. Preserve
// that identity once the conversation starts pointing at a different model.
export function originalModel(binding: Binding) {
  return binding.creationModelId ?? binding.modelId;
}

export function switchModel(binding: Binding, modelId: string) {
  return modelId === binding.modelId
    ? {}
    : { modelId, creationModelId: originalModel(binding) };
}
