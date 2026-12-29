'use strict';

const fs = require('node:fs');
const os = require('node:os');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REGISTRY = 'https://registry.npmjs.org/';
const TEAM_ID = 'NAN929V4UM';
const CUA_PACKAGE = '@deepseek-ai/dsh-cua-macos';
const BUNDLE_NAME = 'DSH Computer Use.app';
const BINARY_NAME = 'dsh-cua-native';
const SIGN_REQUIREMENT = `anchor apple generic and identifier "com.deepseek.harness.computer-use" and certificate leaf[subject.OU] = "${TEAM_ID}"`;
const root = path.join(__dirname, '..', 'native', 'computer-use');
const [sourceDir, distDir, runtimeDir] = ['runtime', 'dist', 'dist/runtime'].map((p) => path.join(root, p));
const fail = (message) => { throw new Error(message); };
const exists = (p) => fs.existsSync(p);
const ditto = (source, ...targets) => run('/usr/bin/ditto', [source, ...targets]);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function run(file, args, options = {}) {
  return execFileSync(file, args, { ...options, encoding: 'utf8', stdio: 'pipe' });
}

function verifyLockfile(lockPath) {
  const lock = readJson(lockPath);
  if (!lock || typeof lock.packages !== 'object' || lock.packages === null) fail('package-lock.json 缺少 packages 字段');
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === '') continue;
    if (!entry || typeof entry !== 'object') fail(`lockfile 条目无效: ${key}`);
    const { resolved, integrity } = entry;
    if (typeof resolved !== 'string' || !resolved.startsWith(REGISTRY)) fail(`lockfile 依赖来源不受信任: ${key} resolved=${resolved}`);
    if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) fail(`lockfile 依赖完整性无效: ${key} integrity=${integrity}`);
    if (!key.startsWith('node_modules/')) fail(`lockfile key 无效: ${key}`);
    if (key.split('/').some((segment) => segment === '.' || segment === '..')) {
      fail(`lockfile key 含非法路径段: ${key}`);
    }
    if (typeof entry.license !== 'string' || entry.license.trim() === '') {
      fail(`lockfile 条目缺少 license: ${key}`);
    }
  }
  return lock;
}

function npmCi(stageDir, homeDir) {
  const env = { PATH: process.env.PATH, HOME: homeDir };
  if (process.env.npm_config_cache) env.npm_config_cache = process.env.npm_config_cache;
  run('npm', [
    'ci', '--ignore-scripts', '--no-bin-links', '--omit=dev', '--no-audit', '--no-fund', '--workspaces=false',
    `--registry=${REGISTRY}`, '--userconfig=/dev/null', `--globalconfig=${path.join(homeDir, 'nonexistent-npm-globalconfig')}`,
  ], { cwd: stageDir, env });
}

function locateBundle(cuaDir, arch) {
  const currentPath = path.join(cuaDir, 'native', 'bin', `darwin-${arch}`, 'current.json');
  const { bundle } = readJson(currentPath);
  if (typeof bundle !== 'string' || !/^[0-9a-f]{64}$/.test(bundle)) fail(`current.json bundle 字段无效: ${bundle}`);
  const app = path.join(cuaDir, 'native', 'bin', `darwin-${arch}`, bundle, BUNDLE_NAME);
  if (!exists(app)) fail(`未找到 native bundle: ${app}`);
  return app;
}

function verifyBundle(app) {
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=${SIGN_REQUIREMENT}`, app]);
  const binary = path.join(app, 'Contents', 'MacOS', BINARY_NAME);
  if (!fs.statSync(binary, { throwIfNoEntry: false })?.isFile()) {
    fail(`native 二进制不存在: ${binary}`);
  }
  try {
    fs.accessSync(binary, fs.constants.X_OK);
  } catch {
    fail(`native 二进制不可执行: ${binary}`);
  }
}

function copyAndVerifyBundle(stageDir, app) {
  const stagedApp = path.join(stageDir, BUNDLE_NAME);
  ditto(app, stagedApp);
  verifyBundle(stagedApp);
}

const BOOT_SOURCE_HASHES = {
  'lib/LICENSE': 'ebb4f09972aee8608be255debaf78451a68e95c290f55c240dec2ecfa16ea6be',
  'lib/profile-boot.js': '8755a138a907e23e51f1f30f5a30d7abeb80948202217b5d90e0d807f0147faa',
  'lib/profile-boot-Dpu3FVYA.js': '88e32985fc994dfb7bdc2bcd7741fe78f348206db932825a32d2e630aa35b075',
};

const CUA_LIB_PATH = path.join('node_modules', '@deepseek-ai', 'dsh-cua', 'lib', 'index.js');
const CUA_LIB_SHA256 = '54d004dcf61ce36dd1ef13ea39d36195f8f6da86b7280b9b56ea365273f68e7d';
const CUA_APP_PREFIX = 'BEST_CUA_APP_V1';
// 上游原始应用申请问题（自然语言模板字符串）与其单行固定前缀版本。
const CUA_APP_QUESTION = '`Allow computer use to launch if needed, read, capture, and control ${identity.name}?`';
const CUA_APP_PATCH_FIELDS =
  '${JSON.stringify({name:observation.name,id:allowSavedGrants?observation.id:null,path:allowSavedGrants?observation.executablePath??null:null})}';
const CUA_APP_PATCH = '`' + CUA_APP_PREFIX + ' ' + CUA_APP_PATCH_FIELDS + '`';

/** 上游仅向 MCP 提供自然语言申请；在这里给应用问题加固定前缀与来自原始 observation 的持久化身份。 */
function patchCuaConsent(stageDir) {
  const file = path.join(stageDir, CUA_LIB_PATH);
  const buffer = fs.readFileSync(file);
  const actual = createHash('sha256').update(buffer).digest('hex');
  if (actual !== CUA_LIB_SHA256) fail(`dsh-cua 源码校验失败: actual=${actual}`);
  const source = buffer.toString('utf8');
  const matches = source.split(CUA_APP_QUESTION).length - 1;
  if (matches !== 1) fail(`dsh-cua 应用授权问题匹配次数异常: ${matches}`);
  // 用函数作为替换值，避免 `$` 模式被解释。
  const patched = source.replace(CUA_APP_QUESTION, () => CUA_APP_PATCH);
  fs.writeFileSync(file, patched);
}

function verifyBootSources(dir) {
  for (const [relative, expected] of Object.entries(BOOT_SOURCE_HASHES)) {
    const actual = createHash('sha256').update(fs.readFileSync(path.join(dir, relative))).digest('hex');
    if (actual !== expected) fail(`内嵌启动文件校验失败: ${relative} actual=${actual}`);
  }
}

function runtimeFingerprint(arch) {
  const hash = createHash('sha256');
  hash.update(arch).update('\0').update(fs.readFileSync(__filename)).update('\0');
  for (const file of ['main.mjs', 'package.json', 'package-lock.json']) {
    hash.update(file).update('\0').update(fs.readFileSync(path.join(sourceDir, file))).update('\0');
  }
  return hash.digest('hex');
}

function canReuseRuntime(arch, fingerprint) {
  const stamp = path.join(runtimeDir, 'BUILD.sha256');
  try {
    if (!fs.statSync(stamp).isFile() || fs.readFileSync(stamp, 'utf8').trim() !== fingerprint) return false;
    const nodeModulesDir = path.join(runtimeDir, 'node_modules');
    requireInstalled(nodeModulesDir, CUA_PACKAGE);
    requireInstalled(nodeModulesDir, '@deepseek-ai/dsh-cua-mcp');
    verifyBootSources(runtimeDir);
    requireInstalled(nodeModulesDir, path.join('@img', `sharp-darwin-${arch}`));
    requireInstalled(nodeModulesDir, path.join('@img', `sharp-libvips-darwin-${arch}`));
    verifyBundle(path.join(runtimeDir, BUNDLE_NAME));
    return fs.readFileSync(path.join(runtimeDir, 'main.mjs')).equals(fs.readFileSync(path.join(sourceDir, 'main.mjs')));
  } catch {
    return false;
  }
}

function requireInstalled(nodeModulesDir, relativePath) {
  const pkgDir = path.join(nodeModulesDir, relativePath);
  if (!exists(path.join(pkgDir, 'package.json'))) fail(`缺少依赖: ${relativePath}`);
  return pkgDir;
}

function pruneStage(nodeModulesDir, arch) {
  const nodePtyDir = path.join(nodeModulesDir, 'node-pty');
  const prebuildsDir = path.join(nodePtyDir, 'prebuilds');
  for (const name of fs.readdirSync(prebuildsDir)) {
    if (name !== `darwin-${arch}`) {
      fs.rmSync(path.join(prebuildsDir, name), { recursive: true, force: true });
    }
  }
  for (const dir of [
    path.join(nodePtyDir, 'third_party'),
    path.join(nodeModulesDir, '@img', 'sharp-wasm32'),
    path.join(nodeModulesDir, CUA_PACKAGE, 'native', 'bin'),
  ]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(map|d\.ts|d\.cts|d\.mts)$/.test(entry.name)) {
        fs.rmSync(full, { force: true });
      }
    }
  };
  walk(nodeModulesDir);
}

function buildNotices(stageDir, lock) {
  const lines = ['# Third Party Notices', ''];
  const entries = Object.entries(lock.packages)
    .filter(([key]) => key !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  let packageCount = 0;
  for (const [key, entry] of entries) {
    if (!key.startsWith('node_modules/')) continue;
    const pkgDir = path.join(stageDir, key);
    if (!exists(path.join(pkgDir, 'package.json'))) {
      continue;
    }
    const manifest = readJson(path.join(pkgDir, 'package.json'));
    if (typeof entry.version === 'string' && manifest.version !== entry.version) {
      fail(`依赖版本不匹配: ${key} lock=${entry.version} installed=${manifest.version}`);
    }
    packageCount += 1;
    lines.push(
      `- ${key.slice('node_modules/'.length)}@${manifest.version} — License: ${entry.license} — Resolved: ${entry.resolved ?? ''}`,
    );
  }
  if (packageCount === 0) fail('未统计到任何已安装的 lockfile 依赖');
  lines.push(
    '', '## Bundled third-party files', '',
    '- `@deepseek-ai/dsh@0.4.0-rc.1`: unmodified `lib/profile-boot.js` + `lib/profile-boot-Dpu3FVYA.js` (MIT LICENSE in `lib/LICENSE`)',
    '- `@deepseek-ai/dsh@0.4.0-rc.1` upstream tarball: https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.4.0-rc.1.tgz (integrity: sha512-Z255EeeCHrUA7b/4Wp2nR0NvlpqN/rG2Yd3Axci4/7ddnvGd/gsjLcnGjVSIEDp07eav5ZRci3g16hSOmHbJfQ==)',
    '- `@deepseek-ai/dsh-cua@0.4.0-rc.1` (as bundled by `@deepseek-ai/dsh@0.4.0-rc.1`): `lib/index.js` is patched at build time in one place — the app consent question is prefixed with `BEST_CUA_APP_V1` + a JSON of `{name, id, path}` taken from the original observation (id/path null unless saved grants are allowed) so the desktop app can bind persistent grants to an identity; the upstream authorization flow and all other logic are unchanged. Original sha256: 54d004dcf61ce36dd1ef13ea39d36195f8f6da86b7280b9b56ea365273f68e7d',
    `- \`${CUA_PACKAGE}/native/\`: \`LICENSE.cua-driver\` and \`LICENSE.computer-use-icon\``,
    '', 'Original license texts shipped inside each npm dependency package are preserved unmodified.', '',
  );
  return lines.join('\n');
}

function main() {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) {
    console.log('仅支持 macOS arm64/x64，跳过 CUA runtime 装配。');
    return;
  }
  const arch = process.arch;
  const ifNeeded = process.argv.includes('--if-needed');
  if (!exists(sourceDir)) fail(`缺少源码目录: ${sourceDir}`);
  const lock = verifyLockfile(path.join(sourceDir, 'package-lock.json'));
  verifyBootSources(sourceDir);
  const fingerprint = runtimeFingerprint(arch);
  if (ifNeeded && canReuseRuntime(arch, fingerprint)) {
    console.log('CUA runtime 已是最新，跳过装配。');
    return;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-runtime-'));
  let finalTempDir = null;
  let backupDir = null;
  let installed = false;
  try {
    const [homeDir, stageDir] = ['home', 'stage'].map((name) => path.join(tempDir, name));
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(stageDir, { recursive: true });
    for (const name of ['main.mjs', 'lib', 'package.json', 'package-lock.json']) {
      const src = path.join(sourceDir, name);
      if (fs.statSync(src).isDirectory()) ditto(src, path.join(stageDir, name));
      else fs.copyFileSync(src, path.join(stageDir, name));
    }
    npmCi(stageDir, homeDir);
    patchCuaConsent(stageDir);
    const nodeModulesDir = path.join(stageDir, 'node_modules');
    const cuaDir = requireInstalled(nodeModulesDir, CUA_PACKAGE);
    requireInstalled(nodeModulesDir, path.join('@img', `sharp-darwin-${arch}`));
    requireInstalled(nodeModulesDir, path.join('@img', `sharp-libvips-darwin-${arch}`));
    copyAndVerifyBundle(stageDir, locateBundle(cuaDir, arch));
    pruneStage(nodeModulesDir, arch);
    fs.writeFileSync(
      path.join(stageDir, 'THIRD_PARTY_NOTICES.md'),
      buildNotices(stageDir, lock),
    );
    fs.writeFileSync(path.join(stageDir, 'BUILD.sha256'), `${fingerprint}\n`);
    fs.mkdirSync(distDir, { recursive: true });
    finalTempDir = fs.mkdtempSync(path.join(distDir, '.runtime-'));
    ditto(stageDir, finalTempDir);
    fs.chmodSync(finalTempDir, 0o755);
    backupDir = path.join(distDir, `.runtime-old-${process.pid}-${Date.now()}`);
    if (exists(runtimeDir)) fs.renameSync(runtimeDir, backupDir);
    try {
      fs.renameSync(finalTempDir, runtimeDir);
    } catch (error) {
      if (!installed && backupDir && exists(backupDir) && !exists(runtimeDir)) {
        fs.renameSync(backupDir, runtimeDir);
      }
      throw error;
    }
    finalTempDir = null;
    installed = true;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (finalTempDir) fs.rmSync(finalTempDir, { recursive: true, force: true });
    if (installed && backupDir) fs.rmSync(backupDir, { recursive: true, force: true });
  }
  console.log('CUA runtime 构建成功。');
}

main();
