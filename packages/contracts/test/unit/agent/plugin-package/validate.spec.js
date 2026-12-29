import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import {
  PLUGIN_PACKAGE_LIMITS as limits,
  parsePluginPage,
  pluginPackageRole,
  PluginPackageError,
  validatePluginPackage,
} from '../../../../dist/index.js';

const manifest = {
  schemaVersion: 1,
  id: 'example',
  name: '示例',
  packageVersion: '2.0.0',
  views: [
    {
      id: 'main',
      surface: 'workspace',
      kind: 'page',
      source: { type: 'bundle', path: 'ui/index.html' },
    },
  ],
};
const file = (path, content) => ({
  kind: 'file',
  path,
  bytes: Buffer.from(content),
});
const root = file('plugin.json', JSON.stringify(manifest));
const page = (html) => file('ui/index.html', html);
const css = file('ui/css/app.css', 'main { color: blue }');
const js = file(
  'ui/main.js',
  'throw new Error("preview must not evaluate scripts")',
);
const html = page(
  '<link rel="stylesheet" href="./css/app.css"><main>首页</main><script src="main.js"></script>',
);
const minimal = page('<p>hello</p>');
const sample = [root, html, css, js];
const sha = (data) => createHash('sha256').update(data).digest('hex');
const failure = (files, code) =>
  assert.rejects(
    validatePluginPackage(files),
    (e) =>
      e instanceof PluginPackageError &&
      (!code || e.code === code) &&
      !e.message.includes('private-marker'),
  );

test('presents the exact sorted upload set and hashes the original bytes before consent', async () => {
  const tuple = [root, css, html, js].map(({ path, bytes }, i) => [
    path,
    ['manifest', 'style', 'page', 'script'][i],
    bytes.length,
    sha(bytes),
  ]);
  const digest = sha(JSON.stringify(tuple));
  const p = await validatePluginPackage(sample, digest);
  assert.deepEqual(
    p.resources.map(({ path, role, size, sha256 }) => [
      path,
      role,
      size,
      sha256,
    ]),
    tuple,
  );
  assert.equal(
    p.totalBytes,
    tuple.reduce((sum, row) => sum + row[2], 0),
  );
  assert.equal(p.digest, digest);
  assert.deepEqual(
    (await validatePluginPackage([...sample].reverse())).files,
    p.files,
  );
  const checked = p.files.map((f) => ({ ...f, kind: 'file' }));
  await validatePluginPackage(checked, p.digest);
  for (const override of [
    { role: 'page' },
    { sha256: '0'.repeat(64) },
    { size: 123 },
  ]) {
    await failure(
      [{ ...checked[0], ...override }, ...checked.slice(1)],
      override.role ? 'role' : 'integrity',
    );
  }
  await assert.rejects(validatePluginPackage(sample, '0'.repeat(64)), {
    code: 'integrity',
  });
  const changed = [
    file('plugin.json', JSON.stringify(manifest, null, 2)),
    ...sample.slice(1),
  ];
  assert.notEqual((await validatePluginPackage(changed)).digest, p.digest);
  await assert.rejects(validatePluginPackage(changed, p.digest), {
    code: 'integrity',
  });
});

test('takes independent snapshots even for sliced Node buffers', async () => {
  const bytes = Buffer.from('xx<p>ok</p>yy').subarray(2, -2);
  const pending = validatePluginPackage([root, { ...minimal, bytes }]);
  bytes.fill(0);
  const p = await pending;
  assert.equal(new TextDecoder().decode(p.files[1].bytes), '<p>ok</p>');
  assert.equal(p.resources[1].sha256, sha('<p>ok</p>'));
});

test('rejects links, nested roots, unrelated files, file/dir collisions and ambiguous names', async () => {
  for (const path of [
    '../plugin.json',
    'x/plugin.json',
    'plugin.JSON',
    'ui/..',
    'ui//main.js',
    'ui/./main.js',
    'ui/../secret.js',
    'ui/%2e.js',
    'ui/a\\b.js',
    'ui/.env',
    'ui/.env.js',
    'ui/a.js#x',
    'ui/a.js?x',
    'ui/CON.js',
    'ui/aux./x.js',
    'ui/app.exe',
    'ui/main.sh',
    'ui/a.svg',
    'ui/module.wasm',
    'ui/hidden.json',
    'ui/名字.js',
    'ui/..js',
    'services/reader',
    'services/app.js',
    'skills/explain/SKILL.md',
    'README.md',
    'assets/a.html',
    '/ui/main.js',
    'C:/ui/main.js',
    'file:///ui/index.html',
    'ui/' + 'a/'.repeat(7) + 'x.js',
    'ui/' + 'c'.repeat(65) + '.js',
    'ui/' + ('x'.repeat(53) + '/').repeat(3) + 'main.js',
  ])
    assert.throws(() => pluginPackageRole(path), { code: 'path' }, path);
  for (const extra of [
    { kind: 'link' },
    { kind: 'directory' },
    { kind: undefined },
    { symlink: true },
    { bytes: 'not bytes' },
  ])
    await failure([root, { ...minimal, ...extra }], 'files');
  await failure([root, root, minimal], 'duplicate');
  await failure([root, minimal, page('extra')], 'duplicate');
  await failure([...sample, file('ui/MAIN.js', 'x')], 'duplicate');
  await failure([...sample, file('ui/CSS/x.css', 'x')], 'duplicate');
  await failure([...sample, file('ui/main.js/x.css', 'x')], 'duplicate');
  await failure([...sample, file('ui/unused.js', 'private-marker')], 'unused');
  await failure([...sample, file('services/app', 'binary')], 'path');
  await failure([minimal], 'missing');
  await failure([root], 'missing');
  await failure([root, html, js], 'missing');
  await failure([root, html, css], 'missing');
});

test('enforces byte, depth, count and aggregate limits before reading payloads', async () => {
  await failure([], 'files');
  await failure([root, page('')], 'size');
  await failure(Array(limits.files + 1).fill(root), 'files');
  await failure(
    [file('plugin.json', Buffer.alloc(limits.manifestBytes + 1)), minimal],
    'size',
  );
  await failure([root, page(Buffer.alloc(limits.fileBytes + 1))], 'size');
  const padding = (n) => ' '.repeat(n);
  const sized = (path, text, n) =>
    file(path, text + padding(n - Buffer.byteLength(text)));
  const exact = [
    root,
    html,
    sized(css.path, 'a{}', limits.fileBytes),
    sized(
      js.path,
      'void 0',
      limits.totalBytes -
        limits.fileBytes -
        root.bytes.length -
        html.bytes.length,
    ),
  ];
  assert.equal(
    (await validatePluginPackage(exact)).totalBytes,
    limits.totalBytes,
  );
  await failure([...exact, file('ui/extra.js', 'x')], 'size');
  await failure([root, page(Buffer.from([0xff, 0xfe]))], 'text');
  await failure([root, page('<p>\u0000</p>')], 'text');
  await failure([root, page('<p> password: private-marker</p>')], 'sensitive');
});

test('extracts a passive tree, preserving inline text and resolving relative assets once', () => {
  const tree = parsePluginPage(
    'ui/nested/index.html',
    Buffer.from(
      '<!DOCTYPE html><html><head><title>X</title><style>.test{color:red}</style></head>' +
        '<body><main class="test"><label for="edit">A &amp; B</label><textarea id="edit">1 &lt; 2</textarea>' +
        '<img src="./icon.png" alt="图"></main><script>if (1 < 2) throw 0</script></body></html>',
    ),
  );
  assert.deepEqual(tree.styles, [{ text: '.test{color:red}' }]);
  assert.deepEqual(tree.scripts, [{ text: 'if (1 < 2) throw 0' }]);
  assert.deepEqual(tree.images, ['ui/nested/icon.png']);
  assert.deepEqual(
    tree.nodes[0].children.map((n) => n.children),
    [['A & B'], ['1 < 2'], []],
  );
  assert.equal(tree.nodes[0].children[2].attrs.src, 'ui/nested/icon.png');
});

test('rejects external URLs, wrong roles, ambiguous markup, navigation and private resources', async () => {
  for (const ref of [
    'https://example.invalid/private-marker',
    '//target',
    '../main.js',
    '/main.js',
    'a%2f.js',
    'a&#47;b.js',
    'file:a.js',
    '././x.js',
  ]) {
    await failure([root, page('<script src="' + ref + '"></script>')], 'path');
  }
  for (const markup of [
    '<script src="x.css"></script>',
    '<link rel="stylesheet" href="x.js">',
    '<img src="x.html">',
  ]) {
    await failure([root, page(markup)], 'role');
  }
  for (const markup of [
    '<iframe></iframe>',
    '<meta http-equiv="refresh" content="0">',
    '<base href="/">',
    '<form></form>',
    '<input type="file">',
    '<a href="/">x</a>',
    '<svg></svg>',
    '<script type="module">x</script>',
    '<div onclick="x">x</div>',
    '<button id="a" ID="b">x</button>',
    '<p id="a"></p><p id="a"></p>',
    '<p></div>',
    '<div>',
    '<img src="x.png" srcset="x.png">',
    '<title>no page</title>',
    '<script src="main.js">extra()</script>',
    '<div>'.repeat(50) + '</div>'.repeat(50),
  ])
    await failure([root, page(markup)]);
  for (const style of [
    '@import "x";a{}',
    'p{color:u/**/rl(x)}',
    'p{background:image-set("x" 1x)}',
    'p{src:u\\rl(x)}',
    'a{}/*',
    'a{content:"/*";background:url(x)}/*hidden*/',
    'a{}/*# sourceMappingURL=https://example.invalid/x */',
  ]) {
    await failure([root, html, js, file(css.path, style)], 'style');
  }
  for (const text of [
    '#!/bin/sh\nexit',
    'require("fs")',
    'import "./foo"',
    '<html>bad</html>',
    'process.env',
  ]) {
    await failure([root, html, css, file(js.path, text)]);
  }
});

test('checks PNG contents, end marker, compressed stream, dimensions and declared icons', async () => {
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const withIcon = file(
    'plugin.json',
    JSON.stringify({ ...manifest, icon: 'assets/icon.png' }),
  );
  const image = (data) => file('assets/icon.png', data);
  await validatePluginPackage([withIcon, minimal, image(bytes)]);
  await validatePluginPackage([
    root,
    page('<img src="x.png">'),
    file('ui/x.png', bytes),
  ]);
  await failure([withIcon, minimal], 'missing');
  // Valid chunk checksums make these exercise geometry and zlib validation.
  function changed(start, end, position, value) {
    const copy = Buffer.from(bytes);
    copy[position] = value;
    copy.writeUInt32BE(crc32(copy.subarray(start, end)), end);
    return copy;
  }
  for (const data of [
    bytes.subarray(0, 24),
    Buffer.concat([bytes, Buffer.of(0)]),
    Buffer.from('not a PNG'),
    Buffer.from(bytes).fill(255, 16, 20),
    changed(12, 29, 17, 1),
    changed(12, 29, 19, 2),
    changed(37, 52, 45, 0),
  ]) {
    await failure([withIcon, minimal, image(data)], 'image');
  }
});
