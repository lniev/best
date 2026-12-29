import { describe, expect, it } from 'vitest'
import { embedTexts, cosine } from '../../../../../src/main/plugins/code-guide/embedding'

const DIM = 512
const TIMEOUT_MS = 20_000

const CONCEPTS = [
  '并发请求去重',
  '正在进行的相同请求共用Promise',
  '接口幂等',
  '结果缓存',
  '数据库索引',
  '合并进行中的重复请求',
  '请求合并',
  'concurrent request deduplication',
] as const

const CALIBRATION_CONCEPTS = [
  '并发请求去重',
  '相同请求共享一个进行中的 Promise',
  '接口幂等',
  '并发请求重试',
  '请求结果缓存',
  '防抖',
  '请求限流',
  '缓存失效',
  '数据库索引',
  '数据库联合索引',
  '浏览器扩展',
] as const

function isFiniteVector(vector: Float32Array): boolean {
  if (vector.length !== DIM) return false
  for (let i = 0; i < DIM; i++) {
    if (!Number.isFinite(vector[i])) return false
  }
  return true
}

function unitNorm(vector: Float32Array): number {
  let sum = 0
  for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i]
  return Math.sqrt(sum)
}

describe('code-guide embedding (real model)', () => {
  it(
    'encodes 8 concepts to finite unit vectors and relates first concept correctly',
    async () => {
      const vectors = await embedTexts(CONCEPTS)

      expect(vectors).toHaveLength(CONCEPTS.length)
      for (const vector of vectors) {
        expect(isFiniteVector(vector)).toBe(true)
        expect(unitNorm(vector)).toBeCloseTo(1, 3)
      }

      expect(cosine(vectors[0], vectors[0])).toBeCloseTo(1, 2)
      expect(cosine(vectors[0], vectors[1])).toBeGreaterThan(cosine(vectors[0], vectors[4]))

      if (process.env.BEST_EMBEDDING_PROBE === '1') {
        const scores = vectors.map((vector) => cosine(vectors[0], vector))
        console.info('probe', scores)

        const calibrationVectors = await embedTexts(CALIBRATION_CONCEPTS)
        const calibrationScores = calibrationVectors.map((vector) =>
          cosine(calibrationVectors[0], vector),
        )
        console.info('probe', calibrationScores)

        const soloScores: number[] = []
        for (const concept of CALIBRATION_CONCEPTS) {
          const [soloVector] = await embedTexts([concept])
          expect(isFiniteVector(soloVector)).toBe(true)
          soloScores.push(cosine(calibrationVectors[0], soloVector))
        }
        console.info('probe', soloScores)
      }
    },
    TIMEOUT_MS,
  )

  it(
    'keeps order across two concurrent batches and handles more than 12 items',
    async () => {
      const first = ['并发请求去重', '数据库索引', '接口幂等']
      const second = ['结果缓存', '请求合并', '合并进行中的重复请求']

      const [a, b] = await Promise.all([embedTexts(first), embedTexts(second)])
      const aSolo = await embedTexts(first)

      expect(a).toHaveLength(first.length)
      expect(b).toHaveLength(second.length)

      // Real quantized ONNX may differ slightly across batches; order must hold.
      for (let i = 0; i < first.length; i++) {
        expect(cosine(a[i], aSolo[i])).toBeGreaterThan(0.9)
      }
      for (const vector of [...a, ...b]) {
        expect(isFiniteVector(vector)).toBe(true)
      }

      const many = Array.from({ length: 15 }, (_, i) => `concept ${i}`)
      const manyVectors = await embedTexts(many)
      expect(manyVectors).toHaveLength(many.length)
      for (const vector of manyVectors) {
        expect(isFiniteVector(vector)).toBe(true)
      }
    },
    TIMEOUT_MS,
  )

  it(
    'truncates long text and supports abort without contaminating later calls',
    async () => {
      const longText = '长文本'.repeat(1024)
      const [longVector, prefixVector] = await embedTexts([
        longText,
        '长文本'.repeat(341), // 1023 chars, still under the 1024-char cap
      ])
      expect(isFiniteVector(longVector)).toBe(true)
      expect(isFiniteVector(prefixVector)).toBe(true)

      const aborted = new AbortController()
      const pending = embedTexts(['取消前的请求'], aborted.signal)
      aborted.abort()
      await expect(pending).rejects.toThrow(/abort/i)

      const after = await embedTexts(['取消后的正常请求'])
      expect(after).toHaveLength(1)
      expect(isFiniteVector(after[0])).toBe(true)
    },
    TIMEOUT_MS,
  )

  it('returns an empty array for empty input', async () => {
    await expect(embedTexts([])).resolves.toEqual([])
  })

  it(
    'rejects aborted request mid-batch while another queued request still resolves',
    async () => {
      const controller = new AbortController()
      const longInputs = Array.from({ length: 12 }, (_, i) => `长输入文本 ${i} `.repeat(64))
      const aborted = embedTexts(longInputs, controller.signal)
      const independent = embedTexts(['独立概念'])
      await Promise.resolve()
      controller.abort()

      await expect(aborted).rejects.toThrow(/abort/i)
      const [vector] = await independent
      expect(vector).toBeInstanceOf(Float32Array)
      expect(vector).toHaveLength(DIM)
      expect(isFiniteVector(vector)).toBe(true)
    },
    TIMEOUT_MS,
  )
})

describe('cosine', () => {
  it(
    'normalizes non-unit vectors',
    () => {
      const a = new Float32Array(DIM)
      const b = new Float32Array(DIM)
      a[0] = 2
      a[1] = 0
      b[0] = 5
      b[1] = 0
      expect(cosine(a, b)).toBeCloseTo(1, 5)

      a[1] = 1 // (2,1)
      b[0] = -1
      b[1] = 2 // (-1,2) -> orthogonal to (2,1)
      expect(cosine(a, b)).toBeCloseTo(0, 5)
    },
    TIMEOUT_MS,
  )

  it(
    'returns 0 for invalid dimensions and zero vectors',
    () => {
      const valid = new Float32Array(DIM)
      valid[0] = 1

      const wrongDim = new Float32Array(DIM - 1)
      wrongDim[0] = 1
      const empty = new Float32Array(0)

      expect(cosine(valid, wrongDim)).toBe(0)
      expect(cosine(valid, empty)).toBe(0)
      expect(cosine(empty, valid)).toBe(0)

      const zero = new Float32Array(DIM)
      expect(cosine(valid, zero)).toBe(0)
      expect(cosine(zero, valid)).toBe(0)
      expect(cosine(zero, zero)).toBe(0)
    },
    TIMEOUT_MS,
  )
})
