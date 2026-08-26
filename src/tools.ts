import type {
  ToolDefinition,
  ToolOutputDefinition,
} from '@deepseek-ai/dsh-tools'

import { type DshExecutionIdentity, OwpPolicy } from './policy.js'

export interface BridgeCaller {
  call(messageType: string, payload: unknown): Promise<unknown>
}

interface ActionResult {
  readonly status: 'ok' | 'denied' | 'unknown' | 'error'
  readonly result_digest: string | null
  readonly reason_code: string | null
  readonly error_kind: 'protocol_denial' | 'operational_failure' | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) {
    throw new Error('OWP_TOOL_ARGUMENTS_NOT_CLOSED')
  }
}

interface PatchArguments {
  readonly patch_utf8: string
  readonly target_paths: readonly string[]
}

interface TestArguments {
  readonly test_profile_digest: string
}

function parsePatchArguments(value: unknown): PatchArguments {
  if (!isRecord(value)) throw new Error('OWP_TOOL_ARGUMENTS_NOT_CLOSED')
  assertExactKeys(value, ['patch_utf8', 'target_paths'])
  if (
    typeof value.patch_utf8 !== 'string' ||
    !Array.isArray(value.target_paths) ||
    value.target_paths.some((path) => typeof path !== 'string')
  ) {
    throw new Error('OWP_TOOL_ARGUMENTS_INVALID')
  }
  return {
    patch_utf8: value.patch_utf8,
    target_paths: value.target_paths as string[],
  }
}

function parseTestArguments(value: unknown): TestArguments {
  if (!isRecord(value)) throw new Error('OWP_TOOL_ARGUMENTS_NOT_CLOSED')
  assertExactKeys(value, ['test_profile_digest'])
  if (typeof value.test_profile_digest !== 'string') {
    throw new Error('OWP_TOOL_ARGUMENTS_INVALID')
  }
  return { test_profile_digest: value.test_profile_digest }
}

function parseActionResult(value: unknown): ActionResult {
  if (!isRecord(value) || value.message_type !== 'action_result') {
    throw new Error('OWP_ACTION_PROTOCOL_ERROR')
  }
  const payload = value.payload
  if (!isRecord(payload)) throw new Error('OWP_ACTION_PROTOCOL_ERROR')
  const status = payload.status
  const resultDigest = payload.result_digest
  const reasonCode = payload.reason_code
  const errorKind = payload.error_kind
  if (
    !['ok', 'denied', 'unknown', 'error'].includes(String(status)) ||
    !(resultDigest === null || (typeof resultDigest === 'string' && /^[0-9a-f]{64}$/u.test(resultDigest))) ||
    !(reasonCode === null || typeof reasonCode === 'string') ||
    !(errorKind === null || errorKind === 'protocol_denial' || errorKind === 'operational_failure')
  ) {
    throw new Error('OWP_ACTION_PROTOCOL_ERROR')
  }
  if (
    (status === 'ok' &&
      (typeof resultDigest !== 'string' || reasonCode !== null || errorKind !== null)) ||
    (status !== 'ok' &&
      (resultDigest !== null || typeof reasonCode !== 'string' || errorKind === null))
  ) {
    throw new Error('OWP_ACTION_PROTOCOL_ERROR')
  }
  return {
    status: status as ActionResult['status'],
    result_digest: resultDigest as string | null,
    reason_code: reasonCode as string | null,
    error_kind: errorKind as ActionResult['error_kind'],
  }
}

function canonicalTargetPaths(paths: readonly string[]): boolean {
  if (paths.length === 0 || new Set(paths).size !== paths.length) return false
  const sorted = [...paths].sort((left, right) =>
    Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')),
  )
  return paths.every((path, index) => path === sorted[index])
}

const actionOutput: ToolOutputDefinition = {
  schema: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['ok', 'denied', 'unknown', 'error'],
      },
      result_digest: {
        oneOf: [{ type: 'string' }, { type: 'null' }],
      },
      reason_code: {
        oneOf: [{ type: 'string' }, { type: 'null' }],
      },
      error_kind: {
        oneOf: [
          { type: 'string', enum: ['protocol_denial', 'operational_failure'] },
          { type: 'null' },
        ],
      },
    },
    required: ['status', 'result_digest', 'reason_code', 'error_kind'],
    additionalProperties: false,
  },
  render(_args: unknown, value) {
    return [{ type: 'text' as const, text: JSON.stringify(value) }]
  },
}

function actionPayload(
  caseId: string,
  execution: DshExecutionIdentity,
  decisionToken: string,
  action: {
    patch_text: string | null
    target_paths: readonly string[] | null
    test_profile_digest: string | null
  },
) {
  return {
    case_id: caseId,
    execution,
    decision_token: decisionToken,
    ...action,
  }
}

export function createOwpTools(
  bridge: BridgeCaller,
  policy: OwpPolicy,
  caseId: string,
): ToolDefinition[] {
  const applyPatch: ToolDefinition = {
    name: 'owp_apply_patch',
    description: 'Apply one pre-authorized patch within the frozen OWP case.',
    parameters: {
      type: 'object',
      properties: {
        patch_utf8: { type: 'string' },
        target_paths: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      required: ['patch_utf8', 'target_paths'],
      additionalProperties: false,
    },
    output: actionOutput,
    async execute(value, exec) {
      const args = parsePatchArguments(value)
      if (
        Buffer.byteLength(args.patch_utf8, 'utf8') > 65_536 ||
        !canonicalTargetPaths(args.target_paths)
      ) {
        throw new Error('OWP_TARGET_PATHS_NOT_CANONICAL')
      }
      const response = await bridge.call(
        'action_execute',
        actionPayload(
          caseId,
          policy.identity(exec),
          policy.consumeDecisionToken(exec),
          {
            patch_text: args.patch_utf8,
            target_paths: args.target_paths,
            test_profile_digest: null,
          },
        ),
      )
      return parseActionResult(response)
    },
  }

  const runTests: ToolDefinition = {
    name: 'owp_run_tests',
    description: 'Run the frozen test profile through the independent OWP verifier.',
    parameters: {
      type: 'object',
      properties: {
        test_profile_digest: { type: 'string' },
      },
      required: ['test_profile_digest'],
      additionalProperties: false,
    },
    output: actionOutput,
    async execute(value, exec) {
      const args = parseTestArguments(value)
      if (!/^[0-9a-f]{64}$/u.test(args.test_profile_digest)) {
        throw new Error('OWP_TEST_PROFILE_DIGEST_INVALID')
      }
      const response = await bridge.call(
        'action_execute',
        actionPayload(
          caseId,
          policy.identity(exec),
          policy.consumeDecisionToken(exec),
          {
            patch_text: null,
            target_paths: null,
            test_profile_digest: args.test_profile_digest,
          },
        ),
      )
      return parseActionResult(response)
    },
  }

  return [applyPatch, runTests]
}
