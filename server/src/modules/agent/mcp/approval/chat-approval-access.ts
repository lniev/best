import { isDeepStrictEqual } from 'node:util';
import { readPluginToolDeclaration, type McpResult } from '@best/contracts';
import type { PrismaService } from '../../../../database/prisma.service.js';
import type {
  ModelCatalogService,
  ModelReference,
} from '../../../admin/model/model-catalog.service.js';
import type { AuthLogin } from '../../../auth/auth-session-lifecycle.js';
import { pluginChatEvidence } from '../../conversation/plugin-chat-admission.js';
import type { PluginEnvelope } from '../../conversation/plugin-chat-proof.js';
import type { PluginSession } from '../../plugin/plugin-http.js';
import type { PluginReadBindingService } from '../../plugin/plugin-read-binding.service.js';
import type { PluginReadRegistration } from '../../plugin/plugin-read-registry.js';
import { pluginReadRevision } from '../../plugin/plugin-read-revision.js';
import {
  pluginReadSource,
  type GuardPoint,
  type ScopedRead,
  type SourceEvidence,
} from '../../plugin/plugin-read-source.js';
import type { PluginPackageStorage } from '../../plugin/storage/plugin-package.storage.js';
import {
  allow,
  hash,
  type CatalogBinding,
  type CatalogSource,
  type CatalogTurn,
} from '../catalog/catalog-policy.js';
import type { McpCatalogService } from '../catalog/index.js';
import {
  currentModel,
  protect,
  type RemoteApprovalRun,
} from './remote-invocation.js';

export type ApprovalSelection = {
  scope: ScopedRead;
  binding: CatalogBinding;
  registration: PluginReadRegistration;
};
export type ApprovalServices = {
  db: PrismaService;
  models: ModelCatalogService;
  storage: PluginPackageStorage;
  bindings: PluginReadBindingService;
  catalog: McpCatalogService;
};
export type ChatTurn = {
  session: PluginSession;
  login: AuthLogin;
  turn: CatalogTurn;
  reference: ModelReference;
  signal: AbortSignal;
  validUntil: number;
  assertLive(this: void): void;
};
export type Route =
  | { plugin: ApprovalSelection }
  | { personal: CatalogSource; selection: RemoteApprovalRun['selection'] };
export type ChatCall = {
  owner: ChatTurn;
  route: Route;
  binding: CatalogBinding;
  targetHash: string;
  authorize: RemoteApprovalRun['authorize'];
  callId: string;
  modelCallId: string;
  argumentsHash: string;
  activityId?: string;
  invokeApprovalId?: string;
  outputHash?: string;
  releaseApprovalId?: string;
  assertLive(this: void): void;
  signal: AbortSignal;
};

export function correlation(call: ChatCall) {
  const { callId, argumentsHash, outputHash } = call;
  return { callId, argumentsHash, ...(outputHash && { outputHash }) };
}

// The proposed D2 scope never supplies evidence of a transition. These fields
// are advanced only by this invocation's own successful waits and transport.
function stage(call: ChatCall): SourceEvidence['stage'] {
  if (!call.invokeApprovalId) return 'selected';
  if (!call.outputHash) return 'invoked';
  return call.releaseApprovalId ? 'released' : 'returned';
}

async function checkPlugin(
  services: ApprovalServices,
  call: ChatCall,
  plugin: ApprovalSelection,
  point: GuardPoint,
  signal: AbortSignal,
) {
  const { session, login, turn, validUntil } = call.owner;
  const { scope, registration } = plugin;
  const { at, linkId } = scope.pin;
  const access = await services.bindings.prepare(
    session,
    {
      installationId: at.installationId,
      expectedRevisionId: at.revisionId,
      expectedVersion: at.version,
    },
    signal,
  );
  const source = pluginReadSource(session, {
    ...pluginReadRevision(
      services.db,
      services.storage,
      session,
      readPluginToolDeclaration,
    ),
    async evidence(tx, _proposed, active) {
      const selected = await pluginChatEvidence(
        tx,
        services.models,
        access,
        login,
        turn,
        linkId,
        active,
      );
      registration.assertLive();
      call.assertLive();
      if (!selected) return null;
      return {
        scope: { ...selected.scope, call: correlation(call) },
        stage: stage(call),
        validUntil: Math.min(selected.validUntil, validUntil),
      };
    },
  });
  const live = await source.check(
    { ...scope, call: correlation(call) },
    point,
    signal,
  );
  allow(isDeepStrictEqual(live, call.binding));
}

export async function readTarget(
  services: ApprovalServices,
  owner: ChatTurn,
  route: Route,
  signal: AbortSignal,
  verify?: (proof: PluginEnvelope) => void,
) {
  const { login, session } = owner;
  const { userId } = login;
  const { catalog, db } = services;
  const { toolId, bindingKey } =
    'plugin' in route ? route.plugin.scope.pin : route.selection;
  const user = { userId };
  owner.assertLive();
  signal.throwIfAborted();
  await session.assertCurrent();
  const binding = await catalog.resolve(user, toolId, signal);
  allow(
    binding &&
      binding.bindingKey === bindingKey &&
      binding.tool.id === toolId &&
      binding.tool.transport === 'streamable-http' &&
      binding.tool.effect === 'read' &&
      binding.tool.status === 'available',
  );
  const { connectionId, serviceId, revision } = binding.tool;
  const [remote, connections, definition, modelName] = await Promise.all([
    catalog.remoteBinding(
      userId,
      { connectionId, expectedRevision: revision },
      signal,
    ),
    catalog.list(user, signal),
    catalog.definition(user, toolId, bindingKey, signal),
    currentModel(db, owner, 2, (proof) => {
      if ('personal' in route)
        allow(
          !proof.admission?.selection.tools.some(
            (link) => link.toolId.split('@')[0] === toolId.split('@')[0],
          ),
        );
      verify?.(proof);
    }),
  ]);
  const connection = connections.find(
    (row) => row.connectionId === connectionId,
  );
  allow(
    modelName &&
      connection?.enabled &&
      connection.status === 'available' &&
      connection.transport === 'streamable-http' &&
      connection.serviceId === serviceId &&
      connection.revision === revision &&
      connection.hasCredential === (remote.credential !== undefined) &&
      remote.ownerId === userId &&
      remote.connectionId === connectionId &&
      remote.serviceId === serviceId &&
      remote.revision === revision &&
      definition &&
      definition.definitionHash === binding.definitionHash &&
      definition.wireName === binding.wireName,
  );
  if ('plugin' in route)
    allow(isDeepStrictEqual(binding, route.plugin.binding));
  else
    allow(
      (await catalog.historyBinding(
        user,
        owner.turn,
        toolId,
        route.personal,
        signal,
      )) === bindingKey,
    );
  owner.assertLive();
  signal.throwIfAborted();
  // The bearer is deliberately non-enumerable. Bind its actual value as well
  // as the revision, reviewed endpoint, labels and current definition.
  const service = connection.label;
  const targetHash = hash([
    remote.endpoint,
    remote.credential,
    modelName,
    service,
    definition.definitionHash,
  ]);
  return { binding, remote, modelName, service, definition, targetHash };
}

export async function checkBoundary(
  services: ApprovalServices,
  call: ChatCall,
  point: GuardPoint,
  signal: AbortSignal,
  args: Record<string, unknown>,
  output?: McpResult['output'],
  verify?: (proof: PluginEnvelope) => void,
) {
  call.assertLive();
  allow((await call.authorize(signal)) === true);
  const target = await readTarget(
    services,
    call.owner,
    call.route,
    signal,
    verify,
  );
  allow(
    target.targetHash === call.targetHash &&
      isDeepStrictEqual(target.binding, call.binding),
  );
  const parsed = target.definition.input.strict().safeParse(args);
  allow(
    parsed.success &&
      isDeepStrictEqual(parsed.data, args) &&
      hash([args]) === call.argumentsHash,
  );
  protect(args, target.remote.credential);
  if (output !== undefined) {
    const result = target.definition.output.strict().safeParse(output);
    allow(
      result.success &&
        isDeepStrictEqual(result.data, output) &&
        hash([output]) === call.outputHash,
    );
    protect(output, target.remote.credential);
  } else allow(!call.outputHash);
  if ('plugin' in call.route)
    await checkPlugin(services, call, call.route.plugin, point, signal);
  signal.throwIfAborted();
  call.assertLive();
}
