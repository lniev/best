import { expect, it } from 'vitest'
import { ZOOM_FACTORS, nextZoom } from '../../../../src/main/browser/zoom'

it('steps through the standard browser zoom ladder and clamps at both ends', () => {
  expect(nextZoom(1, 'in')).toBe(1.1)
  expect(nextZoom(1, 'out')).toBe(0.9)
  expect(nextZoom(1.75, 'in')).toBe(2)
  expect(nextZoom(0.3, 'out')).toBe(0.25)
  expect(nextZoom(0.3, 'in')).toBe(0.33)
  expect(nextZoom(5, 'in')).toBe(5)
  expect(nextZoom(0.25, 'out')).toBe(0.25)
})

it('resets a zoom value to 100% and normalizes invalid input', () => {
  expect(nextZoom(2.5, 'reset')).toBe(1)
  expect(nextZoom(Number.NaN, 'in')).toBe(1.1)
  expect(nextZoom(0, 'out')).toBe(0.9)
  expect(ZOOM_FACTORS[0]).toBe(0.25)
  expect(ZOOM_FACTORS[ZOOM_FACTORS.length - 1]).toBe(5)
})
