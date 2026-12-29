import { isPackageText, looksSensitive } from '../skill-files.js';

export const PLUGIN_PACKAGE_LIMITS = {
  files: 64,
  totalBytes: 1_048_576,
  fileBytes: 524_288,
  manifestBytes: 32_768,
  pathLength: 160,
  depth: 8,
} as const;

const reasons = {
  files: '请选择一个包含 plugin.json 的目录，至多 64 个普通文件，不接受链接。',
  size: '文件不能为空。清单最多 32 KiB，单个文件最多 512 KiB，合计最多 1 MiB。',
  path: '请使用包内相对路径，最多 8 段、160 个字符。只接受根清单、ui/ 静态页面和资源、assets/ 图片。',
  duplicate: '文件路径重复或大小写冲突，请检查包内文件名。',
  text: '请使用非空 UTF-8 文本，移除二进制内容、控制字符和可执行程序。',
  sensitive: '文件可能包含密钥或凭据，请移除后重试。',
  json: 'plugin.json 必须是有效的 JSON，数字请使用非负整数，嵌套最多 16 层。',
  key: 'plugin.json 包含重复或保留的字段名。',
  schema: '当前只支持 schemaVersion 为 1 的插件清单。',
  manifest: '请检查清单的必填项、字段名称、入口、标识和版本格式。',
  reference: '请检查重复的标识和引用，以及入口、视图、操作和权限目标是否匹配。',
  missing:
    '未找到 plugin.json 或清单、页面引用的资源。请核对相对路径及大小写。',
  unused: '目录包含未引用的文件。请只选择含清单和所需静态资源的目录。',
  role: '资源类型与用途不符。请核对 .html、.css、.js 和 .png 的引用。',
  integrity: '文件大小或摘要不一致。请重新选择完整目录。',
  page: '页面包含不支持的标签、属性或结构。请使用基础 HTML、双引号属性和本地资源。',
  style: '请使用包内普通 CSS，不支持外部资源、转义或导入。',
  script: '请使用普通页面脚本，不支持模块导入、本机程序或动态加载。',
  image:
    '仅支持完整的非隔行静态 PNG，单边最多 2048 像素，总计最多 4194304 像素。',
  crypto: '当前环境无法核验 SHA-256。请在支持安全摘要的环境中重试。',
};

export type PluginPackageErrorCode = keyof typeof reasons;

export class PluginPackageError extends Error {
  constructor(public readonly code: PluginPackageErrorCode) {
    super(reasons[code]);
    this.name = 'PluginPackageError';
  }
}

export function check(
  condition: unknown,
  code: PluginPackageErrorCode,
): asserts condition {
  if (!condition) throw new PluginPackageError(code);
}

export type PluginPackageRole =
  'manifest' | 'page' | 'style' | 'script' | 'image';

export type PluginPackageResource = {
  path: string;
  role: PluginPackageRole;
  size: number;
  sha256: string;
};

export type PluginPackageFile = PluginPackageResource & { bytes: Uint8Array };

export type PluginPackageInputFile = {
  path: string;
  kind: 'file';
  bytes: Uint8Array;
  role?: PluginPackageRole;
  size?: number;
  sha256?: string;
};

// Reject ambiguous names rather than normalizing them differently on each OS.
export function checkPath(path: string) {
  check(
    typeof path === 'string' && path.length <= PLUGIN_PACKAGE_LIMITS.pathLength,
    'path',
  );
  const parts = path.split('/');
  check(
    parts.length <= PLUGIN_PACKAGE_LIMITS.depth &&
      parts.every(
        (part) =>
          /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,63}$/.test(part) &&
          !part.includes('..') &&
          !part.endsWith('.') &&
          !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
      ),
    'path',
  );
}

export function pluginPackageRole(path: string): PluginPackageRole {
  checkPath(path);
  if (path === 'plugin.json') return 'manifest';
  if (path.startsWith('ui/')) {
    if (path.endsWith('.html')) return 'page';
    if (path.endsWith('.css')) return 'style';
    if (path.endsWith('.js')) return 'script';
  }
  check(
    (path.startsWith('ui/') || path.startsWith('assets/')) &&
      path.endsWith('.png'),
    'path',
  );
  return 'image';
}

export function readText(
  bytes: Uint8Array,
  max: number = PLUGIN_PACKAGE_LIMITS.fileBytes,
) {
  check(
    bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= max,
    'size',
  );
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new PluginPackageError('text');
  }
  check(
    text.trim() && isPackageText(text) && !text.trimStart().startsWith('#!'),
    'text',
  );
  check(!looksSensitive(text), 'sensitive');
  return text;
}
