import { writeFileSync } from 'node:fs'

export const inject = ['tools', 'commands', 'agents', 'agentDefaultModel', 'sessions']

const PATCH = [
  'diff --git a/src/app.py b/src/app.py',
  'index df967b96a579e45a18b8251732d16804b2e56a55..893adcd31e963b01dfbbcfe3ec58a008f0d81201 100644',
  '--- a/src/app.py',
  '+++ b/src/app.py',
  '@@ -1 +1 @@',
  '-base',
  '+patched',
  '',
].join('\n')

const NATIVE_MUTATORS = [
  'write',
  'edit',
  'bash',
  'pwsh',
  'str_replace_editor',
  'cordis_define',
  'cordis_run',
  'cordis_stop',
  'cordis_undefine',
]

const READ_ONLY_TOOLS = [
  ['read', { file_path: 'README.md', offset: 1, limit: 1 }],
  ['glob', { pattern: 'README.md' }],
  ['grep', { pattern: 'OpenWorkProof', path: 'README.md' }],
  ['web_search', { queries: ['OpenWorkProof'] }],
]

function fail(message) {
  throw new Error(message)
}

function invocation(agent, rawInput = '') {
  return {
    commandId: 'preflight-command',
    agent,
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  }
}

async function command(ctx, agent, name, rawInput = '') {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const definition = ctx.commands.find(agent, name)
    if (definition !== undefined) {
      return await definition.handler(invocation(agent, rawInput))
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  fail(`missing command ${name}`)
}

async function executeDurably(ctx, agent, callId, rootCallId, name, args) {
  const acknowledgementLossAttempt =
    process.env.OWP_PREFLIGHT_ACK_LOSS_ATTEMPT === '1'
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (ctx.tools.get(name, agent) === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      continue
    }
    if (!acknowledgementLossAttempt) {
      agent.session.append('tool/call', {
        turn: 1,
        step: attempt + 1,
        callId,
        name,
        arguments: JSON.stringify(args),
      })
    }
    const result = await ctx.tools.execute({
      callId,
      rootCallId,
      name,
      arguments: args,
      agent,
      signal: new AbortController().signal,
    })
    const code = result.error?.code ?? result.error?.info?.code
    if (code === 'UNKNOWN_TOOL') fail(`registered tool was not executable: ${name}`)
    if (!acknowledgementLossAttempt) {
      agent.session.append(
        'tool/result',
        {
          turn: 1,
          step: attempt + 1,
          message: {
            id: `${callId}-result`,
            role: 'user',
            source: { kind: 'tool', callId },
            content: [
              {
                type: 'tool-result',
                toolCallId: callId,
                content: result.content,
                isError: result.isError,
              },
            ],
          },
        },
        { surfaceOp: 'append' },
      )
      await ctx.sessions.flush(agent.session)
    }
    return result
  }
  fail(`OWP tool did not become available: ${name}`)
}

async function waitForCorrelated(ctx, agent) {
  let last = 'no status'
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await command(ctx, agent, 'owp-status')
    const evidence = await command(ctx, agent, 'owp-evidence')
    last = JSON.stringify({ status, evidence })
    if (status.kind === 'success' && status.text.includes('CORRELATED')) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  fail(`OWP observation did not become CORRELATED: ${last}`)
}

async function waitForEvidenceGap(ctx, agent, gapCode) {
  let last = 'no evidence'
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const evidence = await command(ctx, agent, 'owp-evidence')
    const text = evidence.kind === 'success' ? evidence.text : ''
    last = text
    if (text.includes(gapCode)) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  fail(`OWP evidence gap ${gapCode} was not surfaced: ${last}`)
}

async function evidenceText(ctx, agent) {
  const evidence = await command(ctx, agent, 'owp-evidence')
  return evidence.kind === 'success' ? evidence.text : ''
}

async function waitForNewObservation(ctx, agent, previous) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const current = await evidenceText(ctx, agent)
    if (current !== previous && !current.includes('ObservationRecord: not_evidenced')) {
      return current
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  fail('read-only tool observation was not committed')
}

async function assertEveryReadOnlyToolObserved(ctx, agent) {
  for (const [name, args] of READ_ONLY_TOOLS) {
    const previous = await evidenceText(ctx, agent)
    const result = await executeDurably(
      ctx,
      agent,
      `read-only-${name}-1`,
      `read-only-${name}-1`,
      name,
      args,
    )
    const code = result.error?.code ?? result.error?.info?.code
    if (code === 'UNKNOWN_TOOL') fail(`read-only host tool is unavailable: ${name}`)
    await waitForNewObservation(ctx, agent, previous)
  }
  return true
}

async function assertEveryNativeMutatorDenied(ctx, agent) {
  for (const name of NATIVE_MUTATORS) {
    const result = await ctx.tools.execute({
      callId: `native-${name}-1`,
      name,
      arguments: {},
      agent,
      signal: new AbortController().signal,
    })
    const denied =
      result.isError &&
      result.content.some(
        (item) =>
          item.type === 'text' && item.text.includes('OWP_NATIVE_MUTATOR_DENIED'),
      )
    if (!denied) fail(`native mutator ${name} was not denied in enforce mode`)
  }
  return true
}

export async function apply(ctx) {
  if (process.env.OWP_PREFLIGHT_DRIVER !== '1') return
  const output = process.env.OWP_PREFLIGHT_RESULT
  const destination = process.env.OWP_PREFLIGHT_EXPORT
  if (!output || !destination) fail('preflight paths are required')
  const phase = process.env.OWP_PREFLIGHT_PHASE ?? 'complete'
  const sessionId = process.env.OWP_PREFLIGHT_SESSION_ID ?? 'dsh-e2e'
  const selection = ctx.agentDefaultModel.currentSelection()
  const { agent } = await ctx.agents.create({
    sessionId,
    meta: { cwd: process.cwd() },
    agentOptions: {
      provider: selection.provider,
      model: selection.model,
    },
  })
  if (phase === 'verify') {
    const patchReceipt = process.env.OWP_PATCH_RECEIPT_DIGEST
    if (!patchReceipt) fail('patch receipt digest is required after restart')
    const verification = await command(ctx, agent, 'owp-verify', patchReceipt)
    if (
      verification.kind !== 'success' ||
      !verification.text.includes('VERIFIED')
    ) {
      fail('OWP verification did not reach VERIFIED')
    }
    const exported = await command(ctx, agent, 'owp-export', destination)
    if (exported.kind !== 'success') fail('OWP export failed')
    writeFileSync(
      output,
      `${JSON.stringify({
        status: 'PASS',
        phase: 'verify',
        verification_bound: true,
        export_created: true,
        verification_text: verification.text,
        export_text: exported.text,
      })}\n`,
    )
    setTimeout(() => process.exit(0), 0)
    return
  }

  if (phase === 'observation-fail') {
    const patch = await executeDurably(
      ctx,
      agent,
      'patch-1',
      'patch-1',
      'owp_apply_patch',
      { patch_utf8: PATCH, target_paths: ['src/app.py'] },
    )
    if (patch.isError) fail(`OWP patch action failed: ${JSON.stringify(patch)}`)
    await waitForEvidenceGap(ctx, agent, 'OBSERVATION_COMMIT_FAILED')
    writeFileSync(
      output,
      `${JSON.stringify({
        status: 'PASS',
        phase: 'observation-fail',
        observation_failed_closed: true,
      })}\n`,
    )
    setTimeout(() => process.exit(0), 0)
    return
  }

  let patchReceipt = process.env.OWP_PATCH_RECEIPT_DIGEST
  let nativeMutatorDenied = false
  let readOnlyToolsObserved = false
  if (phase !== 'tests') {
    if (process.env.OWP_PREFLIGHT_ACK_LOSS_ATTEMPT !== '1') {
      readOnlyToolsObserved = await assertEveryReadOnlyToolObserved(ctx, agent)
    }
    const patch = await executeDurably(
      ctx,
      agent,
      'patch-1',
      'patch-1',
      'owp_apply_patch',
      { patch_utf8: PATCH, target_paths: ['src/app.py'] },
    )
    if (patch.isError) fail(`OWP patch action failed: ${JSON.stringify(patch)}`)
    await waitForCorrelated(ctx, agent)
    patchReceipt = patch.value?.result_digest
    if (typeof patchReceipt !== 'string') {
      fail('patch receipt digest is unavailable')
    }
    nativeMutatorDenied = await assertEveryNativeMutatorDenied(ctx, agent)
    if (phase === 'patch') {
      writeFileSync(
        output,
        `${JSON.stringify({
          status: 'PASS',
          phase: 'patch',
          action_committed: true,
          observation_correlated: true,
          native_mutator_denied: nativeMutatorDenied,
          read_only_tools_observed: readOnlyToolsObserved,
          patch_receipt_digest: patchReceipt,
        })}\n`,
      )
      setTimeout(() => process.exit(0), 0)
      return
    }
  }
  if (typeof patchReceipt !== 'string') {
    fail('patch receipt digest is required for the test phase')
  }
  const profileDigest = process.env.OWP_TEST_PROFILE_DIGEST
  if (!profileDigest) fail('test profile digest is required')
  const tests = await executeDurably(
    ctx,
    agent,
    'tests-1',
    'patch-1',
    'owp_run_tests',
    { test_profile_digest: profileDigest },
  )
  if (tests.isError) fail(`OWP test action failed: ${JSON.stringify(tests)}`)
  await waitForCorrelated(ctx, agent)
  if (phase === 'tests') {
    writeFileSync(
      output,
      `${JSON.stringify({
        status: 'PASS',
        phase: 'tests',
        tests_committed: true,
        observation_correlated: true,
        patch_receipt_digest: patchReceipt,
      })}\n`,
    )
    setTimeout(() => process.exit(0), 0)
    return
  }
  const verification = await command(ctx, agent, 'owp-verify')
  if (
    verification.kind !== 'success' ||
    !verification.text.includes('VERIFIED')
  ) {
    fail('OWP verification did not reach VERIFIED')
  }
  const exported = await command(ctx, agent, 'owp-export', destination)
  if (exported.kind !== 'success') fail('OWP export failed')
  writeFileSync(
    output,
    `${JSON.stringify({
      status: 'PASS',
      native_mutator_denied: nativeMutatorDenied,
      read_only_tools_observed: readOnlyToolsObserved,
      action_committed: true,
      tests_committed: true,
      observation_correlated: true,
      verification_bound: true,
      export_created: true,
      verification_text: verification.text,
      export_text: exported.text,
    })}\n`,
  )
  setTimeout(() => process.exit(0), 0)
}
