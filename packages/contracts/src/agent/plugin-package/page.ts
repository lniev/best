import {
  check,
  pluginPackageRole,
  readText,
  type PluginPackageRole,
} from './files.js';

type Element = {
  tag: string;
  attrs: Record<string, string>;
  children: PluginPageNode[];
};
export type PluginPageNode = string | Element;
export type PluginPageAsset = { path: string } | { text: string };
export type PluginPage = {
  nodes: PluginPageNode[];
  styles: PluginPageAsset[];
  scripts: PluginPageAsset[];
  images: string[];
};

// These checks limit the static resource graph. They cannot sandbox JS or CSS.
// Only the isolated host may consume the resulting data, never as HTML.
export function checkStyle(text: string) {
  // Remove comments in one pass: regex backtracking over many unclosed
  // comment starts would make a small, untrusted stylesheet expensive.
  const parts: string[] = [];
  let pos = 0;
  for (
    let start = text.indexOf('/*');
    start !== -1;
    start = text.indexOf('/*', pos)
  ) {
    const end = text.indexOf('*/', start + 2);
    check(end !== -1, 'style');
    parts.push(text.slice(pos, start));
    pos = end + 2;
  }
  parts.push(text.slice(pos));
  const css = parts.join('');
  // Check both forms. A comment delimiter inside a string is literal CSS.
  const unsupported =
    /[\\<]|@(?!media\b)|(?:url|image(?:-set)?|src|paint|element|expression|cross-fade)\s*\(|sourceMappingURL\s*=/i;
  check(
    css.includes('{') &&
      css.includes('}') &&
      !unsupported.test(text) &&
      !unsupported.test(css),
    'style',
  );
}

export function checkScript(text: string) {
  check(
    text.trim() &&
      !/^(?:#!|<)|\b(?:import|export)\b|\b(?:importScripts|require)\s*\(|\b(?:Deno|Bun|process)\s*\.|sourceMappingURL\s*=/.test(
        text.trimStart(),
      ),
    'script',
  );
}

const elements = new Set(
  'main section header footer div h1 h2 h3 p label span strong small output textarea button br img'.split(
    ' ',
  ),
);
const common = ['id', 'class', 'aria-label', 'aria-live'];
const attributes = new Map<string, string[]>([
  ['html', ['lang']],
  ['head', []],
  ['body', []],
  ['meta', ['charset', 'name', 'content']],
  ['link', ['rel', 'href']],
  ['title', []],
  ['style', []],
  ['script', ['src']],
  ['label', ['for']],
  ['button', ['type']],
  ['textarea', ['placeholder', 'rows', 'maxlength', 'spellcheck']],
  ['img', ['src', 'alt', 'width', 'height']],
]);
const empty = new Set(['br', 'img', 'link', 'meta']);
const identifier = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const entities = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', '\u00a0'],
]);

function decode(text: string) {
  return text.replace(
    /&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-fA-F]{1,6});/g,
    (_, key: string) => {
      if (entities.has(key)) return entities.get(key)!;
      const n = key.startsWith('#x')
        ? parseInt(key.slice(2), 16)
        : Number(key.slice(1));
      check(n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff), 'page');
      return String.fromCodePoint(n);
    },
  );
}

function asset(page: string, ref: string, role: PluginPackageRole) {
  check(ref, 'missing');
  const path =
    page.slice(0, page.lastIndexOf('/') + 1) + ref.replace(/^\.\//, '');
  check(pluginPackageRole(path) === role, 'role');
  return path;
}

// A deliberately small, exact grammar. No browser parser, entity expansion in
// resource paths, implicit end tags, speculative loading or evaluation.
export function parsePluginPage(path: string, bytes: Uint8Array): PluginPage {
  check(pluginPackageRole(path) === 'page', 'role');
  const html = readText(bytes);
  const result: PluginPage = { nodes: [], styles: [], scripts: [], images: [] };
  const ids = new Set<string>();
  const images = new Set<string>();
  const wrappers = new Set<string>();
  const linked = new Set<string>();
  function link(ref: string, role: 'script' | 'style') {
    const resolved = asset(path, ref, role);
    check(!linked.has(resolved), 'duplicate');
    linked.add(resolved);
    return { path: resolved };
  }
  const stack: Element[] = [];
  const start = /<([a-z][a-z0-9]*)/iy;
  const attribute = /\s+([a-z][a-z-]*)\s*=\s*"([^"<]*)"/iy;
  const end = /\s*(\/?)>/y;
  const close = /<\/([a-z][a-z0-9]*)\s*>/iy;
  const rawEnd = /<\/(script|style|title|textarea)\s*>/gi;
  const doctype = /<!doctype\s+html\s*>/iy;
  let pos = 0;
  let count = 0;
  function take(pattern: RegExp) {
    pattern.lastIndex = pos;
    const match = pattern.exec(html);
    if (match) pos = pattern.lastIndex;
    return match;
  }

  while (pos < html.length) {
    check(++count <= 4096 && stack.length <= 48, 'page');
    const parent = stack.at(-1);
    const children = parent?.children ?? result.nodes;
    if (html[pos] !== '<') {
      const next = html.indexOf('<', pos);
      const text = html.slice(pos, next === -1 ? html.length : next);
      pos += text.length;
      if (text.trim() || (parent && elements.has(parent.tag))) {
        check(parent?.tag !== 'head', 'page');
        children.push(decode(text));
      }
      continue;
    }
    if (html.startsWith('<!--', pos)) {
      const finish = html.indexOf('-->', pos + 4);
      check(finish !== -1, 'page');
      pos = finish + 3;
      continue;
    }
    if (take(doctype)) {
      check(!parent && !wrappers.size && !result.nodes.length, 'page');
      wrappers.add('doctype');
      continue;
    }
    const closing = take(close);
    if (closing) {
      check(stack.pop()?.tag === closing[1].toLowerCase(), 'page');
      continue;
    }
    const tag = take(start)?.[1].toLowerCase();
    check(tag && (elements.has(tag) || attributes.has(tag)), 'page');
    const attrs: Record<string, string> = {};
    for (let match = take(attribute); match; match = take(attribute)) {
      const key = match[1].toLowerCase();
      check(
        (attributes.get(tag)?.includes(key) ||
          (elements.has(tag) && common.includes(key))) &&
          !Object.hasOwn(attrs, key) &&
          match[2].length <= 2048,
        'page',
      );
      attrs[key] =
        key === 'href' || key === 'src' ? match[2] : decode(match[2]);
    }
    const complete = take(end);
    check(complete && (!complete[1] || empty.has(tag)), 'page');
    if (tag === 'html' || tag === 'head' || tag === 'body') {
      check(
        !wrappers.has(tag) &&
          (!parent || (parent.tag === 'html' && tag !== 'html')),
        'page',
      );
      wrappers.add(tag);
      stack.push({ tag, attrs, children: result.nodes });
      continue;
    }
    if (tag === 'meta') {
      check(
        (attrs.charset?.toLowerCase() === 'utf-8' &&
          Object.keys(attrs).length === 1) ||
          (attrs.name === 'viewport' && attrs.content && !attrs.charset),
        'page',
      );
      continue;
    }
    if (tag === 'link') {
      check(attrs.rel === 'stylesheet', 'page');
      result.styles.push(link(attrs.href, 'style'));
      continue;
    }
    const node: Element = { tag, attrs, children: [] };
    if (
      tag === 'script' ||
      tag === 'style' ||
      tag === 'title' ||
      tag === 'textarea'
    ) {
      rawEnd.lastIndex = pos;
      let finish;
      do {
        finish = rawEnd.exec(html);
      } while (finish && finish[1].toLowerCase() !== tag);
      check(finish, 'page');
      const text = html.slice(pos, finish.index);
      pos = rawEnd.lastIndex;
      if (tag === 'title') continue;
      if (tag === 'style') {
        checkStyle(text);
        result.styles.push({ text });
        continue;
      }
      if (tag === 'script') {
        if (attrs.src !== undefined) {
          check(!text.trim(), 'script');
          result.scripts.push(link(attrs.src, 'script'));
        } else {
          checkScript(text);
          result.scripts.push({ text });
        }
        continue;
      }
      if (text) node.children.push(decode(text));
    }
    check(parent?.tag !== 'head', 'page');
    if (attrs.id !== undefined) {
      check(identifier.test(attrs.id) && !ids.has(attrs.id), 'page');
      ids.add(attrs.id);
    }
    if (tag === 'button')
      check(!Object.hasOwn(attrs, 'type') || attrs.type === 'button', 'page');
    if (tag === 'img') {
      attrs.src = asset(path, attrs.src, 'image');
      images.add(attrs.src);
    }
    for (const key of ['width', 'height', 'rows', 'maxlength']) {
      if (attrs[key] !== undefined)
        check(/^[1-9]\d{0,5}$/.test(attrs[key]), 'page');
    }
    children.push(node);
    if (!empty.has(tag) && tag !== 'textarea') stack.push(node);
  }
  check(
    result.styles.length + result.scripts.length + images.size <= 64 &&
      !stack.length &&
      (result.nodes.length || result.scripts.length) &&
      (wrappers.size ||
        result.nodes.some((node) => typeof node !== 'string') ||
        result.scripts.length),
    'page',
  );
  result.images = [...images];
  return result;
}
