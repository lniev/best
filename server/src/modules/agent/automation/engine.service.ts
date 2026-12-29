import { randomUUID } from 'node:crypto';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  automationSpecSchema,
  cloudAttachmentSchema,
  ErrorCode,
  type AutomationProposal,
  type AutomationResult,
  type AutomationSpec,
  type AutomationSubscription,
  type CloudAttachment,
} from '@best/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { ModelCatalogService } from '../../admin/model/model-catalog.service.js';
import { CloudFileService } from '../files/cloud-file.service.js';
import {
  ModelError,
  ModelService,
  type ModelReference,
} from '../model/model.service.js';
import { BoundChatModel } from '../model/bound-chat-model.js';
import { SkillService } from '../skill/skill.service.js';
import { McpCatalogService } from '../mcp/catalog/index.js';
import {
  readSource,
  validateSource,
  type AutomationContext,
} from './engine-mcp.js';
import {
  draftRequest,
  material,
  missingData,
  parseResult,
  proposalInstruction,
  resultInstruction,
} from './engine-prompts.js';

type Inputs = {
  attachments?: CloudAttachment[];
  skill?: { id: string; version: number; instructions: string };
  source?: Awaited<ReturnType<typeof readSource>>;
};

function readJson(text: string): unknown {
  const json =
    text.trim().match(/^```(?:json)?\s*([\s\S]+?)\s*```$/iu)?.[1] ?? text;
  try {
    return JSON.parse(json, (_key, value: unknown) => {
      if (typeof value === 'string' && /[\0\p{Cs}]/u.test(value))
        throw new Error();
      return value;
    });
  } catch {
    throw new ModelError('upstream');
  }
}

@Injectable()
export class AutomationEngine {
  constructor(
    @Inject(PrismaService) private readonly db: PrismaService,
    @Inject(ModelCatalogService) private readonly catalog: ModelCatalogService,
    @Inject(ModelService) private readonly models: ModelService,
    @Inject(CloudFileService) private readonly files: CloudFileService,
    @Inject(SkillService) private readonly skills: SkillService,
    @Optional()
    @Inject(McpCatalogService)
    private readonly mcp?: McpCatalogService,
  ) {}

  validateSource(userId: number, spec: AutomationSpec): Promise<void> {
    return validateSource(this.mcp, userId, spec);
  }

  async propose(
    userId: number,
    text: string,
    timezone: string,
    subscriptions: AutomationSubscription[],
    signal: AbortSignal,
    subscriptionId?: string,
    draft?: AutomationSpec,
  ): Promise<AutomationProposal> {
    signal.throwIfAborted();
    const request = draftRequest(
      text,
      timezone,
      subscriptions,
      subscriptionId,
      draft,
    );
    const model = await this.reference(userId);
    const value = await this.complete(
      userId,
      model,
      signal,
      proposalInstruction,
      request.input,
      2048,
    );
    return request.resolve(value);
  }

  async run(
    userId: number,
    spec: AutomationSpec,
    recent: AutomationResult[],
    signal: AbortSignal,
    deferArchive = false,
    context?: AutomationContext,
  ): Promise<AutomationResult> {
    signal.throwIfAborted();
    if (
      !automationSpecSchema.safeParse(spec).success ||
      spec.executor !== 'cloud'
    )
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const model = await this.reference(userId, spec.modelId);
    const inputs = await this.inputs(userId, spec, signal);
    inputs.source = await readSource(
      this.db,
      this.mcp,
      userId,
      spec,
      context,
      signal,
    );
    const { evidence, supplied } = material(
      spec,
      inputs.attachments ?? [],
      inputs.source?.text,
    );
    if (!supplied && spec.kind !== 'learn' && spec.kind !== 'review')
      return missingData(spec.name);
    const payload = {
      name: spec.name,
      instruction: spec.prompt,
      sources: spec.sources,
      untrustedToolData: inputs.source?.text,
      method: inputs.skill?.instructions,
      localTime: new Date().toLocaleString('zh-CN', {
        timeZone: spec.timezone,
        hour12: false,
      }),
      timezone: spec.timezone,
      previous: recent.slice(0, 6).map(({ title, summary, body }) => ({
        title,
        summary,
        ...(spec.kind === 'review' && { excerpt: body.slice(0, 500) }),
      })),
    };
    const value = await this.complete(
      userId,
      model,
      signal,
      resultInstruction(spec.kind),
      payload,
      6144,
      inputs,
      spec.fileIds,
    );
    await inputs.source?.check(signal);
    const result = parseResult(value, evidence, recent, spec.kind, spec.action === 'alert');
    if (deferArchive || spec.storage !== 'cloud') return result;
    return this.db.$transaction((tx) =>
      this.archive(tx, userId, result, signal),
    );
  }

  // Called within the scheduler's fenced completion transaction, so rolling
  // back a stale attempt also rolls back its file and quota accounting.
  async archive(
    tx: Prisma.TransactionClient,
    userId: number,
    result: AutomationResult,
    signal: AbortSignal,
  ): Promise<AutomationResult> {
    signal.throwIfAborted();
    const stem = result.title
      .replace(/[\\/:*?"<>|\p{C}]/gu, ' ')
      .trim()
      .replace(/^[.\s]+/u, '');
    const fileName = (stem || '订阅内容') + '.md';
    const attachment = cloudAttachmentSchema.safeParse({
      name: fileName,
      kind: 'text',
      text: result.body,
    });
    if (!attachment.success)
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const [fileId] = await this.files.save(
      tx,
      userId,
      [attachment.data],
      'generated',
    );
    signal.throwIfAborted();
    if (!fileId) throw new BusinessException(ErrorCode.CONFLICT);
    return { ...result, fileId, fileName };
  }

  private reference(userId: number, modelId?: string) {
    return this.db.$transaction((tx) =>
      this.catalog.resolveModel(tx, userId, modelId),
    );
  }

  private async inputs(
    userId: number,
    spec: AutomationSpec,
    signal: AbortSignal,
  ): Promise<Inputs> {
    signal.throwIfAborted();
    const id = spec.skillId;
    const ids = spec.fileIds;
    const { ref, attachments } = await this.db.$transaction(async (tx) => ({
      ref: id
        ? await tx.personalSkill.findFirst({
            where: { id, userId, deletedAt: null, current: { enabled: true } },
            select: { id: true, version: true },
          })
        : undefined,
      attachments: ids?.length
        ? await this.files.load(tx, userId, ids)
        : undefined,
    }));
    signal.throwIfAborted();
    if (id && !ref) throw new BusinessException(ErrorCode.FORBIDDEN);
    // This is a manual binding. Never auto-load another skill or a tool
    // named by its manifest. Package instructions use the existing reader.
    const skill = ref
      ? await this.skills.loadSkill(userId, ref, false, signal)
      : undefined;
    signal.throwIfAborted();
    return { skill, attachments };
  }

  private async complete(
    userId: number,
    reference: ModelReference,
    signal: AbortSignal,
    instruction: string,
    data: unknown,
    maxTokens: number,
    inputs: Inputs = {},
    fileIds?: string[],
  ) {
    signal.throwIfAborted();
    const questionId = randomUUID();
    // Use the same context budget, attachment serialization and stream
    // terminator checks as temporary chat. No fabricated chat or login.
    const model = new BoundChatModel(
      {
        streamStep: (step) =>
          this.models.streamStep({
            ...step,
            beforeSend: async (_requested, _messages, active) => {
              active.throwIfAborted();
              const live = await this.db.$transaction(async (tx) => {
                const current = await this.catalog.resolveModel(
                  tx,
                  userId,
                  reference.id,
                );
                if (fileIds?.length) {
                  const count = await tx.cloudFile.count({
                    where: { userId, id: { in: fileIds } },
                  });
                  if (count !== fileIds.length)
                    throw new BusinessException(ErrorCode.NOT_FOUND);
                }
                if (inputs.skill) {
                  const { id, version } = inputs.skill;
                  const present = await tx.personalSkill.findFirst({
                    where: {
                      id,
                      version,
                      userId,
                      deletedAt: null,
                      current: { enabled: true },
                    },
                    select: { id: true },
                  });
                  if (!present)
                    throw new BusinessException(ErrorCode.FORBIDDEN);
                }
                return current;
              });
              if (
                live.id !== reference.id ||
                live.providerId !== reference.providerId ||
                live.modelKey !== reference.modelKey ||
                live.maxOutputTokens !== reference.maxOutputTokens
              )
                throw new ModelError('unavailable');
              await inputs.source?.check(active);
              active.throwIfAborted();
              return () => active.throwIfAborted();
            },
          }),
      },
      {
        ...reference,
        maxOutputTokens: Math.min(
          reference.maxOutputTokens ?? maxTokens,
          maxTokens,
        ),
      },
      [],
      signal,
      { questionId, attachments: inputs.attachments },
    );
    const messages = [
      new SystemMessage(instruction),
      new HumanMessage({ content: JSON.stringify(data), id: questionId }),
    ];
    let text = '';
    for await (const chunk of model._streamResponseChunks(messages, {
      signal,
    })) {
      signal.throwIfAborted();
      text += chunk.text;
      if (text.length > 68_000) throw new ModelError('upstream');
    }
    signal.throwIfAborted();
    return readJson(text);
  }
}
