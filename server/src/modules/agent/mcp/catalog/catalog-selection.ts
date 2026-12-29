import type { Prisma } from '../../../../generated/prisma/client.js';
import { parseMetadata } from '../../skill/skill-package.js';
import { activatedVersion } from '../../skill/skill-selection.js';
import {
  allow,
  hash,
  type CatalogOwner,
  type CatalogSelection,
  type CatalogTurn,
} from './catalog-policy.js';

// A source proof attests to the original selection. It cannot authorize a call.
export function selectionProof(
  owner: CatalogOwner,
  turn: CatalogTurn,
  selection: CatalogSelection,
) {
  return hash([
    'mcp-selection-v1',
    owner.userId,
    turn.conversationId,
    turn.assistantId,
    selection.toolId,
    selection.source,
    selection.bindingKey,
  ]);
}

export async function checkAttempt(
  tx: Prisma.TransactionClient,
  owner: CatalogOwner,
  turn: CatalogTurn,
  writing: boolean,
) {
  const [attempt] = await tx.$queryRaw<{ status: string }[]>`
  SELECT m.status FROM messages m JOIN conversations c ON c.id=m.conversation_id
  WHERE m.id=${turn.assistantId}::uuid AND m.role='assistant'
   AND c.id=${turn.conversationId}::uuid AND c.deleted_at IS NULL AND c.user_id=${owner.userId}
  FOR SHARE OF c,m
 `;
  allow(attempt && (!writing || attempt.status === 'generating'));
}

export async function checkDependency(
  tx: Prisma.TransactionClient,
  owner: CatalogOwner,
  turn: CatalogTurn,
  { source, toolId }: Pick<CatalogSelection, 'source' | 'toolId'>,
  writing: boolean,
) {
  if (source.kind === 'direct') return;
  const [row] = await tx.$queryRaw<{ metadata: unknown }[]>`
  SELECT v.package_metadata AS metadata
  ${activatedVersion({ ...turn, userId: owner.userId }, source.skill, writing ? 'generation' : 'history')}
  FOR SHARE OF s,v,ms
 `;
  allow(row);
  const { requires = [], optional = [] } = parseMetadata(row.metadata);
  allow(requires.includes(toolId) || optional.includes(toolId));
}
