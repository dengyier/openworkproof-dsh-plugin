import { randomBytes } from 'node:crypto'

import type {
  ToolExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

import {
  canonicalDigest,
  executionIdentity,
  type DshExecutionIdentity,
} from './policy.js'
import type { BridgeCaller } from './tools.js'

export type EvidenceGapCode =
  | 'AUTHORIZATION_NOT_EVIDENCED'
  | 'DURABLE_CALL_MISSING'
  | 'DURABLE_RESULT_MISSING'
  | 'EVENT_SEQUENCE_CONFLICT'
  | 'OUT_OF_BAND_EXECUTION'
  | 'OBSERVATION_COMMIT_FAILED'
  | 'HOST_VERSION_INCOMPATIBLE'

export interface CorrelationResult {
  readonly status: 'CORRELATED' | 'UNKNOWN'
  readonly receiptDigest?: string
  readonly observationDigest?: string
  readonly gapCodes: EvidenceGapCode[]
}

interface CorrelationState {
  readonly callId: string
  readonly gaps: Set<EvidenceGapCode>
  exec?: Readonly<ToolExecution>
  liveResult?: Readonly<ToolExecutionResult>
  liveResultDigest?: string
  sessionId?: string
  callEvent?: SessionEvent<'tool/call'>
  resultEvent?: SessionEvent<'tool/result'>
}

export interface EvidenceCorrelatorOptions {
  readonly bridge: BridgeCaller
  readonly caseId: string
  readonly sessionId?: string
  readonly clock?: () => Date
  readonly nonce?: () => string
  readonly hostVersion?: string
  readonly hostIncompatible?: boolean
}

function resultCallId(event: SessionEvent<'tool/result'>): string | undefined {
  const block = event.data.message.content[0]
  if (
    block === undefined ||
    block.type !== 'tool-result' ||
    event.data.message.content.length !== 1
  ) {
    return undefined
  }
  return String(block.toolCallId)
}

function receiptFromResult(
  result: Readonly<ToolExecutionResult>,
): { status: string; digest?: string } {
  if (result.isError || result.value === null || typeof result.value !== 'object') {
    return { status: 'unknown' }
  }
  const value = result.value as Record<string, unknown>
  if (
    value.status === 'ok' &&
    typeof value.result_digest === 'string' &&
    /^[0-9a-f]{64}$/u.test(value.result_digest)
  ) {
    return { status: 'authorized', digest: value.result_digest }
  }
  if (value.status === 'denied') return { status: 'denied' }
  return { status: 'unknown' }
}

function durableResultDigest(event: SessionEvent<'tool/result'>): string | undefined {
  const block = event.data.message.content[0]
  if (block === undefined || block.type !== 'tool-result') return undefined
  return canonicalDigest({
    content: block.content,
    isError: block.isError ?? false,
  })
}

function liveProjectionDigest(result: Readonly<ToolExecutionResult>): string {
  return canonicalDigest({ content: result.content, isError: result.isError })
}

function parseObservationDigest(value: unknown): string | undefined {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('message_type' in value) ||
    value.message_type !== 'observation_result' ||
    !('payload' in value) ||
    value.payload === null ||
    typeof value.payload !== 'object' ||
    Array.isArray(value.payload) ||
    !('status' in value.payload) ||
    value.payload.status !== 'ok' ||
    !('result_digest' in value.payload) ||
    typeof value.payload.result_digest !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(value.payload.result_digest)
  ) {
    return undefined
  }
  return value.payload.result_digest
}

export class EvidenceCorrelator {
  private readonly options: Required<
    Pick<
      EvidenceCorrelatorOptions,
      'bridge' | 'caseId' | 'clock' | 'nonce' | 'hostVersion'
    >
  > & {
    readonly sessionId: string
    readonly hostIncompatible: boolean
  }
  private readonly states = new Map<string, CorrelationState>()
  private readonly pending = new Map<string, Promise<CorrelationResult>>()
  private readonly completed = new Map<string, CorrelationResult>()

  constructor(options: EvidenceCorrelatorOptions) {
    this.options = {
      bridge: options.bridge,
      caseId: options.caseId,
      sessionId: options.sessionId ?? 'dsh-session-unavailable',
      clock: options.clock ?? (() => new Date()),
      nonce: options.nonce ?? (() => randomBytes(32).toString('hex')),
      hostVersion: options.hostVersion ?? 'unknown',
      hostIncompatible: options.hostIncompatible ?? false,
    }
  }

  private state(callId: string): CorrelationState {
    let state = this.states.get(callId)
    if (state !== undefined) return state
    state = { callId, gaps: new Set() }
    for (const other of this.states.values()) {
      if (!this.completed.has(other.callId)) {
        other.gaps.add('OUT_OF_BAND_EXECUTION')
        state.gaps.add('OUT_OF_BAND_EXECUTION')
      }
    }
    this.states.set(callId, state)
    return state
  }

  observeLive(
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
  ): void {
    const state = this.state(String(exec.callId))
    if (state.exec !== undefined || state.liveResult !== undefined) {
      state.gaps.add('EVENT_SEQUENCE_CONFLICT')
      return
    }
    state.exec = exec
    state.liveResult = result
    state.liveResultDigest = canonicalDigest(result)
    if (exec.parent !== undefined) state.gaps.add('OUT_OF_BAND_EXECUTION')
    if (
      state.sessionId !== undefined &&
      state.sessionId !== String(exec.agent?.id ?? this.options.sessionId)
    ) {
      state.gaps.add('EVENT_SEQUENCE_CONFLICT')
    }
    this.validate(state)
    this.flushIfComplete(state)
  }

  observeDurable(
    session: Pick<Session, 'id'>,
    event: SessionEvent,
  ): void {
    if (event.type !== 'tool/call' && event.type !== 'tool/result') return
    const callId =
      event.type === 'tool/call'
        ? String(event.data.callId)
        : resultCallId(event)
    if (callId === undefined) return
    const state = this.state(callId)
    const sessionId = String(session.id)
    if (state.sessionId !== undefined && state.sessionId !== sessionId) {
      state.gaps.add('EVENT_SEQUENCE_CONFLICT')
    }
    state.sessionId = sessionId
    if (event.type === 'tool/call') {
      if (state.callEvent !== undefined) {
        state.gaps.add('EVENT_SEQUENCE_CONFLICT')
      } else {
        if (state.resultEvent !== undefined) {
          state.gaps.add('EVENT_SEQUENCE_CONFLICT')
        }
        state.callEvent = event
      }
    } else if (state.resultEvent !== undefined) {
      state.gaps.add('EVENT_SEQUENCE_CONFLICT')
    } else {
      state.resultEvent = event
    }
    this.validate(state)
    this.flushIfComplete(state)
  }

  private validate(state: CorrelationState): void {
    if (state.exec !== undefined && state.callEvent !== undefined) {
      let durableArguments: unknown
      try {
        durableArguments = JSON.parse(state.callEvent.data.arguments)
      } catch {
        state.gaps.add('EVENT_SEQUENCE_CONFLICT')
        durableArguments = null
      }
      if (
        state.callEvent.data.name !== state.exec.name ||
        canonicalDigest(durableArguments) !==
          canonicalDigest(state.exec.arguments) ||
        state.sessionId !== String(state.exec.agent?.id ?? this.options.sessionId)
      ) {
        state.gaps.add('EVENT_SEQUENCE_CONFLICT')
      }
    }
    if (state.liveResult !== undefined && state.resultEvent !== undefined) {
      if (
        durableResultDigest(state.resultEvent) !==
        liveProjectionDigest(state.liveResult)
      ) {
        state.gaps.add('EVENT_SEQUENCE_CONFLICT')
      }
    }
    if (state.callEvent !== undefined && state.resultEvent !== undefined) {
      if (state.resultEvent.seq !== state.callEvent.seq + 1) {
        state.gaps.add('EVENT_SEQUENCE_CONFLICT')
      }
    }
  }

  private flushIfComplete(state: CorrelationState): void {
    if (
      state.exec !== undefined &&
      state.liveResult !== undefined &&
      state.callEvent !== undefined &&
      state.resultEvent !== undefined
    ) {
      void this.flush(state.callId).catch(() => undefined)
    }
  }

  async flush(callId: string): Promise<CorrelationResult> {
    const completed = this.completed.get(callId)
    if (completed !== undefined) return completed
    const pending = this.pending.get(callId)
    if (pending !== undefined) return await pending
    const promise = this.commit(callId)
    this.pending.set(callId, promise)
    try {
      const result = await promise
      this.completed.set(callId, result)
      return result
    } finally {
      this.pending.delete(callId)
    }
  }

  private async commit(callId: string): Promise<CorrelationResult> {
    const state = this.states.get(callId)
    if (state?.exec === undefined || state.liveResult === undefined) {
      return {
        status: 'UNKNOWN',
        gapCodes: ['OUT_OF_BAND_EXECUTION'],
      }
    }
    if (state.callEvent === undefined) state.gaps.add('DURABLE_CALL_MISSING')
    if (state.resultEvent === undefined) state.gaps.add('DURABLE_RESULT_MISSING')
    if (this.options.hostIncompatible) state.gaps.add('HOST_VERSION_INCOMPATIBLE')
    this.validate(state)
    const action = receiptFromResult(state.liveResult)
    const exactPair =
      state.callEvent !== undefined &&
      state.resultEvent !== undefined &&
      !state.gaps.has('EVENT_SEQUENCE_CONFLICT') &&
      !state.gaps.has('OUT_OF_BAND_EXECUTION')
    const receiptDigest = exactPair ? action.digest : undefined
    let authorizationStatus: 'not_evidenced' | 'authorized' | 'denied'
    if (receiptDigest !== undefined) authorizationStatus = 'authorized'
    else if (action.status === 'denied') authorizationStatus = 'denied'
    else {
      authorizationStatus = 'not_evidenced'
      state.gaps.add('AUTHORIZATION_NOT_EVIDENCED')
    }
    const sequenceConflict = state.gaps.has('EVENT_SEQUENCE_CONFLICT')
    const hasPair =
      state.callEvent !== undefined &&
      state.resultEvent !== undefined &&
      !sequenceConflict
    const identity: DshExecutionIdentity = executionIdentity(
      state.exec,
      this.options.sessionId,
    )
    const preCommitGapCodes = [...state.gaps].sort()
    const response = await this.options.bridge.call('observation_commit', {
      case_id: this.options.caseId,
      observation: {
        schema_version: 'openworkproof-dsh-observation/0.1',
        host: 'deepseek-harness',
        host_version: this.options.hostVersion,
        adapter_version: '0.1.0',
        execution: identity,
        authorization_status: authorizationStatus,
        live_result_digest: state.liveResultDigest ?? null,
        durable_call_sequence: hasPair ? state.callEvent?.seq ?? null : null,
        durable_result_sequence: hasPair ? state.resultEvent?.seq ?? null : null,
        receipt_digest: receiptDigest ?? null,
        evidence_gap_codes: preCommitGapCodes,
        observed_at: this.options.clock().toISOString().replace(/\.\d{3}Z$/u, 'Z'),
        nonce: this.options.nonce(),
      },
    })
    const observationDigest = parseObservationDigest(response)
    if (observationDigest === undefined) {
      state.gaps.add('OBSERVATION_COMMIT_FAILED')
    }
    const gapCodes = [...state.gaps].sort()
    const correlated =
      gapCodes.length === 0 &&
      receiptDigest !== undefined &&
      observationDigest !== undefined
    return {
      status: correlated ? 'CORRELATED' : 'UNKNOWN',
      ...(correlated ? { receiptDigest } : {}),
      ...(observationDigest === undefined ? {} : { observationDigest }),
      gapCodes,
    }
  }

  async drain(): Promise<void> {
    await Promise.all(
      [...this.states.keys()]
        .filter((callId) => !this.completed.has(callId))
        .map(async (callId) => await this.flush(callId)),
    )
    await Promise.all([...this.pending.values()])
  }

  latestResult(): CorrelationResult | undefined {
    return [...this.completed.values()].at(-1)
  }

  latestReceiptFor(toolName: string): string | undefined {
    for (const [callId, result] of [...this.completed.entries()].reverse()) {
      if (
        this.states.get(callId)?.exec?.name === toolName &&
        result.status === 'CORRELATED'
      ) {
        return result.receiptDigest
      }
    }
    return undefined
  }
}
