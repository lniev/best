import { describe, expect, it } from 'vitest'
import { explainChange } from '../../../../../src/main/plugins/code-guide/automatic-lesson'

describe('explainChange Math lessons', () => {
  it('uses real Math.round results for positive and negative .5 inputs', () => {
    const code = 'export function discountedTotal(price: number) {\n  return Math.round(price)\n}\n'
    const evidence = { path: 'src/pricing.ts', added: new Map([[2, '  return Math.round(price)']]), removed: 0, isNew: false, score: 1 }
    const step = explainChange(evidence, code, 'intro')

    expect(step?.lesson?.predict).toContain('2.5 和 -2.5')
    expect(step?.lesson?.predict).not.toContain('得 3')
    expect(step?.lesson?.answer).toContain('Math.round(2.5) 得 3')
    expect(step?.lesson?.answer).toContain('Math.round(-2.5) 得 -2')
    expect(step?.lesson?.answer).toContain('较大的整数')
    expect(step?.lesson?.explanation).toContain('第 2 行')
    expect(step?.lesson?.explanation).not.toContain('依据')
    expect(step?.lesson?.challenge).not.toMatch(/手写|写代码/)
    expect(step?.lesson?.solution).toContain('Math.round(2.5) 得 3')
    expect(step?.lesson?.solution).toContain('Math.round(-2.5) 得 -2')
    expect(Math.round(2.5)).toBe(3)
    expect(Math.round(-2.5)).toBe(-2)
  })

  it('does not claim the whole function returns the intermediate value', () => {
    const code = 'export function discountedTotal(price: number) {\n  const rounded = Math.round(price)\n  return rounded + 1\n}\n'
    const evidence = { path: 'src/pricing.ts', added: new Map([[2, '  const rounded = Math.round(price)']]), removed: 0, isNew: false, score: 1 }
    const step = explainChange(evidence, code, 'intro')

    expect(step?.lesson?.explanation).not.toContain('返回 Math.round')
    expect(step?.lesson?.answer).not.toContain('依据')
  })
})
