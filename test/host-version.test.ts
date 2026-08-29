import { describe, expect, it } from 'vitest'

import {
  SUPPORTED_HOST_VERSIONS,
  checkHostCompatibility,
  detectHostVersion,
} from '../src/host-version.js'

describe('DeepSeek Harness host version compatibility', () => {
  it('declares the exact supported host version matrix', () => {
    expect(SUPPORTED_HOST_VERSIONS).toEqual(['0.1.1-rc.2'])
  })

  it('accepts the supported rc.2 host version', () => {
    expect(checkHostCompatibility('0.1.1-rc.2')).toEqual({
      compatible: true,
      version: '0.1.1-rc.2',
    })
  })

  it('rejects an unsupported rc.6 host version', () => {
    expect(checkHostCompatibility('0.1.0-rc.6')).toEqual({
      compatible: false,
      version: '0.1.0-rc.6',
      reason: 'HOST_VERSION_UNSUPPORTED',
    })
  })

  it('rejects an unavailable host version', () => {
    expect(checkHostCompatibility(undefined)).toEqual({
      compatible: false,
      reason: 'HOST_VERSION_UNAVAILABLE',
    })
  })

  it('detects the installed host version rather than a hardcoded constant', () => {
    expect(detectHostVersion()).toBe('0.1.1-rc.2')
  })
})
