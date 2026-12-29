export const ZOOM_FACTORS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1,
  1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5,
] as const

export type ZoomDirection = 'in' | 'out' | 'reset'

/** Move one step on the standard browser zoom ladder, clamped to 25%–500%. */
export function nextZoom(current: number, direction: ZoomDirection): number {
  if (direction === 'reset') return 1
  const value = Number.isFinite(current) && current > 0 ? current : 1
  if (direction === 'in') {
    return ZOOM_FACTORS.find((factor) => factor > value + 0.001) ?? ZOOM_FACTORS[ZOOM_FACTORS.length - 1]
  }
  for (let i = ZOOM_FACTORS.length - 1; i >= 0; i--) {
    if (ZOOM_FACTORS[i] < value - 0.001) return ZOOM_FACTORS[i]
  }
  return ZOOM_FACTORS[0]
}
