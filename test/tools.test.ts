import type {
  ToolDefinition,
  ToolExecution,
  ToolExecutionToken,
  ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'

import { OwpPolicy } from '../src/policy.js'
import { createOwpTools } from '../src/tools.js'

const CASE_ID = 'c'.repeat(64)
const DECISION_TOKEN = 'd'.repeat(64)
const RESULT_DIGEST = 'f'.repeat(64)

class FakeBridge {
  readonly calls: Array<{ messageType: string; payload: unknown }> = []

  async call(messageType: string, payload: unknown): Promise<unknown> {
    this.calls.push({ messageType, payload })
    return {
      message_type: 'action_result',
      payload: {
        status: 'ok',
        result_digest: RESULT_DIGEST,
        reason_code: null,
        error_kind: null,
        decision_token: null,
        expires_at: null,
        bridge_version: null,
        openworkproof_version: null,
        host_version: null,
      },
    }
  }
}

function execution(name: string, args: unknown): ToolRunContext {
  return Object.freeze({
    callId: `call-${name}`,
    rootCallId: `root-${name}`,
    name,
    arguments: args,
    signal: new AbortController().signal,
    token: Symbol(name) as ToolExecutionToken,
    deferContext() {},
    concludeTurn() {},
  }) as ToolRunContext
}

function policy(): OwpPolicy {
  return new OwpPolicy({
    mode: 'enforce',
    caseId: CASE_ID,
    sessionId: 'session-1',
    authorize: async () => ({
      kind: 'allow',
      decisionToken: DECISION_TOKEN,
    }),
  })
}

async function authorize(policy: OwpPolicy, exec: ToolExecution): Promise<void> {
  const decision = await policy.preExecute(exec, async () => ({ kind: 'allow' }))
  expect(decision).toEqual({ kind: 'allow' })
  expect(policy.guard(exec)).toBeUndefined()
}

describe('OWP-owned tools', () => {
  it('registers only the two closed consequential tools', () => {
    const definitions = createOwpTools(new FakeBridge(), policy(), CASE_ID)

    expect(definitions.map((definition) => definition.name)).toEqual([
      'owp_apply_patch',
      'owp_run_tests',
    ])
  })

  it('sends an exact patch action without native write, edit, bash or argv', async () => {
    const bridge = new FakeBridge()
    const gate = policy()
    const [tool] = createOwpTools(bridge, gate, CASE_ID)
    const args = {
      patch_utf8: '*** Begin Patch\n*** End Patch',
      target_paths: ['README.md', 'src/index.ts'],
    }
    const exec = execution('owp_apply_patch', args)
    await authorize(gate, exec)

    await expect(tool.execute(args, exec)).resolves.toEqual({
      status: 'ok',
      result_digest: RESULT_DIGEST,
      reason_code: null,
      error_kind: null,
    })
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]).toMatchObject({
      messageType: 'action_execute',
      payload: {
        case_id: CASE_ID,
        decision_token: DECISION_TOKEN,
        patch_text: args.patch_utf8,
        target_paths: args.target_paths,
        test_profile_digest: null,
      },
    })
    expect(JSON.stringify(bridge.calls[0])).not.toMatch(
      /\b(write|edit|bash|argv)\b/,
    )
  })

  it('rejects unsorted patch target paths before calling the bridge', async () => {
    const bridge = new FakeBridge()
    const gate = policy()
    const [tool] = createOwpTools(bridge, gate, CASE_ID)
    const args = {
      patch_utf8: '*** Begin Patch\n*** End Patch',
      target_paths: ['src/index.ts', 'README.md'],
    }
    const exec = execution('owp_apply_patch', args)
    await authorize(gate, exec)

    await expect(tool.execute(args, exec)).rejects.toThrow(
      'OWP_TARGET_PATHS_NOT_CANONICAL',
    )
    expect(bridge.calls).toHaveLength(0)
  })

  it('rejects extra patch arguments instead of accepting arbitrary execution controls', async () => {
    const bridge = new FakeBridge()
    const gate = policy()
    const [tool] = createOwpTools(bridge, gate, CASE_ID)
    const args = {
      patch_utf8: '*** Begin Patch\n*** End Patch',
      target_paths: ['README.md'],
      argv: ['bash', '-lc', 'curl example.invalid'],
    }
    const exec = execution('owp_apply_patch', args)
    await authorize(gate, exec)

    await expect(tool.execute(args, exec)).rejects.toThrow(
      'OWP_TOOL_ARGUMENTS_NOT_CLOSED',
    )
    expect(bridge.calls).toHaveLength(0)
  })

  it('runs only the frozen test profile and accepts no arbitrary argv', async () => {
    const bridge = new FakeBridge()
    const gate = policy()
    const definitions = createOwpTools(bridge, gate, CASE_ID)
    const tool = definitions[1] as ToolDefinition
    const args = { test_profile_digest: 'e'.repeat(64) }
    const exec = execution('owp_run_tests', args)
    await authorize(gate, exec)

    await tool.execute(args, exec)

    expect(bridge.calls[0]).toMatchObject({
      messageType: 'action_execute',
      payload: {
        case_id: CASE_ID,
        decision_token: DECISION_TOKEN,
        patch_text: null,
        target_paths: null,
        test_profile_digest: args.test_profile_digest,
      },
    })
    expect(JSON.stringify(bridge.calls[0])).not.toContain('argv')
  })
})
