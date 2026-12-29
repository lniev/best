import {
  ErrorCode,
  skillIdSchema,
  skillVersionSchema,
  type SkillDependencies,
  type ChatMessageSkill,
  type SkillSummary,
} from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { Prisma } from '../../../generated/prisma/client.js';

export type SkillRef = Pick<SkillSummary, 'id' | 'version'>;
export type SkillIdentity = Readonly<{
  userId: number;
  conversationId: string;
  assistantId: string;
}>;
export type ActivatedSkill = SkillRef &
  SkillDependencies & {
    referencePaths: string[];
  };
export type SkillCandidate = Pick<
  SkillSummary,
  'id' | 'version' | 'name' | 'description'
>;

export const withSkillUse = {
  skillUse: {
    select: {
      skillId: true,
      version: true,
      manual: true,
      activated: true,
      snapshot: { select: { name: true } },
    },
  },
} as const satisfies Prisma.MessageInclude;

export type SkillAttempt = Prisma.MessageGetPayload<{
  select: typeof withSkillUse;
}>;

export function requestedSkill({ skillUse }: SkillAttempt): SkillRef | null {
  return skillUse?.manual
    ? { id: skillUse.skillId, version: skillUse.version }
    : null;
}

export function activeSkill({
  skillUse,
}: SkillAttempt): ChatMessageSkill | null {
  return skillUse?.activated
    ? {
        id: skillUse.skillId,
        version: skillUse.version,
        name: skillUse.snapshot.name,
      }
    : null;
}

export const currentVersion = Prisma.sql`
  FROM personal_skills s JOIN skill_versions v ON (v.skill_id, v.version) = (s.id, s.version)
`;

export function availableVersion(
  userId: number,
  ref: SkillRef,
  automatic: boolean,
) {
  return Prisma.sql`
    ${currentVersion}
    WHERE s.user_id = ${userId} AND s.deleted_at IS NULL AND s.id = ${ref.id}::uuid
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id AND u.is_active)
      AND s.version = ${ref.version} AND v.enabled ${automatic ? Prisma.sql`AND v.auto_trigger` : Prisma.empty}
  `;
}

// History can recheck declarations on a terminal attempt, never load its files.
export function activatedVersion(
  { userId, conversationId, assistantId }: SkillIdentity,
  ref: SkillRef,
  purpose: 'generation' | 'history',
) {
  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    !skillIdSchema.safeParse(conversationId).success ||
    !skillIdSchema.safeParse(assistantId).success ||
    !skillIdSchema.safeParse(ref.id).success ||
    !skillVersionSchema.safeParse(ref.version).success
  )
    throw new BusinessException(ErrorCode.CONFLICT);
  return Prisma.sql`
    ${currentVersion}
    JOIN message_skills ms ON (ms.skill_id, ms.version) = (s.id, s.version)
    JOIN messages m ON m.id = ms.message_id
    JOIN conversations c ON c.id = m.conversation_id AND c.user_id = s.user_id
    JOIN users u ON u.id = s.user_id
    WHERE s.user_id = ${userId} AND u.is_active AND s.deleted_at IS NULL
      AND s.id = ${ref.id}::uuid AND s.version = ${ref.version}
      AND c.id = ${conversationId}::uuid AND c.deleted_at IS NULL
      AND m.id = ${assistantId}::uuid AND m.role = 'assistant'
      AND ms.activated AND v.enabled AND (ms.manual OR v.auto_trigger)
      ${purpose === 'history' ? Prisma.empty : Prisma.sql`AND m.status = 'generating'`}
  `;
}

// Serialise with generationWriter and other activations before reading the
// binding. The message lock is released before any call to the model.
export async function lockAttempt(
  tx: Prisma.TransactionClient,
  userId: number,
  messageId: string,
) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE m.id = ${messageId}::uuid AND m.role = 'assistant' AND m.status = 'generating'
      AND c.user_id = ${userId} AND c.deleted_at IS NULL
    FOR UPDATE OF m
  `;
  if (!row) throw new BusinessException(ErrorCode.CONFLICT);
}
