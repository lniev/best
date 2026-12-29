import { isDeepStrictEqual } from 'node:util';
import {
  aiModelSchema,
  mcpToolIdSchema,
  pluginResourcesSchema,
  pluginSdkIdSchema,
  staticPluginInstallationSchema,
  type PluginManifest,
  type PluginRef,
  type UpgradePluginPackage,
} from '@best/contracts';
import { z } from 'zod';
import type { AuthLogin } from '../../auth/auth-session-lifecycle.js';
import { CatalogDirectory } from '../mcp/catalog/catalog-directory.js';
import {
  allow,
  digest,
  id,
  McpCatalogError,
  revisionSchema,
  turnSchema,
  type CatalogBinding,
} from '../mcp/catalog/catalog-policy.js';
import type { ModelReference } from '../model/model.service.js';
import { waitForOperation } from '../runtime/wait-for-operation.js';
import type { PluginSession } from './plugin-http.js';
import { currentPackage } from './plugin-package.js';
import { verifyCommit, type Tx } from './plugin-repository.js';

const installation = staticPluginInstallationSchema.shape;
const revision = pluginResourcesSchema
  .omit({ files: true, viewId: true })
  .extend({
    source: installation.source,
    pluginId: installation.pluginId,
  });
const pinSchema = z.strictObject({
  at: revision,
  linkId: id,
  ref: pluginSdkIdSchema,
  bindingRef: pluginSdkIdSchema,
  connectionId: id,
  serviceId: id,
  revision: revisionSchema.shape.expectedRevision,
  toolId: mcpToolIdSchema,
  definitionHash: digest,
  bindingKey: digest,
});
const model: z.ZodType<ModelReference> = z.strictObject({
  id: aiModelSchema.shape.id,
  providerId: aiModelSchema.shape.providerId,
  modelKey: aiModelSchema.shape.modelKey,
  maxOutputTokens: aiModelSchema.shape.maxOutputTokens,
});
const usage = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('app'),
    instanceId: pluginSdkIdSchema,
    viewId: pluginResourcesSchema.shape.viewId,
    requestId: pluginSdkIdSchema,
  }),
  z.strictObject({
    kind: z.literal('chat'),
    turn: turnSchema,
    reference: model,
  }),
  z.strictObject({
    kind: z.literal('history'),
    turn: turnSchema,
    destination: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('display') }),
      z.strictObject({ kind: z.literal('model'), reference: model }),
    ]),
  }),
]);
const callSchema = z.strictObject({
  callId: id,
  argumentsHash: digest,
  outputHash: digest.optional(),
});
export type At = PluginRef & Pick<UpgradePluginPackage, 'expectedRevisionId'>;
export type Revision = z.infer<typeof revision>;
export type VerifiedRevision = {
  at: Revision;
  declared: Pick<
    PluginManifest,
    'mcp' | 'tools' | 'skills' | 'entrypoints' | 'permissions'
  >;
};
export type PinnedRead = Readonly<z.infer<typeof pinSchema>>;
export type PluginOrigin = Pick<PinnedRead, 'linkId' | 'ref'> &
  Pick<Revision, 'installationId' | 'revisionId'> & {
    kind: 'plugin';
    skill?: { skillRef: string; skillLinkId: string };
  };
export type Usage = z.infer<typeof usage>;
export type GuardPoint =
  | 'select'
  | 'invoke'
  | 'dispatch'
  | 'receive'
  | 'release'
  | 'model'
  | 'display';
export type ScopedRead = {
  login: AuthLogin;
  use: Usage;
  pin: PinnedRead;
  origin: PluginOrigin;
  call?: z.infer<typeof callSchema>;
};

export type SourceEvidence = {
  scope: ScopedRead;
  stage: 'selected' | 'invoked' | 'returned' | 'released' | 'recorded';
  // Absolute epoch milliseconds for this check, including transaction time.
  validUntil: number;
};
export interface RevisionPort {
  inspect(
    session: PluginSession,
    at: At,
    signal: AbortSignal,
  ): Promise<VerifiedRevision>;
  // Fence changes to the verified installation and revision until commit.
  assertCurrent(tx: Tx, at: Revision): Promise<void>;
}

export interface SourceData extends RevisionPort {
  transaction<T>(signal: AbortSignal, read: (tx: Tx) => Promise<T>): Promise<T>;
  // Reconstruct from an uninterrupted link, the authorized action in this
  // view, live turn or original history, and the actual decision record.
  // Missing evidence is a denial. Never echo the requested scope.
  evidence(
    tx: Tx,
    scope: ScopedRead,
    signal: AbortSignal,
  ): Promise<SourceEvidence | null>;
}
export interface SourcePort {
  check(
    scope: ScopedRead,
    point: GuardPoint,
    signal: AbortSignal,
  ): Promise<CatalogBinding>;
}

export type ReadInvalidation = { userId: number } & (
  | { kind: 'link'; linkId: string }
  | {
      kind: 'installation';
      installationId: string;
      revisionId: string;
      version: number;
    }
  | {
      kind: 'connection';
      connectionId: string;
      serviceId: string;
      revision: number;
    }
);

// A delayed notification must not cancel a new installation or a new grant.
export function affectsRead(
  pin: PinnedRead,
  change: ReadInvalidation,
): boolean {
  const { at } = pin;
  if (at.userId !== change.userId) return false;
  switch (change.kind) {
    case 'link':
      return pin.linkId === change.linkId;
    case 'installation':
      return (
        at.installationId === change.installationId &&
        at.revisionId === change.revisionId &&
        at.version === change.version
      );
    case 'connection':
      return (
        pin.connectionId === change.connectionId &&
        pin.serviceId === change.serviceId &&
        pin.revision === change.revision
      );
  }
}

// Checking a boundary never authorizes a transition. Only the owner of
// the pending decision can consume it and publish the next stage.
function requiredStage(
  { use, call }: ScopedRead,
  point: GuardPoint,
): SourceEvidence['stage'] {
  if (point === 'select') {
    allow(use.kind !== 'history' && call === undefined);
    return 'selected';
  }
  allow(call && callSchema.safeParse(call).success);
  if (use.kind === 'history') {
    allow(point === use.destination.kind && call.outputHash);
    return 'recorded';
  }
  if (point === 'invoke' || point === 'dispatch' || point === 'receive') {
    allow(call.outputHash === undefined);
    return point === 'invoke' ? 'selected' : 'invoked';
  }
  allow(call.outputHash);
  if (use.kind === 'app') {
    allow(point === 'display');
    return 'returned';
  }
  allow(point === 'release' || point === 'model');
  return point === 'release' ? 'returned' : 'released';
}

function declaration({ pin, use }: ScopedRead, verified: VerifiedRevision) {
  const { at, declared } = verified;
  allow(isDeepStrictEqual(at, pin.at));
  const tools = declared.tools?.filter((t) => t.id === pin.ref);
  const slots = declared.mcp?.filter((m) => m.id === pin.bindingRef);
  allow(
    tools?.length === 1 &&
      tools[0].binding === pin.bindingRef &&
      slots?.length === 1 &&
      slots[0].transport === 'remote',
  );
  if (use.kind === 'app')
    allow(declared.entrypoints?.sidebar?.view === use.viewId);
  else
    allow(
      declared.entrypoints?.chat?.tools?.filter((ref) => ref === pin.ref)
        .length === 1,
    );
  return tools[0].name;
}

function checkIdentity(scope: ScopedRead, login: AuthLogin) {
  const { pin, use } = scope;
  const { at, ref, linkId } = pin;
  const { installationId, revisionId, userId } = at;
  allow(
    pinSchema.safeParse(pin).success &&
      usage.safeParse(use).success &&
      userId === login.userId &&
      id.safeParse(login.sessionId).success &&
      isDeepStrictEqual(scope.login, login) &&
      // No verifier for a plugin skill yet. Even a matching tool cannot turn
      // such a request into a direct plugin selection.
      isDeepStrictEqual(scope.origin, {
        kind: 'plugin',
        linkId,
        installationId,
        revisionId,
        ref,
      }),
  );
}

async function currentBinding(
  tx: Tx,
  directory: CatalogDirectory,
  { pin, use }: ScopedRead,
  wireName: string,
) {
  const { at } = pin;
  const { userId, installationId, version, revisionId } = at;
  const { item, revision: live } = await currentPackage(
    tx,
    userId,
    installationId,
    version,
  );
  allow(
    live.userId === userId &&
      item.enabled &&
      item.installationId === installationId &&
      item.revisionId === revisionId &&
      item.source === at.source &&
      item.pluginId === at.pluginId &&
      item.packageDigest === at.packageDigest &&
      !item.unsupported.some(
        (feature) =>
          feature === 'tools' ||
          feature === 'mcp' ||
          feature === 'host' ||
          (use.kind !== 'app' && feature === 'chat'),
      ),
  );
  if (use.kind === 'app') allow(item.sidebarView === use.viewId);
  else allow(item.kind === 'chat' || item.kind === 'hybrid');

  const binding = await directory.resolve(tx, { userId }, pin.toolId);
  allow(
    binding &&
      binding.bindingKey === pin.bindingKey &&
      binding.wireName === wireName &&
      binding.definitionHash === pin.definitionHash,
  );
  const { tool } = binding;
  allow(
    tool.status === 'available' &&
      tool.effect === 'read' &&
      tool.transport === 'streamable-http' &&
      tool.id === pin.toolId &&
      tool.connectionId === pin.connectionId &&
      tool.serviceId === pin.serviceId &&
      tool.revision === pin.revision,
  );

  return binding;
}

export function pluginReadSource(
  session: PluginSession,
  data: SourceData,
): SourcePort {
  const directory = new CatalogDirectory();
  const login = { userId: session.userId, sessionId: session.sessionId };
  return {
    async check(input, point, parent) {
      const signal = AbortSignal.any([parent, session.signal]);
      try {
        return await waitForOperation(signal, async () => {
          const scope = structuredClone(input);
          checkIdentity(scope, login);
          const { at } = scope.pin;
          const { installationId, revisionId, version, userId } = at;
          const stage = requiredStage(scope, point);
          await session.assertCurrent();
          signal.throwIfAborted();
          const verified = await data.inspect(
            session,
            {
              installationId,
              expectedRevisionId: revisionId,
              expectedVersion: version,
            },
            signal,
          );
          signal.throwIfAborted();
          const wireName = declaration(scope, verified);
          const result = await data.transaction(signal, async (tx) => {
            // Serialise with catalog writers. No nested catalog transaction or
            // remote discovery while the user and installation are locked.
            await verifyCommit(tx, session);
            await data.assertCurrent(tx, structuredClone(at));
            signal.throwIfAborted();
            const binding = await currentBinding(
              tx,
              directory,
              scope,
              wireName,
            );
            signal.throwIfAborted();
            const proof = await data.evidence(
              tx,
              structuredClone(scope),
              signal,
            );
            allow(
              proof &&
                proof.stage === stage &&
                isDeepStrictEqual(proof.scope, scope),
            );
            return { binding, validUntil: proof.validUntil };
          });
          signal.throwIfAborted();
          session.assertLive();
          allow(
            Number.isSafeInteger(result.validUntil) &&
              result.validUntil > Date.now() &&
              session.userId === userId &&
              session.sessionId === login.sessionId &&
              isDeepStrictEqual(input, scope),
          );
          return result.binding;
        });
      } catch {
        signal.throwIfAborted();
        throw new McpCatalogError('denied');
      }
    },
  };
}
