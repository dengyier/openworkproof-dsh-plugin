import type {
  ToolExecution,
  ToolExecutionResult,
  ToolExecutionToken,
} from '@deepseek-ai/dsh-tools'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'

import { EvidenceCorrelator } from '../src/evidence.js'

const CASE_ID = 'c'.repeat(64)
const RECEIPT_DIGEST = 'f'.repeat(64)
const OBSERVATION_DIGEST = 'a'.repeat(64)

class FakeBridge {
  readonly calls: Array<{ messageType: string; payload: unknown }> = []

  async call(messageType: string, payload: unknown): Promise<unknown> {
    this.calls.push({ messageType, payload })
    return {
      message_type: 'observation_result',
      payload: {
        status: 'ok',
        result_digest: OBSERVATION_DIGEST,
      },
    }
  }
}

class ConfigurableBridge extends FakeBridge {
  constructor(private readonly response: unknown) {
    super()
  }

  override async call(messageType: string, payload: unknown): Promise<unknown> {
    this.calls.push({ messageType, payload })
    return this.response
  }
}

function execution(
  callId = 'call-1',
  options: { parent?: ToolExecutionToken; sessionId?: string } = {},
): ToolExecution {
  return Object.freeze({
    callId,
    rootCallId: callId,
    name: 'owp_run_tests',
    arguments: { test_profile_digest: 'e'.repeat(64) },
    signal: new AbortController().signal,
    token: Symbol(callId) as ToolExecutionToken,
    parent: options.parent,
    agent: { id: options.sessionId ?? 'session-1' },
  }) as ToolExecution
}

function successResult(): ToolExecutionResult {
  return Object.freeze({
    isError: false,
    value: {
      status: 'ok',
      result_digest: RECEIPT_DIGEST,
      reason_code: null,
      error_kind: null,
    },
    content: [{ type: 'text', text: 'verified result' }],
  }) as ToolExecutionResult
}

function toolCallEvent(
  seq: number,
  callId = 'call-1',
  name = 'owp_run_tests',
): SessionEvent {
  return {
    type: 'tool/call',
    seq,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      callId,
      name,
      arguments: JSON.stringify({ test_profile_digest: 'e'.repeat(64) }),
    },
  } as SessionEvent
}

function toolResultEvent(seq: number, callId = 'call-1'): SessionEvent {
  return {
    type: 'tool/result',
    seq,
    time: 1,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'message-1',
        role: 'user',
        source: { kind: 'tool', callId },
        content: [
          {
            type: 'tool-result',
            toolCallId: callId,
            content: [{ type: 'text', text: 'verified result' }],
          },
        ],
      },
    },
  } as SessionEvent
}

function session(id = 'session-1') {
  return { id }
}

describe('EvidenceCorrelator', () => {
  it('commits only after live result and durable call/result agree', async () => {
    const bridge = new FakeBridge()
    const correlator = new EvidenceCorrelator({
      bridge,
      caseId: CASE_ID,
      clock: () => new Date('2026-08-26T00:00:00Z'),
      nonce: () => 'b'.repeat(64),
    })
    const exec = execution()

    correlator.observeLive(exec, successResult())
    correlator.observeDurable(session(), toolCallEvent(10))
    correlator.observeDurable(session(), toolResultEvent(11))

    await expect(correlator.flush('call-1')).resolves.toEqual({
      status: 'CORRELATED',
      receiptDigest: RECEIPT_DIGEST,
      observationDigest: OBSERVATION_DIGEST,
      gapCodes: [],
    })
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]).toMatchObject({
      messageType: 'observation_commit',
      payload: {
        case_id: CASE_ID,
        observation: {
          authorization_status: 'authorized',
          durable_call_sequence: 10,
          durable_result_sequence: 11,
          receipt_digest: RECEIPT_DIGEST,
          evidence_gap_codes: [],
        },
      },
    })
  })

  it('retains the latest exact receipt for a named OWP action', async () => {
    const bridge = new FakeBridge()
    const correlator = new EvidenceCorrelator({
      bridge,
      caseId: CASE_ID,
      clock: () => new Date('2026-08-26T00:00:00Z'),
      nonce: () => 'b'.repeat(64),
    })
    const patch = Object.freeze({
      ...execution(),
      name: 'owp_apply_patch',
      arguments: {
        patch_utf8: 'patch',
        target_paths: ['src/app.py'],
      },
    }) as ToolExecution
    correlator.observeLive(patch, successResult())
    correlator.observeDurable(
      session(),
      {
        ...toolCallEvent(10),
        data: {
          ...toolCallEvent(10).data,
          name: 'owp_apply_patch',
          arguments: JSON.stringify({
            patch_utf8: 'patch',
            target_paths: ['src/app.py'],
          }),
        },
      } as SessionEvent,
    )
    correlator.observeDurable(session(), toolResultEvent(11))

    await correlator.flush('call-1')

    expect(correlator.latestReceiptFor('owp_apply_patch')).toBe(
      RECEIPT_DIGEST,
    )
    expect(correlator.latestReceiptFor('owp_run_tests')).toBeUndefined()
  })

  it.each(['missing', 'duplicate', 'reordered', 'substituted'] as const)(
    '%s durable evidence remains UNKNOWN and never gains a receipt claim',
    async (kind) => {
      const bridge = new FakeBridge()
      const correlator = new EvidenceCorrelator({
        bridge,
        caseId: CASE_ID,
        clock: () => new Date('2026-08-26T00:00:00Z'),
        nonce: () => 'b'.repeat(64),
      })
      const exec = execution()
      correlator.observeLive(exec, successResult())
      if (kind === 'missing') {
        correlator.observeDurable(session(), toolCallEvent(10))
      } else if (kind === 'duplicate') {
        correlator.observeDurable(session(), toolCallEvent(10))
        correlator.observeDurable(session(), toolCallEvent(10))
        correlator.observeDurable(session(), toolResultEvent(11))
      } else if (kind === 'reordered') {
        correlator.observeDurable(session(), toolResultEvent(9))
        correlator.observeDurable(session(), toolCallEvent(10))
      } else {
        correlator.observeDurable(session(), toolCallEvent(10))
        correlator.observeDurable(session(), toolResultEvent(11, 'call-2'))
      }

      const result = await correlator.flush('call-1')
      expect(result.status).toBe('UNKNOWN')
      expect(result.receiptDigest).toBeUndefined()
      expect(result.gapCodes.length).toBeGreaterThan(0)
      const observation = (
        bridge.calls[0].payload as {
          observation: { receipt_digest: string | null }
        }
      ).observation
      expect(observation.receipt_digest).toBeNull()
    },
  )

  it('fails closed on wrong session, nested call, and parallel in-flight call', async () => {
    const bridge = new FakeBridge()
    const correlator = new EvidenceCorrelator({
      bridge,
      caseId: CASE_ID,
      clock: () => new Date('2026-08-26T00:00:00Z'),
      nonce: () => 'b'.repeat(64),
    })
    const first = execution('call-1', {
      parent: Symbol('parent') as ToolExecutionToken,
    })
    correlator.observeLive(first, successResult())
    correlator.observeDurable(session('wrong-session'), toolCallEvent(10))
    correlator.observeLive(execution('call-2'), successResult())

    const result = await correlator.flush('call-1')
    expect(result.status).toBe('UNKNOWN')
    expect(result.receiptDigest).toBeUndefined()
    expect(result.gapCodes).toContain('OUT_OF_BAND_EXECUTION')
    expect(result.gapCodes).toContain('EVENT_SEQUENCE_CONFLICT')
  })

  it('drains an incomplete live action to a durable UNKNOWN observation', async () => {
    const bridge = new FakeBridge()
    const correlator = new EvidenceCorrelator({
      bridge,
      caseId: CASE_ID,
      clock: () => new Date('2026-08-26T00:00:00Z'),
      nonce: () => 'b'.repeat(64),
    })
    correlator.observeLive(execution(), successResult())

    await correlator.drain()

    expect(correlator.latestResult()).toMatchObject({
      status: 'UNKNOWN',
      gapCodes: [
        'AUTHORIZATION_NOT_EVIDENCED',
        'DURABLE_CALL_MISSING',
        'DURABLE_RESULT_MISSING',
      ],
    })
    expect(bridge.calls).toHaveLength(1)
  })

  it.each([
    [
      'RECEIPT_BINDING_MISSING',
      {
        message_type: 'observation_result',
        payload: {
          status: 'denied',
          reason_code: 'RECEIPT_BINDING_MISSING',
          error_kind: 'protocol_denial',
          result_digest: null,
        },
      },
    ],
    [
      'OBSERVATION_COMMIT_FAILED',
      {
        message_type: 'observation_result',
        payload: {
          status: 'error',
          reason_code: 'OBSERVATION_COMMIT_FAILED',
          error_kind: 'operational_failure',
          result_digest: null,
        },
      },
    ],
    [
      'missing result_digest',
      {
        message_type: 'observation_result',
        payload: { status: 'ok' },
      },
    ],
    [
      'malformed result_digest',
      {
        message_type: 'observation_result',
        payload: { status: 'ok', result_digest: 'not-a-sha256' },
      },
    ],
    [
      'wrong message_type',
      {
        message_type: 'error',
        payload: {
          status: 'error',
          reason_code: 'HANDLER_FAILED',
          error_kind: 'operational_failure',
          result_digest: null,
        },
      },
    ],
  ])(
    'fails closed to UNKNOWN when Core returns %s instead of a valid commit',
    async (_kind, response) => {
      const bridge = new ConfigurableBridge(response)
      const correlator = new EvidenceCorrelator({
        bridge,
        caseId: CASE_ID,
        clock: () => new Date('2026-08-26T00:00:00Z'),
        nonce: () => 'b'.repeat(64),
      })
      const exec = execution()
      correlator.observeLive(exec, successResult())
      correlator.observeDurable(session(), toolCallEvent(10))
      correlator.observeDurable(session(), toolResultEvent(11))

      const result = await correlator.flush('call-1')

      expect(result.status).toBe('UNKNOWN')
      expect(result.receiptDigest).toBeUndefined()
      expect(result.observationDigest).toBeUndefined()
      expect(result.gapCodes).toContain('OBSERVATION_COMMIT_FAILED')
      expect(correlator.latestReceiptFor('owp_run_tests')).toBeUndefined()
    },
  )
})
