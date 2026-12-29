import { randomUUID } from 'node:crypto';
import type { ChatMessage, Conversation } from '@best/contracts';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import {
  type CheckpointService,
  createAttempt,
} from '../src/modules/agent/checkpoint/checkpoint.service.js';
import type {
  ConversationService,
  SkillSelection,
} from '../src/modules/agent/conversation/conversation.service.js';
import { ZevService } from '../src/modules/agent/decision/zev.service.js';
import {
  type ModelMessage,
  ModelService,
} from '../src/modules/agent/model/model.service.js';
import type { AgentHistory } from '../src/modules/agent/runtime/deep-agent.service.js';
import type { SkillService } from '../src/modules/agent/skill/skill.service.js';

export function chatFixture() {
  const now = new Date().toISOString();
  const conversation: Conversation = {
    id: randomUUID(),
    modelId: randomUUID(),
    title: '新对话',
    pinnedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const input = { clientMessageId: randomUUID(), content: '  hello  ' };
  const message: ChatMessage = {
    id: randomUUID(),
    role: 'assistant',
    parentId: randomUUID(),
    conversationId: conversation.id,
    clientMessageId: input.clientMessageId,
    content: '',
    status: 'generating',
    createdAt: now,
    updatedAt: now,
  };
  const previousAssistantId: string = randomUUID();
  const previous = {
    assistantId: previousAssistantId,
    question: 'previous',
    answer: 'answer',
    callIds: [],
  };
  const generation = {
    kind: 'started' as const,
    selection: { mode: 'auto', content: input.content } as SkillSelection,
    reference: {
      id: conversation.modelId,
      providerId: 'fixture',
      modelKey: 'synthetic-chat',
      maxOutputTokens: 1024,
    },
    message,
    question: input.content,
    previousAssistantId,
    history: {
      recordCall: vi.fn<AgentHistory['recordCall']>(async () => {
        throw new Error('Unexpected business tool in plain chat');
      }),
      refresh: vi.fn<AgentHistory['refresh']>().mockResolvedValue(undefined),
      restore: vi.fn<AgentHistory['restore']>().mockResolvedValue([previous]),
    },
    loadHistory: vi.fn<() => Promise<ModelMessage[]>>().mockResolvedValue([
      { role: 'user' as const, content: 'previous' },
      { role: 'assistant' as const, content: 'answer' },
    ]),
    checkpoint: vi
      .fn<(text: string) => Promise<boolean>>()
      .mockResolvedValue(true),
    finish: vi
      .fn<
        (
          status: 'completed' | 'stopped' | 'failed',
          text: string,
        ) => Promise<boolean>
      >()
      .mockResolvedValue(true),
  };
  const saver = new MemorySaver();
  const checkpoints = {
    open: vi
      .fn<CheckpointService['open']>()
      .mockImplementation(async (attempt) => createAttempt(saver, attempt)),
    deleteThread: vi.fn<CheckpointService['deleteThread']>(),
  };
  const conversations = {
    createConversation: vi
      .fn<ConversationService['createConversation']>()
      .mockResolvedValue(conversation),
    listConversations: vi
      .fn<ConversationService['listConversations']>()
      .mockResolvedValue({ list: [conversation], nextCursor: null }),
    getConversation: vi
      .fn<ConversationService['getConversation']>()
      .mockResolvedValue(conversation),
    updateConversation: vi.fn<ConversationService['updateConversation']>(),
    deleteConversation: vi.fn<ConversationService['deleteConversation']>(),
    listMessages: vi
      .fn<ConversationService['listMessages']>()
      .mockResolvedValue({ list: [message], nextCursor: null }),
    beginGeneration: vi
      .fn<ConversationService['beginGeneration']>()
      .mockImplementation(async (_, _id, _input, beforeStart) => {
        beforeStart(generation.reference);
        return generation;
      }),
  };
  const model = Object.assign(new ModelService(), {
    assertAvailable: vi.fn<ModelService['assertAvailable']>(),
    streamStep: vi
      .fn<ModelService['streamStep']>()
      .mockImplementation(async function* () {
        yield { type: 'text-delta', delta: '第一段' } as const;
        yield { type: 'text-delta', delta: '\n第二段' } as const;
        yield { type: 'finish', finishReason: 'stop' } as const;
      }),
  });
  const skills = {
    listCandidates: vi
      .fn<SkillService['listCandidates']>()
      .mockResolvedValue([]),
    loadSkill: vi.fn<SkillService['loadSkill']>(),
    getActivatedSkill: vi
      .fn<SkillService['getActivatedSkill']>()
      .mockImplementation(async (_, { id, version }) => ({
        id,
        version,
        requires: [],
        optional: [],
        referencePaths: [],
      })),
    readSkillResource: vi.fn<SkillService['readSkillResource']>(),
    canUseSkillTool: vi
      .fn<SkillService['canUseSkillTool']>()
      .mockResolvedValue(false),
    activateSkill: vi
      .fn<SkillService['activateSkill']>()
      .mockResolvedValue(undefined),
  };
  const zev = new ZevService();
  const shortlist = vi.spyOn(zev, 'shortlist').mockResolvedValue([]);
  return {
    conversation,
    checkpoints,
    saver,
    input,
    generation,
    conversations,
    model,
    skills,
    zev,
    shortlist,
  };
}
