import { describe, expect, it } from 'vitest'

import { caseFromResponse, toolsEnabledForMode } from '../src/index.js'

describe('signed case mode binding', () => {
  it('returns the case id and signed mode from case_open', () => {
    expect(
      caseFromResponse({
        message_type: 'case_status',
        payload: {
          status: 'ok',
          result_digest: 'c'.repeat(64),
          case_mode: 'enforce',
        },
      }),
    ).toEqual({ caseId: 'c'.repeat(64), mode: 'enforce' })
  })

  it('rejects a missing case mode and exposes tools only in enforce mode', () => {
    expect(() =>
      caseFromResponse({
        message_type: 'case_status',
        payload: { status: 'ok', result_digest: 'c'.repeat(64) },
      }),
    ).toThrow('OWP_CASE_OPEN_FAILED')
    expect(toolsEnabledForMode('audit')).toBe(false)
    expect(toolsEnabledForMode('enforce')).toBe(true)
  })
})
