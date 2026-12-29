import { Logger } from '@nestjs/common';
import { ReadToolRegistry } from '../../../../../src/modules/agent/tool/read-gateway.js';
import {
  alias,
  answer,
  call,
  fixture,
  id,
  path,
  readFile,
  readSkill,
  ref,
} from './read-session.fixture.js';

describe('on-demand skill references', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('selects once, loads a single approved reference, records only the read result and keeps the tool available on the fourth step', async () => {
    const f = fixture(
      readSkill,
      readFile(),
      call(alias, { sample: 'valid' }),
      answer(),
    );
    expect((await f.run({ skills: f.auto })).at(-1)).toEqual({
      type: 'finish',
      finishReason: 'stop',
    });
    expect(f.names()).toEqual([
      ['read_skill'],
      [alias, 'read_skill_resource'],
      [alias],
      [alias],
    ]);
    expect(f.messages(0)).not.toMatch(/private-|references|skill_tool/);
    expect(f.messages(1)).toContain(path);
    expect(f.messages(1)).not.toContain('private-resource');
    expect(f.messages(2)).toContain('private-resource');
    expect(f.messages(3)).toContain('restricted-marker');
    expect(f.readResource).toHaveBeenCalledExactlyOnceWith(
      ref,
      path,
      expect.any(AbortSignal),
    );
    expect(f.onUse.mock.invocationCallOrder[0]).toBeLessThan(
      f.getActivated.mock.invocationCallOrder[0],
    );
    expect(f.recordCall).toHaveBeenCalledOnce();
    expect(f.refresh).toHaveBeenCalledTimes(4);
    expect(await f.saved()).not.toMatch(
      /private-resource|private-instructions|synthetic-private-binding|synthetic-authorization/,
    );
  });
  it('exposes precisely the reference capability for a manual skill without read dependencies', async () => {
    const f = fixture(readFile(), answer());
    f.activation.requires = [];
    expect((await f.run()).at(-1)?.type).toBe('finish');
    expect(f.names()).toEqual([['read_skill_resource'], []]);
    expect(f.check).not.toHaveBeenCalled();
    expect(f.recordCall).not.toHaveBeenCalled();
    expect(f.messages(1)).toContain('private-resource');
    expect(await f.saved()).not.toContain('private-resource');
  });
  it('does not inspect skipped skills, declarations or ordinary chat', async () => {
    const f = fixture(answer(), answer(), answer());
    await f.run({ skills: f.auto });
    await f.run({ assistantId: crypto.randomUUID(), skills: undefined });
    f.activation.requires = [];
    f.activation.referencePaths = [];
    await f.run({ assistantId: crypto.randomUUID() });
    expect(f.names()).toEqual([['read_skill'], [], []]);
    expect(f.load).toHaveBeenCalledOnce();
    expect(f.getActivated).toHaveBeenCalledOnce();
    expect(f.check).not.toHaveBeenCalled();
    expect(f.recordCall).not.toHaveBeenCalled();
    expect(f.readResource).not.toHaveBeenCalled();
    expect(f.restore).not.toHaveBeenCalled();
  });
  it('returns an empty default registry, explains a missing dependency and does not construct an execution grant', async () => {
    const f = fixture(answer(), answer());
    const none = new ReadToolRegistry();
    expect(await none.list(17)).toEqual({ list: [] });
    f.activation.referencePaths = [];
    expect((await f.run({}, none)).at(-1)?.type).toBe('finish');
    expect(f.messages(0)).toContain('disconnected');
    f.activation.requires = [];
    f.activation.optional = [id];
    expect(
      (await f.run({ assistantId: crypto.randomUUID() }, none)).at(-1)?.type,
    ).toBe('finish');
    expect(f.messages(1)).toContain('optional');
    expect(f.names()).toEqual([[], []]);
    expect(f.canUseTool).not.toHaveBeenCalled();
  });
  it.each([
    'references/unknown.md',
    '../one.md',
    'references/../one.md',
    'references/%2e%2e',
    '/references/one.md',
  ])(
    'blocks non-whitelisted path %s before any sibling executes',
    async (bad) => {
      const f = fixture([
        call(alias, { sample: 'valid' })[0],
        ...readFile(bad),
      ]);
      expect((await f.run()).at(-1)).toMatchObject({
        type: 'error',
        reason: 'tool-denied',
      });
      expect(f.readResource).not.toHaveBeenCalled();
      expect(f.query).not.toHaveBeenCalled();
    },
  );
  it('refuses a guessed path before activation', async () => {
    const f = fixture(readFile());
    expect((await f.run({ skills: f.auto })).at(-1)).toMatchObject({
      type: 'error',
      reason: 'tool-denied',
    });
    expect(f.load).not.toHaveBeenCalled();
    expect(f.getActivated).not.toHaveBeenCalled();
    expect(f.readResource).not.toHaveBeenCalled();
  });
  it.each(['revision', 'revoke', 'mismatch', 'storage'])(
    'refuses a %s change and does not submit the document to a second model step',
    async (mode) => {
      const f = fixture(readFile(), answer());
      if (mode === 'revision')
        f.getActivated.mockResolvedValueOnce({
          ...f.activation,
          version: ref.version + 1,
        });
      if (mode === 'revoke')
        f.getActivated
          .mockResolvedValueOnce(f.activation)
          .mockRejectedValueOnce(Error('private'));
      if (mode === 'mismatch')
        f.readResource.mockResolvedValueOnce({
          path: 'references/other.md',
          content: 'private',
        });
      if (mode === 'storage')
        f.readResource.mockRejectedValueOnce(Error('private'));
      const events = await f.run();
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        reason: 'skill-unavailable',
      });
      expect(f.streamStep).toHaveBeenCalledTimes(mode === 'revision' ? 0 : 1);
      expect(JSON.stringify(events)).not.toContain('private');
      expect(f.recordCall).not.toHaveBeenCalled();
    },
  );
  it.each([0, 1])(
    'counts UTF-16 code units across the selected body and reference, overflow=%i',
    async (extra) => {
      const f = fixture(readFile(), answer());
      f.load.mockResolvedValue({
        ...ref,
        name: 'Guide',
        instructions: 'a'.repeat(15998 + extra),
      });
      f.readResource.mockResolvedValue({ path, content: '🌿' });
      const last = (await f.run()).at(-1);
      if (extra)
        expect(last).toMatchObject({ type: 'error', reason: 'skill-limit' });
      else expect(last?.type).toBe('finish');
    },
  );
  it('rejects one file over 6000 bytes even within the UTF-16 budget', async () => {
    const f = fixture(readFile());
    f.readResource.mockResolvedValue({ path, content: '文'.repeat(2001) });
    expect((await f.run()).at(-1)).toMatchObject({
      type: 'error',
      reason: 'skill-limit',
    });
  });
  it('charges transient reference bytes against shared tool limits before exposing any data', async () => {
    const f = fixture(
      [
        ...Array.from(
          { length: 4 },
          (_, i) => readFile('references/' + i + '.md', 'r' + i)[0],
        ),
        ...call(alias, { sample: 'valid' }),
      ],
      answer(),
    );
    f.activation.referencePaths = Array.from(
      { length: 4 },
      (_, i) => 'references/' + i + '.md',
    );
    f.readResource.mockImplementation(async (_, path) => ({
      path,
      content: '文'.repeat(2000),
    }));
    f.query.mockResolvedValue({
      ok: true,
      data: { synthetic: 'x'.repeat(1000) },
    });
    expect((await f.run()).at(-1)).toMatchObject({
      type: 'finish',
      finishReason: 'stop',
    });
    expect(f.recordCall).toHaveBeenCalledOnce();
    expect(f.streamStep).toHaveBeenCalledTimes(2);
    expect(await f.saved()).not.toContain('文'.repeat(20));
  });
  it('recovers the same authorized reference without replaying the tool or persisting its body', async () => {
    const f = fixture(readSkill, readFile(), [], answer());
    expect((await f.run({ skills: f.auto })).at(-1)?.type).toBe('error');
    expect(f.readResource).toHaveBeenCalledOnce();
    f.getActivated.mockClear();
    const verifyResumeCalls = vi.fn().mockResolvedValue(undefined);
    const beforeTools = vi.fn().mockResolvedValue(undefined);
    const events = await f.run({
      recovery: {
        beforeModel: vi.fn().mockResolvedValue(undefined),
        beforeTools,
        resume: {
          content: '',
          calls: 2,
          verifyResumeCalls,
          skillActivated: true,
        },
      },
    });
    expect(events.at(-1)).toEqual({ type: 'finish', finishReason: 'stop' });
    expect(f.getActivated).toHaveBeenCalled();
    expect(f.readResource).toHaveBeenCalledTimes(2);
    expect(f.readResource).toHaveBeenLastCalledWith(
      ref,
      path,
      expect.any(AbortSignal),
    );
    expect(f.names()[3]).toEqual([alias]);
    expect(f.messages(3)).toContain('private-resource');
    expect(verifyResumeCalls).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          name: 'read_skill',
          callId: 's1',
          result: '{"loaded":true}',
        }),
        expect.objectContaining({
          name: 'read_skill_resource',
          callId: 'r1',
          result: '{"loaded":true}',
        }),
      ],
      expect.any(AbortSignal),
    );
    expect(beforeTools).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
    expect(await f.saved()).not.toMatch(
      /private-resource|private-instructions|synthetic-private-binding|synthetic-authorization/,
    );
  });
  it('cancels a pending reference read without publishing its late data', async () => {
    const f = fixture(readFile());
    f.readResource.mockImplementation(async (_, path) => {
      f.controller.abort();
      return { path, content: 'private-resource' };
    });
    expect((await f.run()).at(-1)).toEqual({ type: 'abort' });
    expect(f.readResource.mock.calls[0][2].aborted).toBe(true);
    expect(f.streamStep).toHaveBeenCalledOnce();
  });
});
