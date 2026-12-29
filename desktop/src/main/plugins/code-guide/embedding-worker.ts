import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { Tokenizer } from '@huggingface/tokenizers'

interface WorkerInit {
  modelDir: string
  runtimeRoot: string
}

interface Request {
  id: number
  texts: string[]
}

const MAX_TOKENS = 128
const DIM = 512
const MAX_BATCH = 12
const CLS_ID = 101
const SEP_ID = 102
const PAD_ID = 0

const { modelDir, runtimeRoot } = workerData as WorkerInit
const port = parentPort

type Session = import('onnxruntime-node').InferenceSession
type Ort = typeof import('onnxruntime-node')

function loadOrt(): Ort {
  const req = createRequire(join(runtimeRoot, 'package.json'))
  return req(join(runtimeRoot, 'node_modules', 'onnxruntime-node')) as Ort
}

let ort: Ort | null = null
let tokenizer: Tokenizer | null = null
let session: Session | null = null
let ready: Promise<void> | null = null

async function ensureInit(): Promise<void> {
  if (!ready) {
    const init = (async () => {
      const tokJson = JSON.parse(readFileSync(join(modelDir, 'tokenizer.json'), 'utf8'))
      const cfgJson = JSON.parse(readFileSync(join(modelDir, 'tokenizer_config.json'), 'utf8'))
      tokenizer = new Tokenizer(tokJson, cfgJson)
      ort = loadOrt()
      session = await ort.InferenceSession.create(join(modelDir, 'model_quantized.onnx'), {
        executionProviders: ['cpu'],
        intraOpNumThreads: 2,
        interOpNumThreads: 1,
        executionMode: 'sequential',
        logSeverityLevel: 3,
      })
    })()
    ready = init
    init.catch(() => {
      if (ready === init) ready = null
    })
  }
  await ready
}

function encode(text: string): number[] {
  const ids = tokenizer!.encode(text).ids as number[]
  let out = ids
  if (out.length > MAX_TOKENS) {
    // Truncate to MAX_TOKENS while keeping the trailing SEP.
    const hasSep = out.length > 0 && out[out.length - 1] === SEP_ID
    const head = out.slice(0, MAX_TOKENS - (hasSep ? 1 : 0))
    out = hasSep ? [...head, SEP_ID] : head
  }
  if (out.length === 0) out = [CLS_ID, SEP_ID]
  return out
}

function normalizeRow(src: Float32Array, out: Float32Array): void {
  let sum = 0
  for (let i = 0; i < DIM; i++) {
    const v = src[i]
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('bad')
    sum += v * v
  }
  const norm = Math.sqrt(sum)
  if (!Number.isFinite(norm) || norm <= 0) throw new Error('bad')
  for (let i = 0; i < DIM; i++) {
    const v = src[i] / norm
    if (!Number.isFinite(v)) throw new Error('bad')
    out[i] = v
  }
}

async function handle(req: Request): Promise<void> {
  const id = typeof req?.id === 'number' ? req.id : 0
  try {
    await ensureInit()
    if (!session || !tokenizer) throw new Error('not ready')
    const texts = req.texts
    if (!Array.isArray(texts) || texts.length === 0 || texts.length > MAX_BATCH) throw new Error('bad')
    for (const t of texts) if (typeof t !== 'string') throw new Error('bad')

    const seqs = texts.map(encode)
    const batch = seqs.length
    const maxLen = Math.max(1, ...seqs.map((s) => s.length))

    const inputIds = new BigInt64Array(batch * maxLen).fill(BigInt(PAD_ID))
    const mask = new BigInt64Array(batch * maxLen)
    const typeIds = new BigInt64Array(batch * maxLen)
    for (let b = 0; b < batch; b++) {
      const seq = seqs[b]
      for (let t = 0; t < seq.length; t++) {
        inputIds[b * maxLen + t] = BigInt(seq[t])
        mask[b * maxLen + t] = 1n
        typeIds[b * maxLen + t] = 0n
      }
    }

    const ortLib = ort!
    const feeds = {
      input_ids: new ortLib.Tensor('int64', inputIds, [batch, maxLen]),
      attention_mask: new ortLib.Tensor('int64', mask, [batch, maxLen]),
      token_type_ids: new ortLib.Tensor('int64', typeIds, [batch, maxLen]),
    }
    let results: Awaited<ReturnType<Session['run']>> | undefined
    try {
      results = await session.run(feeds)
      const out = results.last_hidden_state
      if (!out || !out.dims || out.dims.length !== 3) throw new Error('bad')
      if (out.dims[0] !== batch || out.dims[1] !== maxLen || out.dims[2] !== DIM) throw new Error('bad')
      if (out.type !== 'float32') throw new Error('bad')
      const data = out.data as Float32Array
      if (data.length !== batch * maxLen * DIM) throw new Error('bad')
      const vectors: Float32Array[] = []
      for (let b = 0; b < batch; b++) {
        const base = b * maxLen * DIM
        const row = data.subarray(base, base + DIM)
        const v = new Float32Array(DIM)
        normalizeRow(row, v)
        vectors.push(v)
      }
      port?.postMessage({ id, vectors })
    } finally {
      for (const t of Object.values(results ?? {})) {
        try {
          ;(t as { dispose?: () => void } | undefined)?.dispose?.()
        } catch {
          /* ignore */
        }
      }
      for (const t of Object.values(feeds)) {
        try {
          ;(t as { dispose?: () => void } | undefined)?.dispose?.()
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    port?.postMessage({ id, error: true })
  }
}

if (port) {
  let chain: Promise<void> = Promise.resolve()
  port.on('message', (msg: Request) => {
    chain = chain.then(() => handle(msg))
  })
}
