import { createHash, randomUUID } from 'node:crypto';
import { ErrorCode, createSkillSchema } from '@best/contracts';
import { previewSkillPackage } from '@best/contracts/skill-package';
import { ServiceUnavailableException } from '@nestjs/common';
import type {
  SkillStorageProvider,
  SkillStorageFile,
} from '../../../../../src/modules/agent/skill/storage/skill-storage.provider.js';
import { packageFiles } from '../../../../../src/modules/agent/skill/skill-package.js';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import { Prisma } from '../../../../../src/generated/prisma/client.js';
import {
  SkillService,
  activeSkill,
  requestedSkill,
  withSkillUse,
} from '../../../../../src/modules/agent/skill/skill.service.js';

const ref = { id: randomUUID(), version: 1 };
const messageId = randomUUID();
const draft = createSkillSchema.parse({
  name: '原名',
  slug: 'sample',
  instructions: '  # 标题\r\n\t正文  ',
});
const candidate = { ...ref, name: draft.name, description: draft.description };
const use = {
  skillId: ref.id,
  version: ref.version,
  manual: true,
  activated: false,
  snapshot: { name: draft.name },
};
const conflict = { code: ErrorCode.CONFLICT };

function manifestFor(files: readonly SkillStorageFile[]) {
  return {
    schemaVersion: 1 as const,
    attempt: randomUUID(),
    files: files.map(({ path, content }) => ({
      path,
      bytes: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    })),
  };
}

function fixture() {
  const commit = vi.fn();
  const discard = vi.fn(async () => {});
  const storage = {
    stage: vi.fn<SkillStorageProvider['stage']>(async (_scope, files) => ({
      manifest: manifestFor(files),
      commit,
      discard,
    })),
    read: vi.fn<SkillStorageProvider['read']>(),
  };
  const db = {
    $transaction: vi.fn((work: (tx: unknown) => Promise<unknown>) => work(db)),
    $queryRaw: vi.fn(),
    personalSkill: { create: vi.fn(), update: vi.fn() },
    skillVersion: { create: vi.fn(), findFirst: vi.fn() },
    messageSkill: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  };
  const tx = db as unknown as PrismaService;
  return {
    db,
    tx,
    storage,
    commit,
    discard,
    skills: new SkillService(tx, storage),
  };
}

describe('SkillService', () => {
  it('only exposes public summaries and binds pagination to owner and filters', async () => {
    const { db, skills } = fixture();
    const row = { ...draft, ...ref, createdAt: new Date() };
    db.$queryRaw.mockResolvedValueOnce([row, { ...row, id: randomUUID() }]);
    const query = { search: '百分号%', enabled: true, limit: 1 };
    const page = await skills.listSkills(7, query);
    expect(page.list).toEqual([
      { ...candidate, slug: draft.slug, enabled: true, autoTrigger: false },
    ]);
    const cursor = page.nextCursor!;
    for (const result of [
      () => skills.listSkills(8, { ...query, cursor }),
      () => skills.listSkills(7, { ...query, cursor, enabled: false }),
      () => skills.listSkills(7, { ...query, cursor, search: '' }),
      () => skills.listSkills(7, { ...query, cursor: cursor + '=' }),
    ]) {
      await expect(result()).rejects.toMatchObject({
        code: ErrorCode.INVALID_PARAMS,
      });
    }
    expect(db.$queryRaw).toHaveBeenCalledOnce();
    db.$queryRaw.mockResolvedValueOnce([]);
    await expect(skills.listSkills(7, { ...query, cursor })).resolves.toEqual({
      list: [],
      nextCursor: null,
    });
  });

  it('rejects text that cannot round-trip through PostgreSQL before issuing SQL', async () => {
    const { db, skills } = fixture();
    const invalid = { code: ErrorCode.INVALID_PARAMS };
    await expect(
      skills.createSkill(7, { ...draft, instructions: 'a\0b' }),
    ).rejects.toMatchObject(invalid);
    await expect(
      skills.updateSkill(7, ref.id, { expectedVersion: 1, name: '\ud800' }),
    ).rejects.toMatchObject(invalid);
    await expect(skills.listSkills(7, { search: '\0' })).rejects.toMatchObject(
      invalid,
    );
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('returns the complete automatic directory without instructions or pagination', async () => {
    const { db, skills } = fixture();
    const candidates = Array.from({ length: 105 }, () => ({
      ...candidate,
      id: randomUUID(),
    }));
    db.$queryRaw.mockResolvedValueOnce(candidates);
    await expect(skills.listCandidates(7)).resolves.toEqual(candidates);
    const [sql, ...values] = db.$queryRaw.mock.calls[0];
    expect(values).toContain(7);
    expect(sql.join(' ')).toContain('v.enabled AND v.auto_trigger');
    expect(sql.join(' ')).not.toMatch(
      /instructions|package_metadata|reference_contents|limit/i,
    );
  });

  it('maps a concurrent slug collision to conflict without inserting a snapshot', async () => {
    const { db, skills } = fixture();
    db.$queryRaw.mockResolvedValue([{ taken: false }]);
    db.personalSkill.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('duplicate', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    await expect(skills.createSkill(7, draft)).rejects.toMatchObject(conflict);
    expect(db.skillVersion.create).not.toHaveBeenCalled();
  });

  it('appends a version even for a settings change and preserves the original Markdown', async () => {
    const { db, skills, storage } = fixture();
    db.$queryRaw
      .mockResolvedValueOnce([
        { ...ref, ...draft, packageMetadata: null, storageManifest: null },
      ])
      .mockResolvedValue([ref]);
    db.personalSkill.update.mockResolvedValue({ ...ref, version: 2 });
    const change = {
      expectedVersion: 1,
      autoTrigger: true,
      enabled: false,
      instructions: undefined,
    };
    const updated = await skills.updateSkill(7, ref.id, change);
    expect(updated).toEqual({
      ...draft,
      ...ref,
      version: 2,
      autoTrigger: true,
      enabled: false,
    });
    const write = db.skillVersion.create.mock.calls[0][0].data;
    expect(write).toMatchObject({
      skillId: ref.id,
      version: 2,
      enabled: false,
      autoTrigger: true,
      packageMetadata: {},
    });
    expect(write).not.toHaveProperty('instructions');
    expect(
      storage.stage.mock.calls[0][1][0].content.endsWith(draft.instructions),
    ).toBe(true);
  });

  it('rejects unavailable and stale edits and deletes before writing', async () => {
    const { db, skills } = fixture();
    for (const [rows, code] of [
      [[], ErrorCode.NOT_FOUND],
      [[ref], ErrorCode.CONFLICT],
    ] as const) {
      db.$queryRaw.mockResolvedValue(rows);
      await expect(
        skills.updateSkill(7, ref.id, { expectedVersion: 2, name: '改名' }),
      ).rejects.toMatchObject({ code });
      await expect(skills.deleteSkill(7, ref.id, 2)).rejects.toMatchObject({
        code,
      });
    }
    expect(db.personalSkill.update).not.toHaveBeenCalled();
    expect(db.skillVersion.create).not.toHaveBeenCalled();
  });

  it('keeps request identity distinct from an activated name snapshot', () => {
    expect(requestedSkill({ skillUse: use })).toEqual(ref);
    expect(activeSkill({ skillUse: use })).toBeNull();
    const automatic = { skillUse: { ...use, manual: false, activated: true } };
    expect(requestedSkill(automatic)).toBeNull();
    expect(activeSkill(automatic)).toEqual({ ...ref, name: draft.name });
    expect(withSkillUse.skillUse.select.snapshot).toEqual({
      select: { name: true },
    });
  });

  it('does not rerank or bind a skill on an unbound legacy retry', async () => {
    const { db, tx, skills } = fixture();
    const legacy = { skillUse: null };
    expect(activeSkill(legacy)).toBeNull();
    expect(requestedSkill(legacy)).toBeNull();
    await expect(
      skills.bindSelection(tx, 7, messageId, null, legacy),
    ).resolves.toBeNull();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('pins the automatic retry to its exact version and waits for actual use', async () => {
    const { db, tx, skills } = fixture();
    const retry = { skillUse: { ...use, manual: false, activated: true } };
    db.$queryRaw
      .mockResolvedValueOnce([{ id: messageId }])
      .mockResolvedValueOnce([candidate]);
    db.messageSkill.create.mockResolvedValue({ messageId });
    await expect(
      skills.bindSelection(tx, 7, messageId, null, retry),
    ).resolves.toEqual(candidate);
    expect(db.messageSkill.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { messageId, skillId: ref.id, version: 1, manual: false },
      }),
    );
    await expect(
      skills.bindSelection(tx, 7, messageId, ref, retry),
    ).rejects.toMatchObject(conflict);
  });

  it('rejects changed versions at admission, on-demand load and activation', async () => {
    const { db, tx, skills } = fixture();
    db.$queryRaw
      .mockResolvedValueOnce([{ id: messageId }])
      .mockResolvedValueOnce([]);
    await expect(
      skills.bindSelection(tx, 7, messageId, ref),
    ).rejects.toMatchObject(conflict);
    db.$queryRaw.mockResolvedValueOnce([]);
    await expect(skills.loadSkill(7, ref, true)).rejects.toMatchObject(
      conflict,
    );
    db.$queryRaw
      .mockResolvedValueOnce([{ id: messageId }])
      .mockResolvedValueOnce([]);
    db.messageSkill.findUnique.mockResolvedValue(use);
    await expect(skills.activateSkill(7, messageId, ref)).rejects.toMatchObject(
      conflict,
    );
    expect(db.messageSkill.update).not.toHaveBeenCalled();
    expect(db.messageSkill.create).not.toHaveBeenCalled();
  });

  it('rejects a second activation or a substitution for a manual choice', async () => {
    const { db, skills } = fixture();
    db.$queryRaw.mockResolvedValue([{ id: messageId }]);
    db.messageSkill.findUnique
      .mockResolvedValueOnce({ ...use, activated: true })
      .mockResolvedValueOnce(use);
    await expect(skills.activateSkill(7, messageId, ref)).rejects.toMatchObject(
      conflict,
    );
    await expect(
      skills.activateSkill(7, messageId, { ...ref, id: randomUUID() }),
    ).rejects.toMatchObject(conflict);
    expect(db.messageSkill.update).not.toHaveBeenCalled();
    expect(db.messageSkill.create).not.toHaveBeenCalled();
  });
});

describe('Personal skill packages', () => {
  const identity = {
    userId: 7,
    conversationId: randomUUID(),
    assistantId: messageId,
  };
  const tool = 'fixture.read@1';
  const files = [
    { path: 'references/z.md', content: '  标题\r\n第二行  ' },
    { path: 'references/a.txt', content: 'a' },
  ];
  const dependencies = { requires: [tool], optional: ['other.read@1'] };
  const fields = {
    ...draft,
    ...dependencies,
    sourceVersion: 'v1',
    references: files,
  };
  const metadata = {
    ...dependencies,
    sourceVersion: 'v1',
    referencePaths: files.map((file) => file.path),
  };
  const stored = packageFiles(fields);
  const snapshot = {
    ...ref,
    ...draft,
    instructions: null,
    packageMetadata: metadata,
    storageManifest: manifestFor(stored),
  };
  const invalid = { code: ErrorCode.INVALID_PARAMS };
  function existing() {
    const context = fixture();
    context.db.$queryRaw.mockResolvedValue([snapshot]);
    context.storage.read.mockImplementation(
      async (_scope, _manifest, path) =>
        stored.find((file) => file.path === path)!.content,
    );
    return context;
  }

  it('serializes separate standard files with canonical quoted header and no cloud fields', async () => {
    const { db, skills, storage, commit, discard } = fixture();
    db.$queryRaw.mockResolvedValue([{ taken: false }]);
    const rich = {
      ...fields,
      name: '示例 "TEST"\n---',
      description: 'when: #demo',
      enabled: false,
      autoTrigger: true,
    };
    const result = await skills.createSkill(7, rich);
    const [scope, uploaded] = storage.stage.mock.calls[0];
    expect(scope).toEqual({ userId: 7, skillId: result.id, version: 1 });
    expect(uploaded.map((file) => file.path)).toEqual([
      'SKILL.md',
      'best.json',
      ...metadata.referencePaths,
    ]);
    expect(previewSkillPackage({ files: uploaded })).toMatchObject({
      ok: true,
      value: { draft: { ...rich, enabled: true, autoTrigger: false } },
    });
    const row = db.skillVersion.create.mock.calls[0][0].data;
    expect(row.packageMetadata).toEqual(metadata);
    expect(JSON.stringify(row)).not.toContain('第二行');
    expect(row).not.toHaveProperty('instructions');
    expect(commit).toHaveBeenCalledOnce();
    expect(discard).not.toHaveBeenCalled();
  });

  it('round-trips old editable text without requiring import compatibility', async () => {
    const { db, skills, storage } = fixture();
    const old = {
      ...draft,
      name: 'a\u0085b',
      instructions: '  \r\n---\n\u0001正文\t\n',
    };
    const objects = packageFiles(old);
    db.$queryRaw.mockResolvedValue([
      {
        ...old,
        ...ref,
        instructions: null,
        packageMetadata: {},
        storageManifest: manifestFor(objects),
      },
    ]);
    storage.read.mockImplementation(
      async (_scope, _manifest, path) =>
        objects.find((file) => file.path === path)!.content,
    );
    await expect(skills.getSkill(7, ref.id)).resolves.toStrictEqual({
      ...ref,
      ...old,
    });
  });

  it('preserves omitted fields, replaces whole arrays and honours explicit clears', async () => {
    const { db, skills, storage } = existing();
    await expect(
      skills.updateSkill(7, ref.id, {
        expectedVersion: 1,
        enabled: false,
        references: undefined,
      }),
    ).resolves.toEqual({ ...fields, ...ref, version: 2, enabled: false });
    await expect(
      skills.updateSkill(7, ref.id, {
        expectedVersion: 1,
        requires: [],
        optional: [tool],
        references: [],
      }),
    ).resolves.toEqual({
      ...fields,
      ...ref,
      version: 2,
      requires: [],
      optional: [tool],
      references: [],
    });
    expect(storage.stage.mock.calls[1][1].map((file) => file.path)).toEqual([
      'SKILL.md',
      'best.json',
    ]);
    expect(
      db.skillVersion.create.mock.calls[1][0].data.packageMetadata,
    ).toEqual({
      requires: [],
      optional: [tool],
      sourceVersion: 'v1',
      referencePaths: [],
    });
  });

  it('rejects a duplicate across the stored and patched dependency groups before incrementing', async () => {
    const { db, skills } = existing();
    for (const optional of [
      [tool],
      Array.from({ length: 16 }, (_, i) => `test.read@${i + 1}`),
    ]) {
      await expect(
        skills.updateSkill(7, ref.id, { expectedVersion: 1, optional }),
      ).rejects.toMatchObject(invalid);
    }
    expect(db.personalSkill.update).not.toHaveBeenCalled();
    expect(db.skillVersion.create).not.toHaveBeenCalled();
  });

  it('validates writes even without HTTP and never forwards invalid data to storage', async () => {
    const { db, skills } = fixture();
    for (const references of [
      [files[0], files[0]],
      [{ ...files[0], content: '界'.repeat(2001) }],
      [{ ...files[0], content: 'password: example' }],
    ]) {
      await expect(
        skills.createSkill(7, { ...fields, references }),
      ).rejects.toMatchObject(invalid);
      await expect(
        skills.updateSkill(7, ref.id, { expectedVersion: 1, references }),
      ).rejects.toMatchObject(invalid);
    }
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('fails closed on a changed header, invalid manifest or failed read and never stages a replacement', async () => {
    for (const body of ['wrong header', 'bad manifest', null]) {
      const { skills, storage } = existing();
      if (!body) storage.read.mockRejectedValue(new Error('private endpoint'));
      else
        storage.read.mockImplementation(async (_s, _m, path) =>
          path === (body === 'wrong header' ? 'SKILL.md' : 'best.json')
            ? body
            : stored.find((file) => file.path === path)!.content,
        );
      await expect(
        skills.updateSkill(7, ref.id, { expectedVersion: 1, enabled: false }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(storage.stage).not.toHaveBeenCalled();
    }
  });

  it('reads only SKILL.md and rechecks availability after slow I/O', async () => {
    const { skills, db, storage } = existing();
    db.$queryRaw
      .mockResolvedValueOnce([{ ...snapshot, sourceVersion: 'v1' }])
      .mockResolvedValueOnce([]);
    await expect(skills.loadSkill(7, ref, true)).rejects.toMatchObject(
      conflict,
    );
    expect(storage.read.mock.calls.map((call) => call[2])).toEqual([
      'SKILL.md',
    ]);
  });

  it('reads only metadata on activation and normalizes missing legacy arrays', async () => {
    const { db, skills } = fixture();
    db.$queryRaw
      .mockResolvedValueOnce([{ ...ref, metadata }])
      .mockResolvedValueOnce([{ ...ref, metadata: null }]);
    await expect(skills.getActivatedSkill(identity, ref)).resolves.toEqual({
      ...ref,
      ...dependencies,
      referencePaths: metadata.referencePaths,
    });
    await expect(skills.getActivatedSkill(identity, ref)).resolves.toEqual({
      ...ref,
      requires: [],
      optional: [],
      referencePaths: [],
    });
    const [sql, binding] = db.$queryRaw.mock.calls[0];
    expect(sql.join(' ')).not.toMatch(/instructions|reference_contents/);
    expect(binding.values).toEqual([
      7,
      ref.id,
      ref.version,
      identity.conversationId,
      messageId,
    ]);
    for (const clause of [
      'ms.activated',
      'ms.manual OR v.auto_trigger',
      "m.status = 'generating'",
      'u.is_active',
      'v.enabled',
      's.deleted_at IS NULL',
      'c.deleted_at IS NULL',
      'c.user_id = s.user_id',
    ]) {
      expect(binding.sql).toContain(clause);
    }
  });

  it('rejects unsafe keys without SQL and projects a single allowed file with a fresh binding check', async () => {
    const { db, skills, storage } = existing();
    for (const path of [
      'references/../a.txt',
      'references/a%2etxt',
      'references/A.txt',
      'references/con.md',
      '/references/a.txt',
    ]) {
      await expect(
        skills.readSkillResource(identity, ref, path),
      ).rejects.toMatchObject(conflict);
    }
    expect(db.$queryRaw).not.toHaveBeenCalled();
    db.$queryRaw
      .mockResolvedValueOnce([snapshot])
      .mockResolvedValueOnce([{ ...ref, metadata }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([snapshot])
      .mockResolvedValueOnce([]);
    const read = () => skills.readSkillResource(identity, ref, files[0].path);
    await expect(read()).resolves.toEqual(files[0]);
    await expect(read()).rejects.toMatchObject(conflict);
    await expect(read()).rejects.toMatchObject(conflict);
    expect(storage.read.mock.calls.map((call) => call[2])).toEqual([
      files[0].path,
      files[0].path,
    ]);
    const [sql, binding, key] = db.$queryRaw.mock.calls[0];
    expect(sql.join(' ')).toContain("v.package_metadata -> 'referencePaths'");
    expect(key).toBe(files[0].path);
    expect(binding.sql).toContain("m.status = 'generating'");
  });

  it('keeps inline revisions readable without a provider but refuses new writes', async () => {
    const { tx, db } = fixture();
    const offline = new SkillService(tx);
    db.$queryRaw
      .mockResolvedValueOnce([
        { ...ref, ...draft, storageManifest: null, packageMetadata: null },
      ])
      .mockResolvedValue([{ taken: false }]);
    await expect(offline.getSkill(7, ref.id)).resolves.toStrictEqual({
      ...ref,
      ...draft,
    });
    await expect(offline.createSkill(7, draft)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('refuses stale, inactive and already-taken operations before storage I/O', async () => {
    const { db, skills, storage } = fixture();
    db.$queryRaw
      .mockResolvedValueOnce([snapshot])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ taken: true }]);
    await expect(
      skills.updateSkill(7, ref.id, { expectedVersion: 2, name: 'new' }),
    ).rejects.toMatchObject(conflict);
    await expect(skills.createSkill(7, draft)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    await expect(skills.createSkill(7, draft)).rejects.toMatchObject(conflict);
    expect(storage.stage).not.toHaveBeenCalled();
    expect(storage.read).not.toHaveBeenCalled();
  });

  it('discards only the rejected attempt on cancellation, damaged upload or permission loss', async () => {
    for (const reason of ['abort', 'integrity', 'revoked']) {
      const { db, skills, storage, commit, discard } = fixture();
      const controller = new AbortController();
      db.$queryRaw
        .mockResolvedValueOnce([{ taken: false }])
        .mockResolvedValueOnce([]);
      storage.stage.mockImplementation(async (_scope, files, signal) => {
        expect(signal).toBe(controller.signal);
        expect(db.$transaction).not.toHaveBeenCalled();
        const manifest = manifestFor(files);
        if (reason === 'abort') controller.abort();
        if (reason === 'integrity') manifest.files[0].bytes++;
        return { manifest, commit, discard };
      });
      const saving = skills.createSkill(7, draft, controller.signal);
      if (reason === 'revoked')
        await expect(saving).rejects.toMatchObject({
          code: ErrorCode.FORBIDDEN,
        });
      else
        await expect(saving).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
      expect(db.skillVersion.create).not.toHaveBeenCalled();
      expect(discard).toHaveBeenCalledOnce();
      expect(commit).not.toHaveBeenCalled();
    }
  });

  it('reconciles a lost commit acknowledgement without deleting a possibly committed object', async () => {
    for (const outcome of ['same', 'other', 'absent', 'unreachable']) {
      const { db, skills, commit, discard } = fixture();
      db.$queryRaw.mockResolvedValue([{ taken: false }]);
      db.$transaction.mockImplementation(async (work) => {
        await work(db);
        throw new Error('sensitive database transport detail');
      });
      db.skillVersion.findFirst.mockImplementation(async () => {
        if (outcome === 'unreachable') throw new Error('connection lost');
        if (outcome === 'absent') return null;
        return {
          storageManifest:
            outcome === 'same'
              ? db.skillVersion.create.mock.calls[0][0].data.storageManifest
              : { attempt: randomUUID() },
        };
      });
      const saving = skills.createSkill(7, draft);
      if (outcome === 'same')
        await expect(saving).resolves.toMatchObject({ ...draft, version: 1 });
      else
        await expect(saving).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
      expect(commit).toHaveBeenCalledTimes(outcome === 'same' ? 1 : 0);
      expect(discard).not.toHaveBeenCalled();
      expect(db.skillVersion.findFirst).toHaveBeenCalledOnce();
    }
  });

  it('checks exact declarations per call and permits only history checks on terminal attempts', async () => {
    const { db, skills } = fixture();
    db.$queryRaw.mockResolvedValue([{ ...ref, metadata }]);
    expect(await skills.canUseSkillTool(identity, ref, tool)).toBe(true);
    expect(
      await skills.canUseSkillTool(identity, ref, 'other.read@1', 'history'),
    ).toBe(true);
    expect(db.$queryRaw.mock.calls[0][1].sql).toContain(
      "m.status = 'generating'",
    );
    expect(db.$queryRaw.mock.calls[1][1].sql).not.toContain(
      "m.status = 'generating'",
    );
    expect(await skills.canUseSkillTool(identity, ref, 'fixture.read@2')).toBe(
      false,
    );
    db.$queryRaw.mockResolvedValue([]);
    expect(await skills.canUseSkillTool(identity, ref, tool, 'history')).toBe(
      false,
    );
    expect(
      await skills.canUseSkillTool(
        { ...identity, assistantId: 'invalid' },
        ref,
        tool,
      ),
    ).toBe(false);
    expect(db.$queryRaw).toHaveBeenCalledTimes(4);
  });
});
