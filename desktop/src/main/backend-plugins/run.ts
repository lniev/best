import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve, sep } from 'node:path'
import { AgentError } from '../agent/errors'
import { verifyBackendBundle, checkedBackendArgs } from './bundle'
import type { BackendBundle } from './bundle'
import type { BackendTool } from '@best/contracts'
import { backendLaunch } from './sandbox'

const TIMEOUT_MS = 20_000
const MAX_STDOUT = 64 * 1024
const MAX_RESULT = 8_000

const NODE_RUNNER = `'use strict';
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

async function main() {
  const raw = await readStdin();
  const req = JSON.parse(raw);
  const entry = path.resolve(process.cwd(), 'src', req.entry);
  const mod = await import(pathToFileURL(entry).href);
  let fn = mod[req.tool];
  if (typeof fn !== 'function' && mod.default && typeof mod.default === 'object' && Object.hasOwn(mod.default, req.tool)) {
    fn = mod.default[req.tool];
  }
  if (typeof fn !== 'function') throw new Error('tool not found');
  const context = { projectRoot: process.env.BEST_PROJECT_ROOT || null };
  const result = await fn(req.args, context);
  process.stdout.write(JSON.stringify(result === undefined ? null : result));
}

main().catch(() => {
  process.stderr.write('runner failed');
  process.exitCode = 1;
});
`

const PYTHON_RUNNER = `import importlib.util
import inspect
import json
import os
import sys


def load_module(entry):
    path = os.path.join(os.getcwd(), 'src', entry)
    sys.path.insert(0, os.path.dirname(path))
    spec = importlib.util.spec_from_file_location('backend_entry', path)
    if spec is None or spec.loader is None:
        raise RuntimeError('cannot load entry')
    module = importlib.util.module_from_spec(spec)
    sys.modules['backend_entry'] = module
    spec.loader.exec_module(module)
    return module


def main():
    req = json.loads(sys.stdin.read())
    module = load_module(req['entry'])
    fn = getattr(module, req['tool'], None)
    if not callable(fn):
        raise RuntimeError('tool not found')
    context = {'projectRoot': os.environ.get('BEST_PROJECT_ROOT') or None}
    result = fn(req['args'], context)
    if inspect.isawaitable(result):
        import asyncio
        result = asyncio.run(result)
    sys.stdout.write(json.dumps(result))


try:
    main()
except Exception:
    sys.stderr.write('runner failed')
    sys.exit(1)
`

function safeStagePath(stage: string, rel: string): string {
  const target = resolve(stage, 'src', rel)
  const root = resolve(stage, 'src')
  if (target !== root && !target.startsWith(root + sep)) {
    throw new AgentError('后端文件路径非法')
  }
  return target
}

async function writeSnapshot(stage: string, bundle: BackendBundle): Promise<void> {
  const srcRoot = join(stage, 'src')
  await mkdir(srcRoot, { recursive: true, mode: 0o700 })
  for (const file of bundle.files) {
    const target = safeStagePath(stage, file.path)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, file.text, { encoding: 'utf8', mode: 0o600 })
  }
  const runnerName = bundle.manifest.backend.runtime === 'node' ? 'runner.cjs' : 'runner.py'
  const runnerText = bundle.manifest.backend.runtime === 'node' ? NODE_RUNNER : PYTHON_RUNNER
  await writeFile(join(stage, runnerName), runnerText, { encoding: 'utf8', mode: 0o600 })
}

function formatResult(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (text.length > MAX_RESULT) {
    throw new AgentError('工具返回结果过大，无法转发给 Agent')
  }
  return text
}

export async function runBackend(
  bundle: BackendBundle,
  tool: BackendTool,
  args: Record<string, unknown>,
  project: string,
  signal: AbortSignal,
  beforeSpawn?: () => void,
): Promise<string> {
  verifyBackendBundle(bundle)
  const declared = bundle.manifest.tools.find((t) => t.name === tool.name)
  if (!declared) {
    throw new AgentError('工具未在后端清单中声明')
  }
  const checkedArgs = checkedBackendArgs(declared, args)

  if (signal.aborted) {
    throw new AgentError('工具调用已取消')
  }

  const stage = await realpath(await mkdtemp(join(tmpdir(), 'best-backend-')))
  try {
    await writeSnapshot(stage, bundle)
    const launch = backendLaunch(bundle.manifest.backend.runtime, project, stage, declared.permissions)

    const request = JSON.stringify({
      entry: bundle.manifest.backend.entry,
      tool: declared.name,
      args: checkedArgs,
    })

    const output = await new Promise<string>((resolvePromise, rejectPromise) => {
      let settled = false
      let failure: AgentError | undefined
      const stdout: Buffer[] = []
      let bytes = 0
      let timer: NodeJS.Timeout | undefined
      let child: ReturnType<typeof spawn> | undefined
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
      const fail = (err: AgentError) => {
        if (settled || failure) return
        failure = err
        try {
          child?.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
      const onAbort = () => fail(new AgentError('工具调用已取消'))
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) {
        cleanup()
        rejectPromise(new AgentError('工具调用已取消'))
        return
      }
      try {
        beforeSpawn?.()
      } catch {
        cleanup()
        rejectPromise(new AgentError('工具调用已取消'))
        return
      }
      if (signal.aborted) {
        cleanup()
        rejectPromise(new AgentError('工具调用已取消'))
        return
      }
      try {
        child = spawn(launch.command, launch.args, {
          cwd: stage,
          env: launch.env,
          shell: false,
          stdio: ['pipe', 'pipe', 'ignore'],
        })
      } catch {
        cleanup()
        rejectPromise(new AgentError('工具进程启动失败'))
        return
      }
      timer = setTimeout(() => fail(new AgentError('工具调用超时')), TIMEOUT_MS)
      child.stdout!.on('data', (chunk: Buffer) => {
        if (settled || failure) return
        bytes += chunk.length
        if (bytes > MAX_STDOUT) {
          fail(new AgentError('工具输出超出限制'))
          return
        }
        stdout.push(chunk)
      })
      child.on('error', () => fail(new AgentError('工具进程启动失败')))
      child.on('close', (code) => {
        if (settled) return
        settled = true
        cleanup()
        if (failure) {
          rejectPromise(failure)
          return
        }
        if (code !== 0) {
          rejectPromise(new AgentError('工具执行失败'))
          return
        }
        resolvePromise(Buffer.concat(stdout).toString('utf8'))
      })
      child.stdin!.on('error', () => {
        /* EPIPE 由 close/error 统一处理 */
      })
      child.stdin!.end(request, 'utf8')
    })

    let parsed: unknown
    try {
      parsed = JSON.parse(output)
    } catch {
      throw new AgentError('工具输出格式无效')
    }
    return formatResult(parsed)
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined)
  }
}
