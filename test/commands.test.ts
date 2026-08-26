import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import { describe, expect, it } from 'vitest'

import { createOwpCommands } from '../src/commands.js'

const CASE_ID = 'c'.repeat(64)
const EXPORT_DIGEST = 'e'.repeat(64)

class FakeBridge {
  readonly calls: Array<{ messageType: string; payload: unknown }> = []
  verifyStatus: 'ok' | 'unknown' = 'ok'

  async call(messageType: string, payload: unknown): Promise<unknown> {
    this.calls.push({ messageType, payload })
    if (messageType === 'verify_request') {
      return {
        message_type: 'verify_result',
        payload: {
          status: this.verifyStatus,
          result_digest: 'a'.repeat(64),
          reason_code:
            this.verifyStatus === 'ok' ? null : 'ARTIFACT_READ_UNAVAILABLE',
        },
      }
    }
    return {
      message_type: 'export_result',
      payload: {
        status: 'ok',
        result_digest: EXPORT_DIGEST,
      },
    }
  }
}

function invocation(rawInput = ''): CommandInvocation {
  return {
    commandId: 'command-1',
    agent: {},
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  } as CommandInvocation
}

describe('OWP human commands', () => {
  it('shows verified as awaiting human acceptance in English and Chinese', async () => {
    for (const language of ['en', 'zh-CN'] as const) {
      const definitions = createOwpCommands(new FakeBridge(), {
        caseId: CASE_ID,
        caseDirectory: '/private/case',
        language,
        state: () => ({
          status: 'VERIFIED',
          gapCodes: [],
          verificationDigest: 'a'.repeat(64),
        }),
      })
      const command = definitions.find(({ name }) => name === 'owp-status')!
      const result = await command.handler(invocation())
      expect(result.kind).toBe('success')
      expect(result.text).toContain(
        language === 'en'
          ? 'VERIFIED — AWAITING HUMAN ACCEPTANCE'
          : 'VERIFIED — 等待人工验收',
      )
      expect(result.text).not.toContain('ACCEPTED')
      expect(result.text).not.toContain('已验收')
    }
  })

  it('exposes verification without adding acceptance or signing authority', () => {
    const definitions = createOwpCommands(new FakeBridge(), {
      caseId: CASE_ID,
      caseDirectory: '/private/case',
      language: 'en',
      state: () => ({ status: 'UNKNOWN', gapCodes: [] }),
    })

    expect(definitions.map(({ name }) => name).sort()).toEqual([
      'owp-evidence',
      'owp-export',
      'owp-status',
      'owp-verify',
    ])
    expect(JSON.stringify(definitions)).not.toMatch(
      /owp-(accept|sign)|private[_ -]?key/i,
    )
  })

  it('verifies the exact correlated patch receipt and records the result', async () => {
    const bridge = new FakeBridge()
    const recorded: string[] = []
    const definitions = createOwpCommands(bridge, {
      caseId: CASE_ID,
      caseDirectory: '/private/case',
      language: 'en',
      state: () => ({ status: 'CORRELATED', gapCodes: [] }),
      patchReceiptDigest: () => 'd'.repeat(64),
      recordVerification: (digest) => recorded.push(digest),
    })
    const command = definitions.find(({ name }) => name === 'owp-verify')!

    const result = await command.handler(invocation())

    expect(bridge.calls).toEqual([
      {
        messageType: 'verify_request',
        payload: {
          case_id: CASE_ID,
          action_receipt_digest: 'd'.repeat(64),
        },
      },
    ])
    expect(result.kind).toBe('success')
    expect(result.text).toContain('VERIFIED')
    expect(recorded).toEqual(['a'.repeat(64)])
  })

  it('does not request verification without an exact patch receipt', async () => {
    const bridge = new FakeBridge()
    const definitions = createOwpCommands(bridge, {
      caseId: CASE_ID,
      caseDirectory: '/private/case',
      language: 'en',
      state: () => ({ status: 'UNKNOWN', gapCodes: [] }),
      patchReceiptDigest: () => undefined,
    })
    const command = definitions.find(({ name }) => name === 'owp-verify')!

    const result = await command.handler(invocation())

    expect(result.kind).toBe('error')
    expect(result.text).toContain('OWP_VERIFY_RECEIPT_REQUIRED')
    expect(bridge.calls).toEqual([])
  })

  it('does not upgrade an UNKNOWN verification result to VERIFIED', async () => {
    const bridge = new FakeBridge()
    bridge.verifyStatus = 'unknown'
    const recorded: string[] = []
    const definitions = createOwpCommands(bridge, {
      caseId: CASE_ID,
      caseDirectory: '/private/case',
      language: 'en',
      state: () => ({ status: 'CORRELATED', gapCodes: [] }),
      patchReceiptDigest: () => 'd'.repeat(64),
      recordVerification: (digest) => recorded.push(digest),
    })
    const command = definitions.find(({ name }) => name === 'owp-verify')!

    const result = await command.handler(invocation())

    expect(result.kind).toBe('error')
    expect(result.text).toContain('ARTIFACT_READ_UNAVAILABLE')
    expect(result.text).not.toContain('AWAITING HUMAN ACCEPTANCE')
    expect(recorded).toEqual([])
  })

  it('exports through the closed bridge request and returns offline verification instructions', async () => {
    const bridge = new FakeBridge()
    const definitions = createOwpCommands(bridge, {
      caseId: CASE_ID,
      caseDirectory: '/private/case',
      language: 'en',
      state: () => ({ status: 'CORRELATED', gapCodes: [] }),
    })
    const command = definitions.find(({ name }) => name === 'owp-export')!

    const result = await command.handler(invocation())

    expect(bridge.calls).toEqual([
      {
        messageType: 'export_request',
        payload: {
          case_id: CASE_ID,
          destination: '/private/case.delivery',
        },
      },
    ])
    expect(result).toMatchObject({ kind: 'success' })
    expect(result.text).toContain('/private/case.delivery')
    expect(result.text).toContain(EXPORT_DIGEST)
    expect(result.text).toContain('owp audit-replay')
  })

  it('renders evidence gaps without upgrading UNKNOWN to verified', async () => {
    const definitions = createOwpCommands(new FakeBridge(), {
      caseId: CASE_ID,
      caseDirectory: '/private/case',
      language: 'en',
      state: () => ({
        status: 'UNKNOWN',
        gapCodes: ['DURABLE_RESULT_MISSING'],
        observationDigest: 'b'.repeat(64),
      }),
    })
    const command = definitions.find(({ name }) => name === 'owp-evidence')!

    const result = await command.handler(invocation())

    expect(result.text).toContain('UNKNOWN')
    expect(result.text).toContain('DURABLE_RESULT_MISSING')
    expect(result.text).not.toContain('VERIFIED')
  })
})
