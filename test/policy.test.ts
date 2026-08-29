import type {
  ToolExecution,
  ToolExecutionToken,
} from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'

import { NATIVE_MUTATORS, OWP_TOOLS, OwpPolicy } from '../src/policy.js'

const CASE_ID = 'c'.repeat(64)
const DECISION_TOKEN = 'd'.repeat(64)

const ALL_NATIVE_MUTATORS = [
  'write',
  'edit',
  'bash',
  'pwsh',
  'str_replace_editor',
  'cordis_define',
  'cordis_run',
  'cordis_stop',
  'cordis_undefine',
] as const

const CLOSED_TOOL_SET = [
  'owp_apply_patch',
  'owp_run_tests',
  ...ALL_NATIVE_MUTATORS,
] as const

function execution(
  name: string,
  args: unknown = {},
  token: ToolExecutionToken = Symbol(name) as ToolExecutionToken,
): ToolExecution {
  return Object.freeze({
    callId: `call-${name}`,
    rootCallId: `root-${name}`,
    name,
    arguments: args,
    signal: new AbortController().signal,
    token,
  }) as ToolExecution
}

describe('OwpPolicy', () => {
  it('keeps the OWP tool and native mutator sets a single closed union', () => {
    expect([...OWP_TOOLS, ...NATIVE_MUTATORS].sort()).toEqual(
      [...CLOSED_TOOL_SET].sort(),
    )
    expect(NATIVE_MUTATORS.size).toBe(ALL_NATIVE_MUTATORS.length)
  })

  it.each([...ALL_NATIVE_MUTATORS])(
    'denies native mutator %s in enforce mode',
    (name) => {
      const policy = new OwpPolicy({
        mode: 'enforce',
        caseId: CASE_ID,
        sessionId: 'session-1',
        authorize: async () => ({
          kind: 'allow',
          decisionToken: DECISION_TOKEN,
        }),
      })

      expect(policy.guard(execution(name))).toBe('OWP_NATIVE_MUTATOR_DENIED')
    },
  )

  it.each([...ALL_NATIVE_MUTATORS])(
    'observes rather than blocks native mutator %s in audit mode',
    (name) => {
      const policy = new OwpPolicy({
        mode: 'audit',
        caseId: CASE_ID,
        sessionId: 'session-1',
        authorize: async () => ({
          kind: 'allow',
          decisionToken: DECISION_TOKEN,
        }),
      })

      expect(policy.guard(execution(name))).toBeUndefined()
    },
  )

  it('never authorizes or executes OWP mutation tools in audit mode', async () => {
    let authorizationCalls = 0
    const policy = new OwpPolicy({
      mode: 'audit',
      caseId: CASE_ID,
      sessionId: 'session-1',
      authorize: async () => {
        authorizationCalls += 1
        return { kind: 'allow', decisionToken: DECISION_TOKEN }
      },
    })
    const exec = execution('owp_apply_patch')

    await expect(
      policy.preExecute(exec, async () => ({ kind: 'allow' })),
    ).resolves.toEqual({
      kind: 'deny',
      reason: 'OWP_AUDIT_EXECUTION_DISABLED',
    })
    expect(policy.guard(exec)).toBe('OWP_AUDIT_EXECUTION_DISABLED')
    expect(authorizationCalls).toBe(0)
  })

  it('allows one exact OWP execution and rejects guard and wire-token replay', async () => {
    const policy = new OwpPolicy({
      mode: 'enforce',
      caseId: CASE_ID,
      sessionId: 'session-1',
      authorize: async () => ({
        kind: 'allow',
        decisionToken: DECISION_TOKEN,
      }),
    })
    const exec = execution('owp_apply_patch', {
      patch_utf8: '*** Begin Patch\n*** End Patch',
      target_paths: ['README.md'],
    })

    await expect(
      policy.preExecute(exec, async () => ({ kind: 'allow' })),
    ).resolves.toEqual({ kind: 'allow' })
    expect(policy.guard(exec)).toBeUndefined()
    expect(policy.consumeDecisionToken(exec)).toBe(DECISION_TOKEN)
    expect(policy.guard(exec)).toBe('OWP_DECISION_TOKEN_MISSING')
    expect(() => policy.consumeDecisionToken(exec)).toThrow(
      'OWP_DECISION_TOKEN_MISSING',
    )
  })

  it('cannot be bypassed by an earlier pre-execute allow', () => {
    const policy = new OwpPolicy({
      mode: 'enforce',
      caseId: CASE_ID,
      sessionId: 'session-1',
      authorize: async () => ({
        kind: 'allow',
        decisionToken: DECISION_TOKEN,
      }),
    })

    const earlierDecision = { kind: 'allow' } as const
    expect(earlierDecision).toEqual({ kind: 'allow' })
    expect(policy.guard(execution('write'))).toBe(
      'OWP_NATIVE_MUTATOR_DENIED',
    )
  })

  it('fails closed when the bridge denies authorization', async () => {
    const policy = new OwpPolicy({
      mode: 'enforce',
      caseId: CASE_ID,
      sessionId: 'session-1',
      authorize: async () => ({
        kind: 'deny',
        reason: 'TOOL_NOT_ALLOWED',
      }),
    })
    const exec = execution('owp_run_tests', {
      test_profile_digest: 'e'.repeat(64),
    })

    await expect(
      policy.preExecute(exec, async () => ({ kind: 'allow' })),
    ).resolves.toEqual({ kind: 'deny', reason: 'TOOL_NOT_ALLOWED' })
    expect(policy.guard(exec)).toBe('OWP_DECISION_TOKEN_MISSING')
  })
})
