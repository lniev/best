import type {
  AgentUsage,
  CloudTurnControl,
  SendMessageDto,
  McpSelection,
  SendPluginMessage,
} from '@best/contracts';
import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  type OnModuleDestroy,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createUIMessageStreamResponse, type UIMessageChunk } from 'ai';
import {
  type AuthLogin,
  AuthSessionLifecycle,
} from '../../auth/auth-session-lifecycle.js';
import { ConversationService } from '../conversation/conversation.service.js';
import { ZevService } from '../decision/zev.service.js';
import {
  ModelError,
  ModelService,
  TURN_TIMEOUT_MS,
} from '../model/model.service.js';
import {
  type AgentInput,
  type AgentSkills,
  DeepAgentService,
} from '../runtime/deep-agent.service.js';
import { waitForOperation } from '../runtime/wait-for-operation.js';
import { SkillService } from '../skill/skill.service.js';
import type { RefreshActivity } from '../runtime/tool-activity.js';
import type { DeviceTurn } from '../mcp/device/index.js';
import { McpRunService, type McpChatContext } from '../tool/mcp-run.js';
import { PluginApprovalService } from '../mcp/approval/plugin-approval.service.js';
import type { PluginSession } from '../plugin/plugin-http.js';
import { PluginChatRun } from '../tool/plugin-chat-run.js';
import { CloudJobStore, type CloudJob } from './cloud-job-store.js';
import { CloudLease } from './cloud-lease.js';
import { CloudTurns } from './cloud-turns.js';
import {
  CloudComputerBroker,
  computerStopped,
  type ProjectClaim,
} from '../computer-use/broker.js';
import { ISOLATED_BROWSER_ID } from '@best/contracts';
import { isolatedDevice, openIsolatedBrowser } from '../browser/isolated.js';
import {
  createBrowserTurn,
  createComputerTurn,
  createProjectFileTurn,
} from '../computer-use/turn.js';
import { createChatParts } from './chat-parts.js';
import { turnUsage } from './turn-usage.js';
import { generationError } from './generation-error.js';
import { CloudFileQuotaException } from '../files/cloud-file.service.js';
import type { TurnFiles } from '../files/turn-files.js';
import { ExecutionImageService } from '../execution-images/execution-image.service.js';

type Generation = Extract<
  Awaited<ReturnType<ConversationService['beginGeneration']>>,
  { kind: 'started' }
> & {
  mcpSelection?: McpSelection;
  skillActivated?: boolean;
  bindMcp?: (
    login: McpChatContext['login'],
    device: DeviceTurn | undefined,
    signal: AbortSignal,
  ) => void;
  openFiles?: (signal: AbortSignal) => Promise<TurnFiles>;
};
const streamError = { type: 'error', errorText: '回答生成失败' } as const;
const timeout = Symbol('generation timeout');
const denied = Symbol('history access denied');
const accessError = '工具或历史数据暂不可用，请重新确认权限';
const unsupportedImage = '当前模型不支持图片，请移除图片或切换模型';

@Injectable()
export class ChatService implements OnModuleDestroy {
  private readonly runs = new CloudTurns();
  private readonly recovering = new Set<string>();

  constructor(
    private readonly conversations: ConversationService,
    private readonly model: ModelService,
    private readonly agent: DeepAgentService,
    @Inject(SkillService)
    private readonly skills: Pick<
      SkillService,
      | 'listCandidates'
      | 'loadSkill'
      | 'activateSkill'
      | 'getActivatedSkill'
      | 'readSkillResource'
      | 'canUseSkillTool'
    >,
    private readonly zev: ZevService,
    @Optional() private readonly mcp?: McpRunService,
    @Optional()
    @Inject(PluginApprovalService)
    private readonly pluginApprovals?: PluginApprovalService,
    @Optional() private readonly jobs?: CloudJobStore,
    @Optional() private readonly sessions?: AuthSessionLifecycle,
    @Optional()
    @Inject(CloudComputerBroker)
    private readonly computers?: CloudComputerBroker,
    @Optional()
    @Inject(ExecutionImageService)
    private readonly executionImages?: ExecutionImageService,
  ) {}

  onModuleDestroy() {
    this.runs.pauseAll();
  }

  async control(
    login: AuthLogin,
    conversationId: string,
    body: CloudTurnControl,
  ) {
    return this.runs.manage(login, conversationId, body, this.jobs);
  }

  async recover(job: CloudJob): Promise<void> {
    const { jobs, sessions } = this;
    if (!jobs || !sessions) throw new ServiceUnavailableException();
    if (sessions.closing || this.recovering.has(job.assistantId)) {
      await jobs.release(job);
      return;
    }
    const { userId, sessionId, conversationId, assistantId } = job;
    const login = { userId, sessionId };
    const upstream = new AbortController();
    const lease = new CloudLease(jobs, job, upstream, true);
    const context: McpChatContext = {
      login,
      signal: sessions.watch(login, upstream.signal),
      runOwner: job.ownerId,
      lifecycle: { detach: () => true, close: () => upstream.abort() },
    };
    const run = this.runs.register(
      context,
      conversationId,
      assistantId,
      upstream,
      lease,
    );
    this.recovering.add(assistantId);
    const remaining = job.deadlineAt.getTime() - Date.now();
    const deadline = setTimeout(
      () => upstream.abort(timeout),
      Math.max(0, remaining),
    );
    try {
      if (
        !run.background ||
        remaining <= 0 ||
        job.stopRequested ||
        job.phase !== 'model'
      )
        return;
      const generation = await this.conversations.resumeGeneration(
        userId,
        conversationId,
        assistantId,
        job,
        context,
      );
      context.signal.throwIfAborted();
      const destination = job.reference.attachmentDestination;
      const resumed =
        !destination && !generation.attachments?.length
          ? { ...generation, openFiles: undefined }
          : generation;
      if (
        (resumed.attachments?.length || resumed.openFiles) &&
        (!destination ||
          destination !== this.model.attachmentDestination(resumed.reference))
      )
        throw new ServiceUnavailableException();
      this.model.assertAvailable(generation.reference);
      const events = this.generate(
        userId,
        resumed,
        upstream,
        () => clearTimeout(deadline),
        context,
        undefined,
        lease,
        {
          content: generation.message.content,
          calls: job.calls,
          budget: { tokens: job.tokens, bytes: job.bytes },
          verifyResumeCalls: generation.verifyResumeCalls,
          skillActivated: generation.skillActivated,
        },
      );
      // The same generator writes progress and the terminal message. There is
      // no client stream after restart, so consume only the newly emitted parts.
      for await (const _part of events) {
        /* persisted by generate */
      }
    } finally {
      this.recovering.delete(assistantId);
      clearTimeout(deadline);
      if (sessions.closing) lease.pause();
      run.close();
      upstream.abort();
      await lease.close();
    }
  }

  async send(
    userId: number,
    conversationId: string,
    body: SendMessageDto,
    context?: McpChatContext,
  ) {
    if (context && context.login.userId !== userId)
      throw new ServiceUnavailableException();
    context?.signal.throwIfAborted();
    const computerDeviceId =
      'computerDeviceId' in body ? body.computerDeviceId : undefined;
    let project: ProjectClaim | undefined;
    if (computerDeviceId !== undefined) {
      if (
        !context?.lifecycle ||
        context.login.userId !== userId ||
        !context.login.sessionId ||
        !this.sessions ||
        this.sessions.closing ||
        context.signal.aborted ||
        context.claim ||
        context.runOwner ||
        'retryOf' in body ||
        'pluginSelection' in body ||
        'skillId' in body ||
        ('mcpSelection' in body && body.mcpSelection !== undefined) ||
        !this.computers
      )
        throw new ServiceUnavailableException();
      const devices = this.computers.list(userId);
      const device =
        computerDeviceId === ISOLATED_BROWSER_ID
          ? isolatedDevice()
          : devices.list.find(({ id }) => id === computerDeviceId);
      if (!device) {
        project = this.computers.claimProject(
          context.login,
          computerDeviceId,
          conversationId,
        );
        if (!project) throw new ServiceUnavailableException();
      }
      const original = context.lifecycle;
      if (!device?.kind)
        context = {
          ...context,
          lifecycle: { detach: () => false, close: () => original.close() },
        };
    } else if (context?.lifecycle && !context.claim && this.jobs) {
      context = { ...context, runOwner: randomUUID() };
    }
    type Begin = ConversationService['beginGeneration'];
    const begin: (
      userId: number,
      id: string,
      input: SendMessageDto,
      before: Parameters<Begin>[3],
      context?: McpChatContext,
    ) => ReturnType<Begin> = this.conversations.beginGeneration.bind(
      this.conversations,
    );
    let transferred = false;
    try {
      const generation = await begin(
        userId,
        conversationId,
        body,
        (reference) => {
          try {
            this.model.assertAvailable(reference);
          } catch (error) {
            if (error instanceof ModelError && error.kind === 'unavailable') {
              throw new ServiceUnavailableException();
            }
            throw error;
          }
        },
        ...(context ? ([context] as const) : []),
      );
      if (generation.kind === 'duplicate') return generation.message;
      const response = this.stream(
        userId,
        generation,
        context,
        undefined,
        undefined,
        project ?? computerDeviceId,
      );
      transferred = true;
      return response;
    } finally {
      if (!transferred) project?.close();
    }
  }

  async sendPlugin(
    session: PluginSession,
    conversationId: string,
    body: SendPluginMessage,
    context: McpChatContext,
  ) {
    if (
      !this.pluginApprovals ||
      !this.mcp ||
      !context ||
      context.login.userId !== session.userId ||
      context.login.sessionId !== session.sessionId
    )
      throw new ServiceUnavailableException();
    const upstream = new AbortController();
    const lifetime = AbortSignal.any([
      context.signal,
      session.signal,
      upstream.signal,
    ]);
    lifetime.throwIfAborted();
    const approvals = this.pluginApprovals.open(session, lifetime);
    let transferred = false;
    try {
      const generation = await this.conversations.beginPluginGeneration(
        session,
        conversationId,
        body,
        (reference) => {
          try {
            this.model.assertAvailable(reference);
          } catch {
            throw new ServiceUnavailableException();
          }
        },
        context,
        approvals,
      );
      if (generation.kind === 'duplicate') return generation.message;
      try {
        lifetime.throwIfAborted();
        approvals.bind(
          {
            conversationId: generation.message.conversationId,
            assistantId: generation.message.id,
          },
          { ...generation.reference },
        );
        const plugin = new PluginChatRun(
          generation,
          approvals,
          session,
          lifetime,
          () => upstream.abort(denied),
        );
        const response = this.stream(
          session.userId,
          generation,
          context,
          upstream,
          plugin,
        );
        transferred = true;
        return response;
      } catch {
        await generation.finish('failed', '').catch(() => false);
        throw new ServiceUnavailableException();
      }
    } finally {
      if (!transferred) {
        upstream.abort();
        approvals.close();
      }
    }
  }

  private stream(
    userId: number,
    generation: Generation,
    context?: McpChatContext,
    upstream = new AbortController(),
    plugin?: PluginChatRun,
    computer?: string | ProjectClaim,
  ) {
    const eligible =
      !!this.jobs &&
      !!context?.lifecycle &&
      !context.claim &&
      !plugin &&
      computer === undefined &&
      !!context.runOwner;
    const lease =
      eligible && this.jobs
        ? new CloudLease(
            this.jobs,
            {
              userId,
              assistantId: generation.message.id,
              conversationId: generation.message.conversationId,
              sessionId: context!.login.sessionId,
              ownerId: context!.runOwner!,
              deadlineAt: new Date(Date.now() + TURN_TIMEOUT_MS),
              phase: 'model',
              tokens: 0,
              calls: 0,
              bytes: 0,
              stopRequested: false,
              attempts: 0,
              reference:
                generation.attachments?.length || generation.openFiles
                  ? {
                      ...generation.reference,
                      attachmentDestination: this.model.attachmentDestination(
                        generation.reference,
                      ),
                    }
                  : generation.reference,
              previousAssistantId: generation.previousAssistantId ?? null,
            },
            upstream,
          )
        : undefined;
    const run = this.runs.register(
      plugin ? undefined : context,
      generation.message.conversationId,
      generation.message.id,
      upstream,
      lease,
      computer === ISOLATED_BROWSER_ID ||
        (typeof computer === 'string' &&
          this.computers
            ?.list(userId)
            .list.some(
              (device) => device.id === computer && device.kind === 'browser',
            )),
    );
    // Nest cancels the Web Response on disconnect, including during admission.
    const events = this.generate(
      userId,
      generation,
      upstream,
      () => {
        clearTimeout(deadline);
        run.close();
      },
      context,
      plugin,
      lease,
      undefined,
      computer,
    );
    let waitingForReader = false;
    let expired = false;
    let cancelled = false;
    // The same deadline covers shortlisting, model steps and backpressure.
    const deadline = setTimeout(() => {
      upstream.abort(timeout);
      if (waitingForReader) {
        expired = true;
        void events.return();
      }
    }, TURN_TIMEOUT_MS);
    async function read(
      controller: ReadableStreamDefaultController<UIMessageChunk>,
    ) {
      waitingForReader = false;
      const result = await events.next();
      if (cancelled) {
        if (result.done) clearTimeout(deadline);
        return;
      }
      if (result.done) {
        clearTimeout(deadline);
        if (expired)
          controller.enqueue({
            type: 'error',
            errorText: generationError('turn-timeout'),
          });
        controller.close();
        return;
      }
      controller.enqueue(result.value);
      waitingForReader =
        result.value.type === 'start' ||
        result.value.type === 'text-start' ||
        result.value.type === 'text-delta' ||
        result.value.type === 'text-end' ||
        result.value.type === 'data-activity';
      if (!waitingForReader) clearTimeout(deadline);
    }
    // Keeps a backgrounded turn draining to completion without further reads.
    async function drain() {
      try {
        // AsyncGenerator serializes next() behind any pending foreground read.
        for await (const _part of events) {
          /* already checkpointed */
        }
      } catch {
        upstream.abort();
      } finally {
        clearTimeout(deadline);
        run.close();
      }
    }

    return createUIMessageStreamResponse({
      // Proxy compression can buffer small SSE deltas until the answer ends.
      headers: { 'Cache-Control': 'no-store, no-transform' },
      stream: new ReadableStream<UIMessageChunk>(
        {
          // Enter try/finally even when the client closes before the first pull.
          start: read,
          pull: read,
          async cancel() {
            cancelled = true;
            waitingForReader = false;
            if (run.background) {
              void drain();
              return;
            }
            clearTimeout(deadline);
            upstream.abort();
            await events.return();
          },
        },
        { highWaterMark: 0 },
      ),
    });
  }

  private async prepareSkills(
    userId: number,
    { selection, message, skillActivated }: Generation,
    signal: AbortSignal,
  ): Promise<AgentSkills | undefined> {
    signal.throwIfAborted();
    if (selection.mode === 'none') return;
    const automatic = selection.mode === 'auto' || selection.automatic;
    const identity = Object.freeze({
      userId,
      conversationId: message.conversationId,
      assistantId: message.id,
    });
    const callbacks: Required<
      Pick<
        AgentSkills,
        'load' | 'onUse' | 'getActivated' | 'readResource' | 'canUseTool'
      >
    > = {
      load: (ref, readSignal) =>
        waitForOperation(readSignal, () =>
          this.skills.loadSkill(userId, ref, automatic, readSignal),
        ),
      onUse: ({ id, version }, useSignal) =>
        waitForOperation(useSignal, async () => {
          if (skillActivated !== true)
            await this.skills.activateSkill(userId, identity.assistantId, {
              id,
              version,
            });
          else await this.skills.getActivatedSkill(identity, { id, version });
        }),
      getActivated: (ref, checkSignal) =>
        waitForOperation(checkSignal, () =>
          this.skills.getActivatedSkill(identity, ref),
        ),
      readResource: (ref, path, readSignal) =>
        waitForOperation(readSignal, () =>
          this.skills.readSkillResource(identity, ref, path, readSignal),
        ),
      canUseTool: (ref, id, checkSignal) =>
        waitForOperation(checkSignal, () =>
          this.skills.canUseSkillTool(identity, ref, id, 'generation'),
        ),
    };
    if (selection.mode === 'fixed') {
      return { mode: 'fixed', skill: selection.skill, ...callbacks };
    }

    const summaries = await waitForOperation(signal, () =>
      this.skills.listCandidates(userId),
    );
    const candidates = await waitForOperation(signal, () =>
      this.zev.shortlist(summaries, selection.content, signal),
    );
    if (candidates.length) return { mode: 'auto', candidates, ...callbacks };
  }

  private async *generate(
    userId: number,
    generation: Generation,
    upstream: AbortController,
    endDeadline: () => void,
    context?: McpChatContext,
    plugin?: PluginChatRun,
    lease?: CloudLease,
    resume?: NonNullable<AgentInput['recovery']>['resume'],
    computer?: string | ProjectClaim,
  ): AsyncGenerator<UIMessageChunk, void> {
    const { id, conversationId } = generation.message;
    const parts = createChatParts(id, resume ? generation.message : undefined);
    const checks = new Set<RefreshActivity>();
    let finalChunks: UIMessageChunk[] = [];
    let rollback: string | undefined;
    let errorText: string = streamError.errorText;
    const usage: AgentUsage[] = [];
    const subagentUsage: AgentUsage[] = [];
    let missingChildUsage = false;
    let modelSteps = 0;
    let modelMs: number | undefined;
    let lastProgress = performance.now();
    let status: 'completed' | 'stopped' | 'failed' | undefined;
    let saved = false;
    let quota = false;
    let files: TurnFiles | undefined;
    let drafts: ReturnType<TurnFiles['drafts']> | undefined;
    const { signal } = upstream;
    const revoke = () => upstream.abort(denied);
    const roundAbort = () =>
      round?.signal.reason === computerStopped
        ? upstream.abort(computerStopped)
        : revoke();
    let device: DeviceTurn | undefined;
    let round: ReturnType<CloudComputerBroker['open']> | undefined;
    async function refreshAccess(current = signal) {
      try {
        await waitForOperation(current, () =>
          generation.history.refresh(current),
        );
        if (checks.size) {
          await waitForOperation(current, () =>
            Promise.all(Array.from(checks, (check) => check(current))),
          );
        }
        current.throwIfAborted();
      } catch (error) {
        // Cancel the graph before awaiting iterator cleanup on revocation.
        if (!current.aborted) {
          errorText = accessError;
          upstream.abort(denied);
        }
        throw error;
      }
    }
    try {
      if (context) {
        context.signal.addEventListener('abort', revoke, { once: true });
        if (context.signal.aborted) revoke();
        signal.throwIfAborted();
      }
      if (computer !== undefined) {
        if (
          !context?.lifecycle ||
          context.login.userId !== userId ||
          !context.login.sessionId ||
          !this.sessions ||
          this.sessions.closing ||
          context.signal.aborted ||
          context.claim ||
          context.runOwner ||
          generation.mcpSelection ||
          lease ||
          resume ||
          plugin ||
          !this.computers
        )
          throw new ServiceUnavailableException();
        round =
          typeof computer === 'object'
            ? computer.open(conversationId, id, signal)
            : computer === ISOLATED_BROWSER_ID
              ? openIsolatedBrowser(signal)
              : this.computers.open(
                  userId,
                  computer,
                  conversationId,
                  id,
                  signal,
                );
        round.signal.addEventListener('abort', roundAbort, { once: true });
        if (round.signal.aborted) roundAbort();
        signal.throwIfAborted();
      }
      yield* parts.start;
      const service = this.mcp;
      const login = context?.login;
      const enabled = service && login && generation.bindMcp;
      if (enabled) {
        const claim = context?.claim;
        if (claim) {
          device = await waitForOperation(signal, async () => {
            const claimed = await claim(id, signal);
            if (signal.aborted) claimed.close();
            return claimed;
          });
          if (
            device.owner.userId !== userId ||
            !device.owner.device ||
            device.signal.aborted
          )
            throw new Error('Unavailable device');
          device.signal.addEventListener('abort', revoke, { once: true });
        }
        enabled(login, device, signal);
      } else if (context?.claim || generation.mcpSelection) {
        throw new Error('Unavailable MCP history');
      }
      const skills = await this.prepareSkills(
        userId,
        generation,
        upstream.signal,
      );
      upstream.signal.throwIfAborted();
      if (!plugin && generation.openFiles) {
        files = await generation.openFiles(upstream.signal);
        upstream.signal.throwIfAborted();
      }
      for await (const event of this.agent.run({
        userId,
        conversationId,
        assistantId: id,
        reference: generation.reference,
        question: generation.question,
        ...(!plugin &&
          !round && { persistSummary: true, subagents: true }),
        ...(generation.attachments && { attachments: generation.attachments }),
        ...(!plugin && {
          report: {
            usage(value) {
              if (value) usage.push(value);
            },
            subagentUsage(value) {
              if (value) subagentUsage.push(value);
              else missingChildUsage = true;
            },
            modelDuration(ms) {
              modelMs = ms;
            },
            imagesUnsupported() {
              errorText = unsupportedImage;
            },
          },
        }),
        previousAssistantId: generation.previousAssistantId,
        loadHistory: generation.loadHistory,
        history: generation.history,
        ...(skills && { skills, activities: true }),
        ...(files && { files, activities: true }),
        ...(plugin && { plugin }),
        ...(lease && {
          runOwner: lease.job.ownerId,
          recovery: {
            beforeTools: lease.beforeTools,
            beforeModel: lease.beforeModel,
            resume,
          },
        }),
        ...(enabled &&
          !round && {
            activities: true,
            mcp: (identity, current) =>
              service.open(
                identity,
                {
                  login,
                  device,
                  selection: generation.mcpSelection,
                  reference: generation.reference,
                  skills,
                  history: generation.history,
                  ...(plugin && { plugin }),
                },
                current,
              ),
          }),
        ...(round && {
          computer: round.project
            ? createProjectFileTurn(
                { userId, conversationId, assistantId: id },
                round.invoke.bind(round),
              )
            : (round.browser ? createBrowserTurn : createComputerTurn)(
                { userId, conversationId, assistantId: id },
                round.invoke.bind(round),
                this.executionImages
                  ? (image, saveSignal) =>
                      this.executionImages!.save(
                        { userId, conversationId, assistantId: id },
                        image,
                        saveSignal,
                      )
                  : undefined,
                generation.question,
              ),
          activities: true,
        }),
        signal: upstream.signal,
      })) {
        upstream.signal.throwIfAborted();
        if (status) throw new Error('Unexpected event after termination');
        // Completion waits for the authorized model request. A failed send
        // leaves the original running part for the normal failure finalizer.
        if (
          plugin &&
          (event.type === 'activity' ||
            event.type === 'text-delta' ||
            event.type === 'finish')
        ) {
          if (event.type === 'activity' && plugin.hold(event.part)) continue;
          for (const part of plugin.ready()) {
            await refreshAccess();
            const chunks = parts.activity(part);
            const snapshot = parts.snapshot();
            if (
              !(await generation.checkpoint(
                snapshot.content,
                snapshot.activities,
              ))
            )
              throw new Error('Generation closed');
            for (const chunk of chunks) {
              await refreshAccess();
              yield chunk;
            }
          }
        }
        switch (event.type) {
          case 'step-start':
            modelSteps++;
            // Even quiet multi-step calls must renew the stale-generation lease.
            if (performance.now() - lastProgress >= 60_000) {
              const { content, activities } = parts.snapshot();
              await refreshAccess();
              if (!(await generation.checkpoint(content, activities)))
                throw new Error('Generation closed');
              lastProgress = performance.now();
            }
            break;
          case 'activity':
          case 'text-delta': {
            const current = event.type === 'activity' ? event.signal : signal;
            if (event.type === 'activity') checks.add(event.refresh);
            await refreshAccess(current);
            const chunks =
              event.type === 'activity'
                ? parts.activity(event.part)
                : parts.text(event.delta);
            const { content, activities } = parts.snapshot();
            const written = activities
              ? await generation.checkpoint(content, activities)
              : await generation.checkpoint(content);
            if (!written) throw new Error('Generation closed');
            lastProgress = performance.now();
            // A checkpoint or an intermediate frame can block while access
            // changes. Retract only the unpublished delta on a failed refresh.
            for (const chunk of chunks) {
              try {
                await refreshAccess(current);
              } catch (error) {
                if (signal.reason === denied && event.type === 'text-delta')
                  rollback = content.slice(
                    0,
                    content.length - event.delta.length,
                  );
                throw error;
              }
              yield chunk;
            }
            break;
          }
          case 'finish':
            if (event.finishReason !== 'stop')
              throw new Error('Incomplete answer');
            plugin?.assertComplete();
            drafts = files?.drafts();
            finalChunks = parts.finish(!!drafts?.length);
            status = 'completed';
            break;
          case 'abort':
            status = 'stopped';
            break;
          case 'error':
            if (event.reason === 'tool-denied') {
              errorText = accessError;
            } else if (event.reason === 'skill-limit') {
              errorText = '技能内容过长，请精简后重试';
            } else if (event.reason === 'skill-unavailable') {
              errorText = '技能不可用或已变更，请重新选择';
            } else if (errorText === streamError.errorText) {
              errorText = generationError(event.reason);
            }
            status = 'failed';
            break;
        }
      }
      if (status === 'completed') await refreshAccess();
    } catch {
      status = 'failed';
    } finally {
      // An exhausted or closed iterator alone is never a successful answer.
      status ??= 'failed';
      if (upstream.signal.aborted) {
        if (signal.reason === timeout) {
          status = 'failed';
          errorText = generationError('turn-timeout');
        } else {
          status = signal.reason === denied ? 'failed' : 'stopped';
        }
      }
      if (status !== 'completed') {
        upstream.abort();
        parts.interrupt(status);
      }
      const snapshot = parts.snapshot();
      const content = rollback ?? snapshot.content;
      if (this.sessions?.closing && lease?.persistent) lease.pause();
      const outputs = status === 'completed' ? drafts : undefined;
      const finish = (end: 'completed' | 'failed' | 'stopped') =>
        end === 'completed' && outputs?.length
          ? generation.finish(end, content, snapshot.activities, outputs)
          : snapshot.activities
            ? generation.finish(end, content, snapshot.activities)
            : generation.finish(end, content);
      try {
        if (lease?.suspended !== true) {
          try {
            saved = await finish(status);
          } catch (error) {
            if (
              status === 'completed' &&
              outputs?.length &&
              error instanceof CloudFileQuotaException
            )
              quota = true;
            // The conditional write cannot overwrite a completion that already committed.
            if (status === 'completed' && !lease?.suspended) {
              await finish('failed').catch(() => false);
            }
          }
        }
      } finally {
        // After commit a delayed final text-end cannot change the outcome.
        context?.signal.removeEventListener('abort', revoke);
        device?.signal.removeEventListener('abort', revoke);
        round?.signal.removeEventListener('abort', roundAbort);
        endDeadline();
        try {
          try {
            device?.close();
          } finally {
            round?.close();
            if (typeof computer === 'object') computer.close();
          }
        } finally {
          plugin?.close();
        }
        await lease?.close().catch(() => undefined);
      }
    }
    if (lease?.suspended) return;
    if (!saved || status === 'failed') {
      yield {
        type: 'error',
        errorText: saved
          ? errorText
          : generationError(quota ? 'file-quota' : 'storage'),
      };
    } else if (status === 'stopped') {
      yield { type: 'abort' };
    } else {
      // A resumed run does not include all usage from before the interruption.
      const reported =
        !resume && !missingChildUsage && usage.length === modelSteps
          ? turnUsage(usage, generation.reference, modelMs, subagentUsage)
          : undefined;
      if (reported) yield* parts.usage(reported);
      yield* finalChunks;
    }
  }
}
