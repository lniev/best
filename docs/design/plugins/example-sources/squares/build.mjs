import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePluginPackage } from '../../../../../packages/contracts/dist/index.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const sdk = resolve(here, '../../../../../packages/plugin-sdk');
const app = resolve(here, '../../examples/squares');
const entry = join(here, 'page.ts');
const ts = createRequire(join(sdk, 'package.json'))('typescript');
// Resolve an already installed bundler. Never download during an example build.
const esbuild = createRequire(import.meta.url)(
  process.argv[2] ? resolve(process.argv[2]) : 'esbuild',
);
const program = ts.createProgram([entry], {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  types: [],
  strict: true,
  noEmit: true,
  paths: { '@best/plugin-sdk': [join(sdk, 'dist/index.d.ts')] },
});
const errors = ts.getPreEmitDiagnostics(program);
if (errors.length) {
  throw Error(
    ts.formatDiagnostics(errors, {
      getCanonicalFileName: (file) => file,
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getNewLine: () => ts.sys.newLine,
    }),
  );
}

const { outputFiles, metafile } = await esbuild.build({
  entryPoints: [entry],
  alias: { '@best/plugin-sdk': join(sdk, 'dist/index.js') },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  sourcemap: false,
  write: false,
  metafile: true,
});
if (
  outputFiles.length !== 1 ||
  Object.values(metafile.outputs)[0].imports.length
)
  throw Error('页面脚本必须独立打包');

// Validate the exact import directory before replacing the generated script.
const files = new Map([['ui/main.js', outputFiles[0].contents]]);
for (const path of ['', 'ui']) {
  for (const entry of readdirSync(join(app, path), { withFileTypes: true })) {
    if (!path && entry.isDirectory() && entry.name === 'ui') continue;
    const name = path ? path + '/' + entry.name : entry.name;
    if (!entry.isFile()) throw Error('插件目录不接受链接或其他目录');
    if (!files.has(name)) files.set(name, readFileSync(join(app, name)));
  }
}
const pack = await validatePluginPackage(
  Array.from(files, ([path, bytes]) => ({ kind: 'file', path, bytes })),
);
if (
  !pack.installable ||
  pack.kind !== 'hybrid' ||
  !pack.sdk?.views.includes('main')
)
  throw Error('页面未通过混合插件入口校验');
writeFileSync(join(app, 'ui/main.js'), files.get('ui/main.js'));
console.log('平方计算', pack.totalBytes, 'bytes', pack.digest);
