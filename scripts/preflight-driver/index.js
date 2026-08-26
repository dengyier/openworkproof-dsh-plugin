import { writeFileSync } from 'node:fs'

export const inject = ['tools', 'commands', 'agents', 'agentDefaultModel']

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
  const definition = ctx.commands.find(agent, name)
  if (definition === undefined) fail(`missing command ${name}`)
  return await definition.handler(invocation(agent, rawInput))
}

async function waitForPatchTool(ctx, agent) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const result = await ctx.tools.execute({
      callId: 'patch-1',
      rootCallId: 'patch-1',
      name: 'owp_apply_patch',
      arguments: {
        patch_utf8: PATCH,
        target_paths: ['src/app.py'],
      },
      agent,
      signal: new AbortController().signal,
    })
    const code = result.error?.code ?? result.error?.info?.code
    if (code !== 'UNKNOWN_TOOL') return result
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  fail('OWP patch tool did not become available')
}

function durableEvents(ctx, agent, result) {
  const session = agent.session
  ctx.emit('session/event', session, {
    type: 'tool/call',
    seq: 1,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      callId: 'patch-1',
      name: 'owp_apply_patch',
      arguments: JSON.stringify({
        patch_utf8: PATCH,
        target_paths: ['src/app.py'],
      }),
    },
  })
  ctx.emit('session/event', session, {
    type: 'tool/result',
    seq: 2,
    time: 1,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'preflight-result',
        role: 'user',
        source: { kind: 'tool', callId: 'patch-1' },
        content: [
          {
            type: 'tool-result',
            toolCallId: 'patch-1',
            content: result.content,
            isError: result.isError,
          },
        ],
      },
    },
  })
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

export async function apply(ctx) {
  if (process.env.OWP_PREFLIGHT_DRIVER !== '1') return
  const output = process.env.OWP_PREFLIGHT_RESULT
  const destination = process.env.OWP_PREFLIGHT_EXPORT
  if (!output || !destination) fail('preflight paths are required')
  const selection = ctx.agentDefaultModel.currentSelection()
  const { agent } = await ctx.agents.create({
    sessionId: 'dsh-e2e',
    meta: { cwd: process.cwd() },
    agentOptions: {
      provider: selection.provider,
      model: selection.model,
    },
  })
  const patch = await waitForPatchTool(ctx, agent)
  if (patch.isError) fail(`OWP patch action failed: ${JSON.stringify(patch)}`)
  durableEvents(ctx, agent, patch)
  await waitForCorrelated(ctx, agent)
  const verification = await command(ctx, agent, 'owp-verify')
  if (
    verification.kind !== 'success' ||
    !verification.text.includes('VERIFIED')
  ) {
    fail('OWP verification did not reach VERIFIED')
  }
  const native = await ctx.tools.execute({
    callId: 'native-write-1',
    name: 'write',
    arguments: {},
    agent,
    signal: new AbortController().signal,
  })
  const exported = await command(ctx, agent, 'owp-export', destination)
  if (exported.kind !== 'success') fail('OWP export failed')
  writeFileSync(
    output,
    `${JSON.stringify({
      status: 'PASS',
      native_mutator_denied:
        native.isError && native.content.some((item) =>
          item.type === 'text' && item.text.includes('OWP_NATIVE_MUTATOR_DENIED')),
      action_committed: true,
      observation_correlated: true,
      verification_bound: true,
      export_created: true,
      verification_text: verification.text,
      export_text: exported.text,
    })}\n`,
  )
  setTimeout(() => process.exit(0), 0)
}
