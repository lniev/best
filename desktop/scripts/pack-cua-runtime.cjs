const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const path = require('node:path');

// builder-util.Arch 枚举到 Node/sharp 架构名的映射（本机打包，不跨架构猜测）。
const BUILDER_ARCH_TO_NODE = { 0: 'ia32', 1: 'x64', 2: 'arm', 3: 'arm64' };

async function copyPackage(packageDir, destDir, packageName) {
  const actual = JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8')).name;
  if (actual !== packageName) {
    throw new Error(`Sharp runtime package name mismatch: expected ${packageName}, got ${actual} (${packageDir})`);
  }
  await fs.mkdir(path.dirname(destDir), { recursive: true });
  await fs.cp(packageDir, destDir, { recursive: true, verbatimSymlinks: true });
}

async function copySharpRuntime(context) {
  const platform = context.electronPlatformName;
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') return;
  const arch = typeof context.arch === 'string' ? context.arch : BUILDER_ARCH_TO_NODE[context.arch];
  if (!arch) throw new Error(`Unsupported sharp runtime arch: ${String(context.arch)}`);
  if (arch !== process.arch) {
    throw new Error(`Cross-arch packaging is not supported for sharp runtime (target ${arch}, host ${process.arch})`);
  }
  const sharpRequire = createRequire(require.resolve('sharp'));
  const sharpPackage = `@img/sharp-${platform}-${arch}`;
  const sharpRoot = path.dirname(sharpRequire.resolve(`${sharpPackage}/sharp.node`));
  const libvipsPackage = `@img/sharp-libvips-${platform}-${arch}`;
  const libvipsRoot = platform === 'win32'
    ? null
    : path.dirname(sharpRequire.resolve(`${libvipsPackage}/package`));
  const resourcesRoot = platform === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  const imgRoot = path.join(resourcesRoot, 'node_modules', '@img');
  await copyPackage(sharpRoot, path.join(imgRoot, `sharp-${platform}-${arch}`), sharpPackage);
  if (libvipsRoot) {
    await copyPackage(libvipsRoot, path.join(imgRoot, `sharp-libvips-${platform}-${arch}`), libvipsPackage);
  }
}

// 仅拷贝 onnxruntime-node / onnxruntime-common 的本机运行文件（package.json、dist、License、本平台原生库）。
async function copyOnnxRuntimePackage(packageDir, destDir, packageName, distSource) {
  const manifest = JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8'));
  if (manifest.name !== packageName) {
    throw new Error(`Embedding runtime package name mismatch: expected ${packageName}, got ${manifest.name} (${packageDir})`);
  }
  const sourceDistDir = path.join(packageDir, distSource);
  await fs.access(sourceDistDir, constants.F_OK);
  await fs.mkdir(destDir, { recursive: true });
  await fs.writeFile(path.join(destDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const destDistDir = path.join(destDir, distSource);
  await fs.mkdir(path.dirname(destDistDir), { recursive: true });
  await fs.cp(sourceDistDir, destDistDir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => !/\.d\.ts$|\.map$/i.test(src),
  });
  for (const name of await fs.readdir(packageDir)) {
    if (/^(licen[cs]e|third[-_]?party|notice)(\..*)?$/i.test(name)) {
      const src = path.join(packageDir, name);
      const stat = await fs.lstat(src);
      if (stat.isFile()) {
        await fs.cp(src, path.join(destDir, name), { verbatimSymlinks: true });
      }
    }
  }
  if (distSource === 'dist') {
    await fs.access(path.join(destDistDir, 'index.js'), constants.F_OK);
    if (packageName === 'onnxruntime-common') {
      await fs.access(path.join(destDistDir, 'package.json'), constants.F_OK);
    }
  } else {
    await fs.access(path.join(destDir, distSource, 'index.js'), constants.F_OK);
    await fs.access(path.join(destDir, distSource, 'package.json'), constants.F_OK);
  }
  return manifest;
}

async function copyEmbeddingRuntime(context) {
  const platform = context.electronPlatformName;
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') return;
  const arch = typeof context.arch === 'string' ? context.arch : BUILDER_ARCH_TO_NODE[context.arch];
  if (!arch) throw new Error(`Unsupported embedding runtime arch: ${String(context.arch)}`);
  if (platform !== process.platform) {
    throw new Error(`Cross-platform packaging is not supported for embedding runtime (target ${platform}, host ${process.platform})`);
  }
  if (arch !== process.arch) {
    throw new Error(`Cross-arch packaging is not supported for embedding runtime (target ${arch}, host ${process.arch})`);
  }

  const resourcesRoot = platform === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');

  // 知识库模型：整目录复制，保留全部正文与证书等文件。
  const modelSource = path.join(__dirname, '../resources/knowledge-model');
  const modelDest = path.join(resourcesRoot, 'knowledge-model');
  await fs.mkdir(resourcesRoot, { recursive: true });
  await fs.cp(modelSource, modelDest, { recursive: true, verbatimSymlinks: true });
  for (const requiredFile of ['model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json', 'config.json', 'README.md']) {
    await fs.access(path.join(modelDest, requiredFile), constants.F_OK);
  }

  const destNodeModules = path.join(resourcesRoot, 'node_modules');

  // onnxruntime-node：package.json + dist + License + 仅本平台原生文件。
  const entry = require.resolve('onnxruntime-node');
  const nodePackageDir = path.resolve(path.dirname(entry), '..');
  const nodeDest = path.join(destNodeModules, 'onnxruntime-node');
  const nodeManifest = await copyOnnxRuntimePackage(nodePackageDir, nodeDest, 'onnxruntime-node', 'dist');

  const binSourceDir = path.join(nodePackageDir, 'bin', 'napi-v6', platform, arch);
  const binDestDir = path.join(nodeDest, 'bin', 'napi-v6', platform, arch);
  await fs.mkdir(binDestDir, { recursive: true });
  const binaryFiles = platform === 'darwin'
    ? ['onnxruntime_binding.node', `libonnxruntime.${nodeManifest.version}.dylib`]
    : platform === 'linux'
      ? ['onnxruntime_binding.node', 'libonnxruntime.so.1']
      : null;
  if (binaryFiles) {
    for (const file of binaryFiles) {
      await fs.cp(path.join(binSourceDir, file), path.join(binDestDir, file), { verbatimSymlinks: true });
    }
  } else {
    const entries = await fs.readdir(binSourceDir, { withFileTypes: true });
    for (const entryInfo of entries) {
      if (!entryInfo.isFile()) continue;
      const lower = entryInfo.name.toLowerCase();
      if (lower === 'onnxruntime_binding.node' || lower === 'onnxruntime.dll' || lower.endsWith('.dll')) {
        await fs.cp(path.join(binSourceDir, entryInfo.name), path.join(binDestDir, entryInfo.name), { verbatimSymlinks: true });
      }
    }
    await fs.access(path.join(binDestDir, 'onnxruntime_binding.node'), constants.F_OK);
  }

  // onnxruntime-common：经 onnxruntime-node 解析实际安装位置，仅 dist/cjs（含其 package.json）。
  const nodeRequire = createRequire(entry);
  const commonEntry = nodeRequire.resolve('onnxruntime-common');
  const commonPackageDir = path.resolve(path.dirname(commonEntry), '../..');
  const commonDest = path.join(destNodeModules, 'onnxruntime-common');
  const commonManifest = await copyOnnxRuntimePackage(commonPackageDir, commonDest, 'onnxruntime-common', path.join('dist', 'cjs'));
  if (commonManifest.version !== nodeManifest.version) {
    throw new Error(`Embedding runtime version mismatch: onnxruntime-node ${nodeManifest.version}, onnxruntime-common ${commonManifest.version}`);
  }
}

module.exports = async function (context) {
  await copySharpRuntime(context);
  await copyEmbeddingRuntime(context);

  if (context.electronPlatformName !== 'darwin') {
    return;
  }

  const sourceDir = path.join(__dirname, '../native/computer-use/dist/runtime');
  const resourcesDir = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents',
    'Resources',
    'computer-use',
  );

  await fs.cp(sourceDir, resourcesDir, {
    recursive: true,
    verbatimSymlinks: true,
  });

  const requiredPaths = [
    path.join(resourcesDir, 'main.mjs'),
    path.join(resourcesDir, 'node_modules', '@deepseek-ai', 'dsh-cua-mcp', 'package.json'),
    path.join(resourcesDir, 'DSH Computer Use.app', 'Contents', 'MacOS', 'dsh-cua-native'),
  ];

  for (const requiredPath of requiredPaths) {
    const mode = requiredPath.endsWith(path.sep + path.join('MacOS', 'dsh-cua-native'))
      ? constants.X_OK
      : constants.F_OK;
    await fs.access(requiredPath, mode);
  }
};

module.exports.copyEmbeddingRuntime = copyEmbeddingRuntime;
