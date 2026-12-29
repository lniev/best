import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  chatActivityPartSchema,
  mcpInvocationSchema,
  mcpApprovalPreviewV2Schema,
  type McpApprovalPreviewV2,
  type McpResult,
} from '@best/contracts';
import { callSchema } from '../../conversation/history-schema.js';
import { allow, checked, hash } from '../catalog/catalog-policy.js';
import { ApprovalWait, DECISION_MS } from './approval-attempt.js';
import {
  checkBoundary,
  readTarget,
  type ApprovalServices,
  type ChatCall,
  type ChatTurn,
  type Route,
} from './chat-approval-access.js';
import {
  dispatch,
  protect,
  type RemoteApprovalRun,
} from './remote-invocation.js';

export type ChatApprovalRun = Pick<
  RemoteApprovalRun,
  'arguments' | 'signal' | 'authorize' | 'autoForEnabledTool'
> &
  Required<Pick<RemoteApprovalRun, 'waiting' | 'running'>> & {
    modelCallId: string;
    pending(
      details: { name: string; service: string; inputCount: number },
      signal: AbortSignal,
    ): Promise<string>;
  };
export type PersonalRun = ChatApprovalRun &
  Pick<
    RemoteApprovalRun,
    'login' | 'turn' | 'reference' | 'source' | 'selection'
  >;
export type ChatWait = ApprovalWait<McpApprovalPreviewV2>;

export function newCall(
  owner: ChatTurn,
  route: Route,
  run: ChatApprovalRun,
  used: Set<string>,
) {
  const modelCallId = checked(callSchema.shape.callId, run.modelCallId);
  const callId = randomUUID();
  const reserve = (id: string) => {
    allow(!used.has(id));
    used.add(id);
  };
  reserve(modelCallId);
  reserve(callId);
  const plugin = 'plugin' in route ? route.plugin : undefined;
  if (plugin) {
    const { scope, registration } = plugin;
    allow(
      !scope.call &&
        isDeepStrictEqual(scope.login, owner.login) &&
        isDeepStrictEqual(scope.use, {
          kind: 'chat',
          turn: owner.turn,
          reference: owner.reference,
        }) &&
        isDeepStrictEqual(scope.pin, registration.pin),
    );
    registration.assertLive();
  }
  const signal = plugin
    ? AbortSignal.any([owner.signal, plugin.registration.signal])
    : owner.signal;
  // Do not tie a released receipt to the short-lived ToolPolicy signal.
  const assertLive = () => {
    owner.assertLive();
    signal.throwIfAborted();
    plugin?.registration.assertLive();
  };
  const attempt: ChatWait = new ApprovalWait(
    owner.login,
    AbortSignal.any([signal, run.signal]),
    run.waiting,
    run.autoForEnabledTool === true,
  );
  return { attempt, assertLive, signal, reserve, callId, modelCallId };
}

export async function executeApproved(
  services: ApprovalServices,
  owner: ChatTurn,
  route: Route,
  run: ChatApprovalRun,
  state: ReturnType<typeof newCall>,
  personalConnections: Set<string>,
) {
  const { attempt, assertLive, reserve, callId, modelCallId } = state;
  const { signal } = attempt;
  const target = await readTarget(services, owner, route, signal);
  const { binding, remote, service, modelName, definition, targetHash } =
    target;
  const { connectionId, serviceId, revision, name, id: toolId } = binding.tool;
  if ('personal' in route) personalConnections.add(connectionId);
  const invocation = checked(mcpInvocationSchema, {
    ...owner.turn,
    connectionId,
    serviceId,
    revision,
    toolId,
    callId,
    arguments: run.arguments,
  });
  allow(isDeepStrictEqual(invocation.arguments, run.arguments));
  const args = invocation.arguments;
  const call: ChatCall = {
    owner,
    route,
    binding,
    targetHash,
    authorize: run.authorize,
    callId,
    modelCallId,
    argumentsHash: hash([args]),
    assertLive,
    signal: state.signal,
  };
  const details = {
    ...invocation,
    service,
    name,
    modelName,
    modelId: owner.reference.id,
    origin: new URL(remote.endpoint).origin,
    hasCredential: remote.credential !== undefined,
    source: 'plugin' in route ? route.plugin.scope.origin : route.personal,
  };
  protect(details, remote.credential);
  const check = async (
    point: 'invoke' | 'dispatch' | 'receive' | 'release' | 'model',
    scope: AbortSignal,
    output?: McpResult['output'],
  ) => {
    attempt.assertLive();
    await checkBoundary(services, call, point, scope, args, output);
    attempt.assertLive();
  };
  async function ask(result?: McpResult) {
    const phase = result ? 'release' : 'invoke';
    await check(phase, signal, result?.output);
    const approvalId = randomUUID();
    reserve(approvalId);
    const preview = checked(mcpApprovalPreviewV2Schema, {
      ...details,
      approvalId,
      phase,
      expiresAt: new Date(Date.now() + DECISION_MS).toISOString(),
      ...(result && { output: result.output }),
    });
    await attempt.wait(preview, (scope) => check(phase, scope, result?.output));
    assertLive();
    return approvalId;
  }
  await check('invoke', signal);
  call.activityId = checked(
    chatActivityPartSchema.shape.id,
    await run.pending(
      { name, service, inputCount: Object.keys(args).length },
      signal,
    ),
  );
  reserve(call.activityId);
  call.invokeApprovalId = await ask();
  const beforeDispatch = (scope: AbortSignal) => check('dispatch', scope);
  await beforeDispatch(signal);
  const result = await dispatch(
    services.catalog,
    attempt,
    { login: owner.login, running: run.running },
    remote,
    binding,
    invocation,
    beforeDispatch,
    definition.declaration,
  );
  await check('receive', signal);
  protect(result.output, remote.credential);
  call.outputHash = hash([result.output]);
  call.releaseApprovalId = await ask(result);
  await check('model', signal, result.output);
  return { call, result };
}
