import { createHash } from 'node:crypto'

import type {
  PreToolDecision,
  ToolExecution,
  ToolExecutionToken,
} from '@deepseek-ai/dsh-tools'

import type { OwpPluginConfig } from './config.js'

export const NATIVE_MUTATORS = new Set([
  'write',
  'edit',
  'bash',
  'pwsh',
  'str_replace_editor',
  'cordis_define',
  'cordis_run',
  'cordis_stop',
  'cordis_undefine',
])
export const OWP_TOOLS = new Set(['owp_apply_patch', 'owp_run_tests'])

export interface DshExecutionIdentity {
  readonly session_id: string
  readonly call_id: string
  readonly root_call_id: string
  readonly tool_name: string
  readonly arguments_digest: string
}

export interface AuthorizationRequest {
  readonly case_id: string
  readonly execution: DshExecutionIdentity
}

export type AuthorizationDecision =
  | { readonly kind: 'allow'; readonly decisionToken: string }
  | { readonly kind: 'deny'; readonly reason: string }

export type Authorize = (
  request: AuthorizationRequest,
) => Promise<AuthorizationDecision>

export interface OwpPolicyOptions {
  readonly mode: OwpPluginConfig['mode']
  readonly caseId: string
  readonly sessionId: string
  readonly authorize: Authorize
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(',')}}`
}

export function canonicalDigest(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

export function executionIdentity(
  exec: Readonly<ToolExecution>,
  sessionId: string,
): DshExecutionIdentity {
  return {
    session_id: String(exec.agent?.id ?? sessionId),
    call_id: String(exec.callId),
    root_call_id: String(exec.rootCallId),
    tool_name: exec.name,
    arguments_digest: canonicalDigest(exec.arguments),
  }
}

export class OwpPolicy {
  private readonly options: OwpPolicyOptions
  private readonly guardTokens = new Set<ToolExecutionToken>()
  private readonly wireTokens = new Map<ToolExecutionToken, string>()

  constructor(options: OwpPolicyOptions) {
    this.options = options
  }

  identity(exec: Readonly<ToolExecution>): DshExecutionIdentity {
    return executionIdentity(exec, this.options.sessionId)
  }

  async preExecute(
    exec: Readonly<ToolExecution>,
    next: () => Promise<PreToolDecision>,
  ): Promise<PreToolDecision> {
    if (!OWP_TOOLS.has(exec.name)) return await next()
    if (this.options.mode === 'audit') {
      return { kind: 'deny', reason: 'OWP_AUDIT_EXECUTION_DISABLED' }
    }

    const decision = await this.options.authorize({
      case_id: this.options.caseId,
      execution: this.identity(exec),
    })
    if (decision.kind === 'deny') {
      return { kind: 'deny', reason: decision.reason }
    }
    this.guardTokens.add(exec.token)
    this.wireTokens.set(exec.token, decision.decisionToken)
    return { kind: 'allow' }
  }

  guard(exec: Readonly<ToolExecution>): string | undefined {
    if (this.options.mode === 'audit' && OWP_TOOLS.has(exec.name)) {
      return 'OWP_AUDIT_EXECUTION_DISABLED'
    }
    if (
      this.options.mode === 'enforce' &&
      NATIVE_MUTATORS.has(exec.name)
    ) {
      return 'OWP_NATIVE_MUTATOR_DENIED'
    }
    if (!OWP_TOOLS.has(exec.name)) return undefined
    if (!this.guardTokens.delete(exec.token)) {
      this.wireTokens.delete(exec.token)
      return 'OWP_DECISION_TOKEN_MISSING'
    }
    return undefined
  }

  consumeDecisionToken(exec: Readonly<ToolExecution>): string {
    const token = this.wireTokens.get(exec.token)
    this.wireTokens.delete(exec.token)
    if (token === undefined) throw new Error('OWP_DECISION_TOKEN_MISSING')
    return token
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseAuthorizationResponse(value: unknown): AuthorizationDecision {
  if (!isRecord(value) || value.message_type !== 'authorization_result') {
    return { kind: 'deny', reason: 'OWP_AUTHORIZATION_PROTOCOL_ERROR' }
  }
  const payload = value.payload
  if (!isRecord(payload)) {
    return { kind: 'deny', reason: 'OWP_AUTHORIZATION_PROTOCOL_ERROR' }
  }
  if (
    payload.status === 'ok' &&
    typeof payload.decision_token === 'string' &&
    /^[0-9a-f]{64}$/u.test(payload.decision_token)
  ) {
    return { kind: 'allow', decisionToken: payload.decision_token }
  }
  if (
    (payload.status === 'denied' || payload.status === 'unknown' || payload.status === 'error') &&
    typeof payload.reason_code === 'string'
  ) {
    return { kind: 'deny', reason: payload.reason_code }
  }
  return { kind: 'deny', reason: 'OWP_AUTHORIZATION_PROTOCOL_ERROR' }
}
