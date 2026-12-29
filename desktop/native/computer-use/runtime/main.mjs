// cua-mcp entry: Electron's bundled Node runs this file.
import { access, constants, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment';

const dshHome = process.env.DSH_HOME;
const workspace = process.env.DSH_CUA_WORKSPACE;
// Check paths before touching the filesystem.
if (!dshHome || !isAbsolute(dshHome)) throw new Error('DSH_HOME must be an absolute path');
if (!workspace || !isAbsolute(workspace)) throw new Error('DSH_CUA_WORKSPACE must be an absolute path');

process.env.HOME = dshHome;
await mkdir(dshHome, { mode: 0o700, recursive: true });
await mkdir(workspace, { mode: 0o700, recursive: true });
process.chdir(workspace);

process.env.DSH_CUA_CONSENT = 'elicit';
process.env.DSH_PERMISSION_MODE = 'workspace-write';
process.env.DSH_TELEMETRY_DISABLED = '1';

// Dedicated Electron process: only allow the official boot loaders so Electron 45 can load them via Node.
if (process.versions.electron) {
  if (!process.execArgv.includes('--expose-internals')) {
    throw new Error('Electron requires --expose-internals to load the profile boot modules');
  }
  const require = createRequire(import.meta.url);
  const allowedLoaders = new Set([
    'internal/modules/esm/loader',
    'internal/modules/cjs/loader',
    'internal/modules/helpers',
    'internal/modules/esm/utils',
    'internal/modules/esm/resolve',
  ]);
  require('node-addon-require-builtin').requireBuiltin = (id) => {
    if (!allowedLoaders.has(id)) throw new Error('Unsupported loader module');
    return require(id);
  };
}

const { runProfile } = await import('./lib/profile-boot.js');

const helperPath = join(
  import.meta.dirname,
  'DSH Computer Use.app',
  'Contents',
  'MacOS',
  'dsh-cua-native',
);
await access(helperPath, constants.X_OK);

// Per-run patch: sets the helper path and screenshot target limits; caller removes the temp dir.
const patchDir = await mkdtemp(join(dshHome, 'cua-mcp-'));
const patchFiles = [join(patchDir, 'cordis.patch.yml')];
await writeFile(
  patchFiles[0],
  JSON.stringify([
    {
      id: 'cua-mcp-provider',
      config: {
        helperPath,
        screenshotTarget: { longEdge: 1600, maxBytes: 3000000 },
      },
    },
  ]),
  { mode: 0o600, flag: 'wx' },
);

await runProfile({
  environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: { ...process.env } }]),
  profile: 'cua-mcp',
  patchFiles,
  args: [],
});
