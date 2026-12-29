import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  skillPackageFieldsSchema,
  skillReferencePathSchema,
  skillToolIdSchema,
  updateSkillSchema,
  type SkillReferenceFile,
  type CreateSkillDto,
  type Skill,
  type SkillList,
  type SkillQueryDto,
  type SkillSummary,
  type UpdateSkillDto,
} from '@best/contracts';
import {
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma, type SkillVersion } from '../../../generated/prisma/client.js';
import {
  SkillStorageProvider,
  type StagedSkill,
  type SkillStorageScope,
} from './storage/skill-storage.provider.js';
import { skillCursor } from './skill-cursor.js';
import {
  parseMetadata,
  packageIndex,
  packageFiles,
  checkedManifest,
  readInstructions,
  dependencyFile,
  validateDraft,
} from './skill-package.js';
import {
  activatedVersion,
  type ActivatedSkill,
  type SkillIdentity,
  availableVersion,
  currentVersion,
  lockAttempt,
  type SkillAttempt,
  type SkillCandidate,
  type SkillRef,
} from './skill-selection.js';

export {
  type ActivatedSkill,
  type SkillIdentity,
  activeSkill,
  requestedSkill,
  withSkillUse,
  type SkillAttempt,
  type SkillCandidate,
  type SkillRef,
} from './skill-selection.js';

const summary = Prisma.sql`s.id, s.version, v.name, v.slug, v.description, v.enabled, v.auto_trigger AS "autoTrigger"`;

// PostgreSQL text cannot represent NUL or unpaired UTF-16 surrogates.
function checkDatabaseText(...values: (string | undefined)[]) {
  if (
    values.some(
      (text) => text?.includes('\0') || (text && /\p{Surrogate}/u.test(text)),
    )
  ) {
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  }
}

function handleConflict(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  ) {
    throw new BusinessException(ErrorCode.CONFLICT);
  }
  throw error;
}

async function lockSkill(
  tx: Prisma.TransactionClient,
  userId: number,
  id: string,
  expectedVersion: number,
) {
  const [row] = await tx.$queryRaw<SkillRef[]>`
    SELECT id, version FROM personal_skills
    WHERE id = ${id}::uuid AND user_id = ${userId} AND deleted_at IS NULL
    FOR UPDATE
  `;
  if (!row) throw new BusinessException(ErrorCode.NOT_FOUND);
  if (row.version !== expectedVersion) {
    throw new BusinessException(ErrorCode.CONFLICT);
  }
  return row;
}

type Snapshot = SkillSummary &
  Pick<SkillVersion, 'instructions' | 'packageMetadata' | 'storageManifest'>;

function scope(userId: number, { id, version }: SkillRef): SkillStorageScope {
  return { userId, skillId: id, version };
}

function checkCancellation(signal?: AbortSignal) {
  if (signal?.aborted) throw new ServiceUnavailableException();
}

@Injectable()
export class SkillService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(SkillStorageProvider)
    private readonly storage?: SkillStorageProvider,
  ) {}

  async listSkills(
    userId: number,
    { cursor, search = '', limit = 20, enabled }: Partial<SkillQueryDto>,
  ): Promise<SkillList> {
    const term = search.trim();
    checkDatabaseText(term);
    const page = skillCursor(userId, term, enabled);
    const match = term
      ? Prisma.sql`AND (strpos(lower(v.name), lower(${term})) > 0
          OR strpos(lower(v.slug), lower(${term})) > 0
          OR strpos(lower(v.description), lower(${term})) > 0)`
      : Prisma.empty;
    const rows = await this.prisma.$queryRaw<
      (SkillSummary & { createdAt: Date })[]
    >`
      SELECT ${summary}, s.created_at AS "createdAt" ${currentVersion}
      WHERE s.user_id = ${userId} AND s.deleted_at IS NULL
        ${enabled === undefined ? Prisma.empty : Prisma.sql`AND v.enabled = ${enabled}`}
        ${match} ${page.boundary(cursor)}
      ORDER BY s.created_at DESC, s.id DESC LIMIT ${limit + 1}
    `;
    return {
      list: rows
        .slice(0, limit)
        .map(
          ({ id, version, name, slug, description, enabled, autoTrigger }) => ({
            id,
            version,
            name,
            slug,
            description,
            enabled,
            autoTrigger,
          }),
        ),
      nextCursor: rows.length > limit ? page.encode(rows[limit - 1]) : null,
    };
  }

  private async ownedSnapshot(userId: number, id: string) {
    const [row] = await this.prisma.$queryRaw<Snapshot[]>`
      SELECT ${summary}, v.instructions, v.package_metadata AS "packageMetadata",
        v.storage_manifest AS "storageManifest" ${currentVersion}
      JOIN users u ON u.id=s.user_id
      WHERE s.user_id=${userId} AND s.deleted_at IS NULL AND u.is_active AND s.id=${id}::uuid
    `;
    if (!row) throw new BusinessException(ErrorCode.NOT_FOUND);
    return row;
  }

  private async readFile(
    userId: number,
    ref: SkillRef,
    manifest: unknown,
    path: string,
    signal?: AbortSignal,
  ) {
    checkCancellation(signal);
    try {
      if (!this.storage) throw new ServiceUnavailableException();
      const content = await this.storage.read(
        scope(userId, ref),
        manifest,
        path,
        signal,
      );
      checkCancellation(signal);
      return content;
    } catch {
      throw new ServiceUnavailableException();
    }
  }

  private async hydrate(
    userId: number,
    row: Snapshot,
    signal?: AbortSignal,
  ): Promise<Skill> {
    checkCancellation(signal);
    const { instructions, packageMetadata, storageManifest, ...detail } = row;
    if (instructions !== null) {
      if (storageManifest !== null || packageMetadata !== null)
        throw new ServiceUnavailableException();
      return { ...detail, instructions };
    }
    const { referencePaths, ...fields } = parseMetadata(packageMetadata);
    const read = (path: string) =>
      this.readFile(userId, row, storageManifest, path, signal);
    const [markdown, dependencies, references] = await Promise.all([
      read('SKILL.md'),
      read('best.json'),
      Promise.all(
        (referencePaths ?? []).map(async (path) => ({
          path,
          content: await read(path),
        })),
      ),
    ]);
    if (dependencies !== dependencyFile(fields))
      throw new ServiceUnavailableException();
    const parsed = skillPackageFieldsSchema.safeParse({
      ...fields,
      ...(referencePaths && { references }),
    });
    if (!parsed.success) throw new ServiceUnavailableException();
    const body = readInstructions({ ...detail, ...fields }, markdown);
    const [current] = await this.prisma.$queryRaw<SkillRef[]>`
      SELECT s.id,s.version FROM personal_skills s JOIN users u ON u.id=s.user_id
      WHERE s.id=${row.id}::uuid AND s.user_id=${userId} AND s.deleted_at IS NULL AND u.is_active
    `;
    checkCancellation(signal);
    if (!current) throw new BusinessException(ErrorCode.NOT_FOUND);
    if (current.version !== row.version)
      throw new BusinessException(ErrorCode.CONFLICT);
    return { ...detail, instructions: body, ...parsed.data };
  }

  async getSkill(
    userId: number,
    id: string,
    signal?: AbortSignal,
  ): Promise<Skill> {
    return this.hydrate(userId, await this.ownedSnapshot(userId, id), signal);
  }

  async createSkill(
    userId: number,
    input: CreateSkillDto,
    signal?: AbortSignal,
  ): Promise<Skill> {
    const fields = validateDraft(input);
    return this.save(userId, { id: randomUUID(), version: 1 }, fields, signal);
  }

  async updateSkill(
    userId: number,
    id: string,
    input: UpdateSkillDto,
    signal?: AbortSignal,
  ): Promise<Skill> {
    const parsed = updateSkillSchema.safeParse(input);
    if (!parsed.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const { expectedVersion, ...patch } = parsed.data;
    const current = await this.ownedSnapshot(userId, id);
    if (
      current.version !== expectedVersion ||
      expectedVersion === 2_147_483_647
    )
      throw new BusinessException(ErrorCode.CONFLICT);
    const {
      id: skillId,
      version,
      ...fields
    } = await this.hydrate(userId, current, signal);
    const merged = validateDraft({
      ...fields,
      ...Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined),
      ),
    });
    return this.save(
      userId,
      { id: skillId, version: version + 1 },
      merged,
      signal,
    );
  }

  private async save(
    userId: number,
    ref: SkillRef,
    fields: CreateSkillDto,
    signal?: AbortSignal,
  ): Promise<Skill> {
    const { id, version } = ref;
    checkCancellation(signal);
    // Reject an inactive account or a known collision before allocating objects.
    const [owner] = await this.prisma.$queryRaw<{ taken: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM personal_skills s WHERE s.user_id=u.id AND s.slug=${fields.slug}
        AND s.id<>${id}::uuid AND s.deleted_at IS NULL) AS taken
      FROM users u WHERE u.id=${userId} AND u.is_active
    `;
    if (!owner) throw new BusinessException(ErrorCode.FORBIDDEN);
    if (owner.taken) throw new BusinessException(ErrorCode.CONFLICT);
    checkCancellation(signal);
    const files = packageFiles(fields);
    let staged: StagedSkill;
    try {
      if (!this.storage) throw new ServiceUnavailableException();
      staged = await this.storage.stage(scope(userId, ref), files, signal);
    } catch {
      throw new ServiceUnavailableException();
    }

    let readyToCommit = false;
    try {
      checkCancellation(signal);
      const storageManifest = checkedManifest(staged.manifest, files);
      const packageMetadata = packageIndex(fields);
      await this.prisma.$transaction(async (tx) => {
        const [active] = await tx.$queryRaw<{ id: number }[]>`
          SELECT id FROM users WHERE id=${userId} AND is_active FOR SHARE
        `;
        if (!active) throw new BusinessException(ErrorCode.FORBIDDEN);
        if (version === 1) {
          await tx.personalSkill.create({
            data: { id, userId, slug: fields.slug },
            select: { id: true },
          });
        } else {
          await lockSkill(tx, userId, id, version - 1);
          await tx.personalSkill.update({
            where: { id, userId, deletedAt: null, version: version - 1 },
            data: { version, slug: fields.slug },
            select: { id: true },
          });
        }
        const { name, slug, description, enabled, autoTrigger } = fields;
        await tx.skillVersion.create({
          data: {
            skillId: id,
            version,
            name,
            slug,
            description,
            enabled,
            autoTrigger,
            packageMetadata,
            storageManifest,
          },
          select: { skillId: true },
        });
        checkCancellation(signal);
        readyToCommit = true;
      });
    } catch (error) {
      if (!readyToCommit) {
        await staged.discard().catch(() => undefined);
        if (error instanceof BusinessException) throw error;
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        )
          throw new BusinessException(ErrorCode.CONFLICT);
        throw new ServiceUnavailableException();
      }
      // The driver may have lost the COMMIT acknowledgement. Absence is not
      // proof of rollback; keep the attempt unless reconciliation proves success.
      const persisted = await this.prisma.skillVersion
        .findFirst({
          where: {
            skillId: id,
            version,
            skill: {
              userId,
              deletedAt: null,
              version,
              user: { isActive: true },
            },
          },
          select: { storageManifest: true },
        })
        .catch(() => null);
      const manifest = persisted?.storageManifest;
      if (
        !manifest ||
        typeof manifest !== 'object' ||
        Array.isArray(manifest) ||
        manifest.attempt !== staged.manifest.attempt
      ) {
        throw new ServiceUnavailableException();
      }
    }
    staged.commit();
    return { ...ref, ...fields };
  }

  async deleteSkill(
    userId: number,
    id: string,
    expectedVersion: number,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockSkill(tx, userId, id, expectedVersion);
      await tx.personalSkill.update({
        where: { id, userId, deletedAt: null, version: expectedVersion },
        data: { deletedAt: new Date() },
        select: { id: true },
      });
    });
  }

  async listCandidates(userId: number): Promise<SkillCandidate[]> {
    return this.prisma.$queryRaw<SkillCandidate[]>`
      SELECT s.id, s.version, v.name, v.description ${currentVersion}
      WHERE s.user_id = ${userId} AND s.deleted_at IS NULL AND v.enabled AND v.auto_trigger
      ORDER BY s.created_at DESC, s.id DESC
    `;
  }

  async bindSelection(
    tx: Prisma.TransactionClient,
    userId: number,
    messageId: string,
    requested: SkillRef | null,
    retry?: SkillAttempt,
  ): Promise<SkillCandidate | null> {
    if (retry && requested) throw new BusinessException(ErrorCode.CONFLICT);
    const prior = retry?.skillUse;
    const ref = prior
      ? { id: prior.skillId, version: prior.version }
      : requested;
    if (!ref) return null;
    const manual = prior?.manual ?? true;
    await lockAttempt(tx, userId, messageId);
    const [skill] = await tx.$queryRaw<SkillCandidate[]>`
      SELECT s.id, s.version, v.name, v.description ${availableVersion(userId, ref, !manual)}
      FOR SHARE OF s
    `;
    if (!skill) throw new BusinessException(ErrorCode.CONFLICT);
    await tx.messageSkill
      .create({
        data: { messageId, skillId: skill.id, version: skill.version, manual },
        select: { messageId: true },
      })
      .catch(handleConflict);
    return skill;
  }

  async loadSkill(
    userId: number,
    ref: SkillRef,
    automatic: boolean,
    signal?: AbortSignal,
  ) {
    checkCancellation(signal);
    const [row] = await this.prisma.$queryRaw<
      (Pick<
        Snapshot,
        | 'id'
        | 'version'
        | 'name'
        | 'slug'
        | 'description'
        | 'instructions'
        | 'storageManifest'
      > & { sourceVersion: string | null })[]
    >`
      SELECT s.id,s.version,v.name,v.slug,v.description,v.instructions,
        v.package_metadata ->> 'sourceVersion' AS "sourceVersion",v.storage_manifest AS "storageManifest"
      ${availableVersion(userId, ref, automatic)}
    `;
    if (!row) throw new BusinessException(ErrorCode.CONFLICT);
    const { id, version, name, instructions } = row;
    if (instructions !== null) return { id, version, name, instructions };
    const markdown = await this.readFile(
      userId,
      row,
      row.storageManifest,
      'SKILL.md',
      signal,
    );
    const body = readInstructions(
      { ...row, sourceVersion: row.sourceVersion ?? undefined },
      markdown,
    );
    const [valid] = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT s.id ${availableVersion(userId, row, automatic)}
    `;
    checkCancellation(signal);
    if (!valid) throw new BusinessException(ErrorCode.CONFLICT);
    return { id, version, name, instructions: body };
  }

  private async activatedMetadata(
    identity: SkillIdentity,
    ref: SkillRef,
    purpose: 'generation' | 'history',
  ): Promise<ActivatedSkill> {
    const [skill] = await this.prisma.$queryRaw<
      (SkillRef & { metadata: unknown })[]
    >`
      SELECT s.id, s.version, v.package_metadata AS metadata
      ${activatedVersion(identity, ref, purpose)}
    `;
    if (!skill) throw new BusinessException(ErrorCode.CONFLICT);
    const {
      requires = [],
      optional = [],
      referencePaths = [],
    } = parseMetadata(skill.metadata);
    return {
      id: skill.id,
      version: skill.version,
      requires,
      optional,
      referencePaths,
    };
  }

  getActivatedSkill(
    identity: SkillIdentity,
    ref: SkillRef,
  ): Promise<ActivatedSkill> {
    return this.activatedMetadata(identity, ref, 'generation');
  }

  async canUseSkillTool(
    identity: SkillIdentity,
    ref: SkillRef,
    toolId: string,
    purpose: 'generation' | 'history' = 'generation',
  ): Promise<boolean> {
    if (!skillToolIdSchema.safeParse(toolId).success) return false;
    try {
      const { requires, optional } = await this.activatedMetadata(
        identity,
        ref,
        purpose,
      );
      return requires.includes(toolId) || optional.includes(toolId);
    } catch (error) {
      if (
        error instanceof BusinessException &&
        error.code === ErrorCode.CONFLICT
      )
        return false;
      throw error;
    }
  }

  async readSkillResource(
    identity: SkillIdentity,
    ref: SkillRef,
    path: string,
    signal?: AbortSignal,
  ): Promise<SkillReferenceFile> {
    if (!skillReferencePathSchema.safeParse(path).success)
      throw new BusinessException(ErrorCode.CONFLICT);
    const [row] = await this.prisma.$queryRaw<
      (SkillRef & Pick<SkillVersion, 'storageManifest'>)[]
    >`
      SELECT s.id,s.version,v.storage_manifest AS "storageManifest"
      ${activatedVersion(identity, ref, 'generation')}
      AND (v.package_metadata -> 'referencePaths') ? ${path}::text
    `;
    if (!row) throw new BusinessException(ErrorCode.CONFLICT);
    const content = await this.readFile(
      identity.userId,
      row,
      row.storageManifest,
      path,
      signal,
    );
    const parsed = skillPackageFieldsSchema.safeParse({
      references: [{ path, content }],
    });
    if (!parsed.success || !parsed.data.references?.length)
      throw new ServiceUnavailableException();
    await this.getActivatedSkill(identity, row);
    checkCancellation(signal);
    return parsed.data.references[0];
  }

  async activateSkill(
    userId: number,
    messageId: string,
    ref: SkillRef,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockAttempt(tx, userId, messageId);
      const bound = await tx.messageSkill.findUnique({
        where: { messageId },
        select: { skillId: true, version: true, manual: true, activated: true },
      });
      if (
        bound &&
        (bound.activated ||
          bound.skillId !== ref.id.toLowerCase() ||
          bound.version !== ref.version)
      ) {
        throw new BusinessException(ErrorCode.CONFLICT);
      }
      // The version might have changed while the model was choosing or
      // while the runtime was checking the instruction budget.
      const [skill] = await tx.$queryRaw<{ id: string }[]>`
        SELECT s.id ${availableVersion(userId, ref, !bound?.manual)} FOR SHARE OF s
      `;
      if (!skill) throw new BusinessException(ErrorCode.CONFLICT);
      if (bound) {
        await tx.messageSkill.update({
          where: { messageId },
          data: { activated: true },
          select: { messageId: true },
        });
      } else {
        await tx.messageSkill.create({
          data: {
            messageId,
            skillId: skill.id,
            version: ref.version,
            manual: false,
            activated: true,
          },
          select: { messageId: true },
        });
      }
    });
  }
}
