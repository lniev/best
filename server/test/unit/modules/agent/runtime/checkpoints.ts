import { MemorySaver } from '@langchain/langgraph-checkpoint';
import {
  createAttempt,
  type CheckpointAttempt,
} from '../../../../../src/modules/agent/checkpoint/checkpoint.service.js';

export function checkpoints(saver = new MemorySaver()) {
  return {
    open: async (input: CheckpointAttempt) => createAttempt(saver, input),
  };
}
