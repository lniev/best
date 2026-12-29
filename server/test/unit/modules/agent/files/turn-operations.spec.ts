import { describe, expect, it, vi } from 'vitest';
import type {
  TurnCatalog,
  TurnFile,
} from '../../../../../src/modules/agent/files/turn-file-catalog.js';
import { TurnOperations } from '../../../../../src/modules/agent/files/turn-operations.js';

const signal = new AbortController().signal;
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const faq: TurnFile = {
  id: uuid(1),
  name: '说明.md',
  kind: 'text',
  sizeBytes: 10,
  source: 'uploaded',
};
const logo: TurnFile = {
  id: uuid(2),
  name: 'logo.png',
  kind: 'image',
  sizeBytes: 3,
  source: 'uploaded',
};
const { id: _f, ...faqText } = {
  ...faq,
  text: '# 标题\n第一行 上线计划\n没有关键词',
  kind: 'text' as const,
};
const { id: _l, ...logoData } = {
  ...logo,
  kind: 'image' as const,
  name: logo.name,
  data: `data:image/png;base64,${'QUJD'.repeat(8)}`,
};

function setup(options: { protected?: boolean; files?: TurnFile[] } = {}) {
  const catalog = {
    check: vi.fn().mockResolvedValue({ protected: options.protected ?? false }),
    page: vi.fn().mockResolvedValue({ files: options.files ?? [], next: null }),
    load: vi.fn(async (id: string) => (id === logo.id ? logoData : faqText)),
  };
  const ops = new TurnOperations(catalog as unknown as TurnCatalog);
  return {
    catalog,
    ops,
    run: (
      name: Parameters<TurnOperations['run']>[0],
      args: Record<string, unknown>,
    ) => ops.run(name, args, signal).then(JSON.parse),
  };
}

describe('TurnOperations create_chat_file', () => {
  it('中文 Markdown 合法产物待提交', async () => {
    const { ops, run } = setup();
    expect(
      await run('create_chat_file', {
        name: '纪要.md',
        content: '# 会议\n- 结论',
      }),
    ).toEqual({
      name: '纪要.md',
      ok: true,
      staged: true,
      sizeBytes: Buffer.byteLength('# 会议\n- 结论', 'utf8'),
    });
    expect(ops.drafts).toEqual([
      { kind: 'text', name: '纪要.md', text: '# 会议\n- 结论' },
    ]);
  });
  it('拒绝本轮重复草稿，允许历史同名文件生成新版本', async () => {
    const { catalog, ops, run } = setup({ files: [faq] });
    expect(
      (await run('create_chat_file', { name: 'A.md', content: '一' })).staged,
    ).toBe(true);
    expect(
      await run('create_chat_file', { name: 'a.MD', content: '二' }),
    ).toEqual({ ok: false, error: '同名草稿已存在，不能覆盖或重复创建。' });
    expect(
      (await run('create_chat_file', { name: '说明.md', content: '三' }))
        .staged,
    ).toBe(true);
    expect(ops.drafts.map((d) => d.name)).toEqual(['A.md', '说明.md']);
    expect(catalog.page).not.toHaveBeenCalled();
  });
  it('拒绝路径、可执行后缀、超限与受保护来源', async () => {
    const { catalog, ops, run } = setup();
    const invalid = {
      ok: false,
      error: '文件名无效或后缀不在允许的纯文本类型中。',
    };
    expect(
      await run('create_chat_file', { name: '../x.md', content: '内容' }),
    ).toEqual(invalid);
    expect(
      await run('create_chat_file', { name: 'run.exe', content: '内容' }),
    ).toEqual(invalid);
    await expect(
      run('create_chat_file', { name: '大.txt', content: '中'.repeat(32769) }),
    ).rejects.toMatchObject({ reason: 'tool-invalid' });
    await expect(
      run('create_chat_file', { name: '空.txt', content: 'a\u0000b' }),
    ).rejects.toMatchObject({ reason: 'tool-invalid' });
    await expect(
      run('create_chat_file', { name: '坏.txt', content: 'a\ud800b' }),
    ).rejects.toMatchObject({ reason: 'tool-invalid' });
    const limited = setup();
    for (let i = 0; i < 10; i++)
      expect(
        (
          await limited.run('create_chat_file', {
            name: `f${i}.md`,
            content: '一',
          })
        ).staged,
      ).toBe(true);
    expect(
      await limited.run('create_chat_file', { name: 'f10.md', content: '一' }),
    ).toEqual({ ok: false, error: '本轮最多生成 10 个草稿。' });
    const chars = setup();
    expect(
      (
        await chars.run('create_chat_file', {
          name: 'a.md',
          content: '中'.repeat(30000),
        })
      ).staged,
    ).toBe(true);
    expect(
      await chars.run('create_chat_file', {
        name: 'b.md',
        content: '中'.repeat(30001),
      }),
    ).toEqual({ ok: false, error: '本轮草稿内容合计最多 60000 字符。' });
    expect(
      (
        await chars.run('create_chat_file', {
          name: 'c.md',
          content: '中'.repeat(30000),
        })
      ).staged,
    ).toBe(true);
    expect(chars.ops.drafts).toHaveLength(2);
    const guarded = setup({ protected: true });
    expect(
      await guarded.run('create_chat_file', {
        name: '记录.md',
        content: '内容',
      }),
    ).toEqual({ ok: false, error: '当前回复涉及受保护来源，不能生成独立文件' });
    expect(ops.drafts).toEqual([]);
    expect(catalog.check).toHaveBeenCalled();
    expect(catalog.page).toHaveBeenCalledTimes(0);
  });
});

describe('TurnOperations read_chat_file', () => {
  it('图片作为附加且结果无 base64', async () => {
    const { ops, run } = setup();
    const res = await run('read_chat_file', { fileId: logo.id });
    expect(res).toEqual({
      ok: true,
      fileId: logo.id,
      name: 'logo.png',
      attachedAsImage: true,
      note: '该图片已作为图像附加到本轮模型输入，不返回 base64。',
    });
    expect(ops.images.get(logo.id)?.kind).toBe('image');
    expect(JSON.stringify(res)).not.toContain('QUJD');
    expect(
      ops.images.get(logo.id)?.kind === 'image' && ops.images.get(logo.id),
    ).toBe(logoData);
  });
});

describe('TurnOperations search_chat_files', () => {
  it('中文关键词含行号，仅文件名命中也返回', async () => {
    const { catalog, run } = setup({ files: [faq, logo] });
    const res = await run('search_chat_files', { query: '上线' });
    expect(catalog.page).toHaveBeenCalledWith(0, 5, signal, { query: '上线' });
    expect(res).toEqual({
      ok: true,
      files: [
        {
          fileId: faq.id,
          name: '说明.md',
          matches: [{ line: 2, column: 5, excerpt: '第一行 上线计划' }],
        },
      ],
      next: null,
      truncated: false,
    });
    const nameOnly = await run('search_chat_files', { query: 'LOGO' });
    expect(nameOnly).toEqual({
      ok: true,
      files: [{ fileId: logo.id, name: 'logo.png', matches: [] }],
      next: null,
      truncated: false,
    });
  });
  it('search_chat_files 命中超过前 2 行时带 truncated 标志', async () => {
    const file: TurnFile = {
      id: uuid(10),
      name: '多行.md',
      kind: 'text',
      sizeBytes: 30,
      source: 'uploaded',
    };
    const catalog = {
      check: vi.fn(),
      page: vi.fn().mockResolvedValue({ files: [file], next: null }),
      load: vi.fn().mockResolvedValue({ ...file, text: '命中\n命中\n命中' }),
    };
    const ops = new TurnOperations(catalog as unknown as TurnCatalog);
    const res = await ops
      .run('search_chat_files', { query: '命中' }, signal)
      .then(JSON.parse);
    expect(res.truncated).toBe(true);
    expect(res.files[0].matches).toEqual([
      { line: 1, column: 1, excerpt: '命中' },
      { line: 2, column: 1, excerpt: '命中' },
    ]);
  });
});
