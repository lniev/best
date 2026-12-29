import {
  cloudAttachmentsSchema,
  localAttachmentNameSchema,
  type CloudAttachment,
} from '@best/contracts';
import { z } from 'zod';
import { ToolError } from '../runtime/tool-policy.js';
import { readWindow, searchWindow } from './text-window.js';
import type { TurnCatalog, TurnFile } from './turn-file-catalog.js';

const EXTENSIONS = new Set(
  'md markdown txt log csv tsv json jsonl toml yml yaml xml py css js jsx ts tsx java rs go rb php c cpp h hpp sql html'.split(
    ' ',
  ),
);
const MAX_JSON = 15000;
const MAX_DRAFTS = 10;
const MAX_DRAFT_CHARS = 60000;
const offset = z.int().min(0).max(1000000).optional();
const query = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}\p{Cs}]+$/u)
  .refine((q) => !!q.trim());
export const operations = {
  list_chat_files: {
    label: '列出会话文件',
    description: '分页列出当前会话可访问的文件元数据，含文件名。',
    schema: z.strictObject({ offset }),
  },
  read_chat_file: {
    label: '读取会话文件',
    description:
      '读取当前会话的文本文件片段或附加图片。文本按 1-based 的 line/column 定位；返回的 next 非空时，按其 line/column 继续读取。',
    schema: z.strictObject({
      fileId: z.uuid(),
      line: z.int().positive().optional(),
      column: z.int().positive().optional(),
      maxLines: z.int().min(1).max(300).optional(),
    }),
  },
  search_chat_files: {
    label: '搜索会话文件',
    description: '按名称与正文搜索当前会话文件，正文按字面匹配且不区分大小写。',
    schema: z.strictObject({ query, fileId: z.uuid().optional(), offset }),
  },
  create_chat_file: {
    label: '生成文件',
    description:
      '仅在用户明确要求时生成纯文本草稿。只以纯文本暂存且无执行权限；草稿仅在成功回复后发布并提供预览下载，不写本机。',
    schema: z.strictObject({
      name: z.string().min(1).max(255),
      content: z
        .string()
        .min(1)
        .max(32768)
        .refine((value) => !value.includes('\0') && !/\p{Cs}/u.test(value)),
    }),
  },
} as const;
export type Operation = keyof typeof operations;
type Args<K extends Operation> = z.infer<(typeof operations)[K]['schema']>;
type Match = { line: number; column: number; excerpt: string };
type SearchFile = { fileId: string; name: string; matches: Match[] };

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');
const norm = (n: string) => n.normalize('NFKC').toLowerCase();
const invalid = (): never => {
  throw new ToolError('tool-invalid');
};
export function describeFile(file: TurnFile) {
  return {
    fileId: file.id,
    name: file.name,
    kind: file.kind,
    source: file.source,
    sizeBytes: file.sizeBytes,
  };
}
export class TurnOperations {
  constructor(private readonly catalog: TurnCatalog) {}
  readonly drafts: CloudAttachment[] = [];
  readonly images = new Map<
    string,
    Extract<CloudAttachment, { kind: 'image' }>
  >();

  async run(
    name: Operation,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    if (!Object.hasOwn(operations, name)) return invalid();
    switch (name) {
      case 'list_chat_files': {
        const a = this.parse(name, args);
        const page = await this.catalog.page(a.offset ?? 0, 10, signal);
        return JSON.stringify({
          ok: true,
          files: page.files.map(describeFile),
          next: page.next,
        });
      }
      case 'read_chat_file':
        return JSON.stringify(await this.read(this.parse(name, args), signal));
      case 'search_chat_files':
        return JSON.stringify(
          await this.search(this.parse(name, args), signal),
        );
      case 'create_chat_file':
        return JSON.stringify(
          await this.create(this.parse(name, args), signal),
        );
    }
  }
  private parse<K extends Operation>(
    name: K,
    args: Record<string, unknown>,
  ): Args<K> {
    const r = operations[name].schema.safeParse(args);
    return r.success ? (r.data as Args<K>) : invalid();
  }

  private async read(a: Args<'read_chat_file'>, signal: AbortSignal) {
    const loaded = await this.catalog.load(a.fileId, signal);
    const base = { fileId: a.fileId, name: loaded.name };
    if (loaded.kind === 'image') {
      if (!this.images.has(a.fileId)) {
        if (this.images.size >= 2)
          return { ok: false, ...base, error: '本轮最多附加 2 个不同图片。' };
        this.images.set(a.fileId, loaded);
      }
      return {
        ok: true,
        ...base,
        attachedAsImage: true,
        note: '该图片已作为图像附加到本轮模型输入，不返回 base64。',
      };
    }
    try {
      const w = readWindow(
        loaded.text,
        a.line ?? 1,
        a.column ?? 1,
        a.maxLines ?? 100,
      );
      return {
        ok: true,
        ...base,
        ...w,
        ...(w.next
          ? { note: '内容未完，请按 next 的 line/column 继续读取。' }
          : {}),
      };
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      return {
        ok: false,
        ...base,
        error: 'line 或 column 超出范围，请使用 next 或文件起始位置。',
      };
    }
  }
  private async search(a: Args<'search_chat_files'>, signal: AbortSignal) {
    const page = await this.catalog.page(a.offset ?? 0, 5, signal, {
      query: a.query,
      ...(a.fileId ? { fileId: a.fileId } : {}),
    });
    const files: SearchFile[] = [];
    const needle = a.query.toLowerCase();
    for (const f of page.files) {
      const loaded =
        f.kind === 'text' ? await this.catalog.load(f.id, signal) : undefined;
      const matches =
        loaded?.kind === 'text' ? searchWindow(loaded.text, a.query, 3) : [];
      if (matches.length || f.name.toLowerCase().includes(needle))
        files.push({ fileId: f.id, name: f.name, matches });
    }
    const result = {
      ok: true,
      files,
      next: page.next,
      truncated: files.some((f) => f.matches.length > 2),
    };
    for (const f of files) f.matches.splice(2);
    for (const f of files)
      while (bytes(result) > MAX_JSON && f.matches.length) {
        f.matches.pop();
        result.truncated = true;
      }
    return result;
  }
  private async create(a: Args<'create_chat_file'>, signal: AbortSignal) {
    const { protected: guarded } = await this.catalog.check(signal);
    if (guarded)
      return { ok: false, error: '当前回复涉及受保护来源，不能生成独立文件' };
    const { name, content } = a;
    const dot = name.lastIndexOf('.');
    if (
      !localAttachmentNameSchema.safeParse(name).success ||
      dot <= 0 ||
      !EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
    )
      return { ok: false, error: '文件名无效或后缀不在允许的纯文本类型中。' };
    const key = norm(name);
    if (this.drafts.some((d) => norm(d.name) === key))
      return { ok: false, error: '同名草稿已存在，不能覆盖或重复创建。' };
    if (this.drafts.length >= MAX_DRAFTS)
      return { ok: false, error: `本轮最多生成 ${MAX_DRAFTS} 个草稿。` };
    if (
      this.drafts.reduce(
        (sum, d) => sum + (d.kind === 'text' ? d.text.length : 0),
        content.length,
      ) > MAX_DRAFT_CHARS
    )
      return {
        ok: false,
        error: `本轮草稿内容合计最多 ${MAX_DRAFT_CHARS} 字符。`,
      };
    const attachment = { kind: 'text' as const, name, text: content };
    if (!cloudAttachmentsSchema.safeParse([...this.drafts, attachment]).success)
      return { ok: false, error: '文件内容或名称未通过草稿校验，未暂存。' };
    this.drafts.push(attachment);
    return {
      name,
      sizeBytes: Buffer.byteLength(content, 'utf8'),
      ok: true,
      staged: true,
    };
  }
}
