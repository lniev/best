import { access, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'

const desktopRoot = process.cwd()
const DIM = 512
const TIMEOUT_MS = 20_000

function unitNorm(vector: Float32Array): number {
  let sum = 0
  for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i]
  return Math.sqrt(sum)
}

describe('embedding runtime packaging', () => {
  it(
    'copies the embedding runtime and embeds through the packaged worker',
    async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'best-embedding-pack-'))
      let worker: Worker | undefined
      try {
        const appOutDir = join(tmp, 'out')
        const { copyEmbeddingRuntime } = createRequire(join(desktopRoot, 'package.json'))(
          join(desktopRoot, 'scripts', 'pack-cua-runtime.cjs'),
        ) as { copyEmbeddingRuntime: (context: unknown) => Promise<void> }

        await copyEmbeddingRuntime({
          electronPlatformName: process.platform,
          arch: process.arch,
          appOutDir,
          packager: { appInfo: { productFilename: 'Best' } },
        })

        const runtimeRoot =
          process.platform === 'darwin'
            ? join(appOutDir, 'Best.app', 'Contents', 'Resources')
            : join(appOutDir, 'resources')

        const binDir = join(runtimeRoot, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6')
        expect(await readdir(binDir)).toEqual([process.platform])
        expect(await readdir(join(binDir, process.platform))).toEqual([process.arch])

        await access(join(runtimeRoot, 'node_modules', 'onnxruntime-common', 'dist', 'cjs', 'index.js'))
        await access(join(runtimeRoot, 'knowledge-model', 'model_quantized.onnx'))

        worker = new Worker(join(desktopRoot, 'src', 'main', 'plugins', 'code-guide', 'embedding-worker.ts'), {
          workerData: { runtimeRoot, modelDir: join(runtimeRoot, 'knowledge-model') },
        })

        const vectors = (await new Promise<Float32Array[]>((resolve, reject) => {
          worker!.once('error', reject)
          worker!.once('message', (msg: { id?: number; error?: boolean; vectors?: unknown }) => {
            if (msg.error || msg.id !== 1 || !Array.isArray(msg.vectors)) reject(new Error('worker failed'))
            else resolve(msg.vectors as Float32Array[])
          })
          worker!.postMessage({ id: 1, texts: ['示例代码'] })
        }))

        expect(vectors).toHaveLength(1)
        expect(vectors[0]).toHaveLength(DIM)
        expect(unitNorm(vectors[0])).toBeCloseTo(1, 3)
      } finally {
        await worker?.terminate()
        await rm(tmp, { recursive: true, force: true })
      }
    },
    TIMEOUT_MS,
  )
})
