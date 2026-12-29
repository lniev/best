import type { DeviceBoundary } from './device-writer'
import type { WebDistribution } from './mac-web'
import type { ReaderDistribution } from './reader-release'

// Compiled into signed Main. Each service has its own release record.
// Neither record proves that the device storage boundary is still intact.
export const releaseInputs: Readonly<{
  reader: ReaderDistribution | null
  web: WebDistribution | null
  boundary: DeviceBoundary | null
}> = Object.freeze({ reader: null, web: null, boundary: null })
