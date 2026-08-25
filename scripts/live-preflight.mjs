#!/usr/bin/env node

import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const EXPECTED_DSH_VERSION = '0.1.1-rc.2'
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const artifact = resolve(process.argv[2] ?? '')

function fail(message) {
  throw new Error(message)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? pluginRoot,
    env: options.env ?? process.env,
    encoding: 'utf8',
    stdio: options.capture === false ? 'inherit' : 'pipe',
  })
  if (result.status !== 0) {
    fail(
      `${command} ${args.join(' ')} failed (${result.status})\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    )
  }
  return (result.stdout ?? '').trim()
}

if (!artifact || !existsSync(artifact)) fail('packed plugin artifact is required')

const dshVersion = run('pnpm', ['exec', 'dsh', '--version'])
if (dshVersion !== EXPECTED_DSH_VERSION) {
  fail(`expected DeepSeek Harness ${EXPECTED_DSH_VERSION}, got ${dshVersion}`)
}

const temporaryHome = mkdtempSync(join(tmpdir(), 'owp-dsh-preflight-'))
const environment = { ...process.env, DSH_HOME: temporaryHome }

try {
  run(
    'pnpm',
    ['exec', 'dsh', 'plugin', '--profile', 'owp-live', 'add', artifact],
    { env: environment },
  )
  const composed = run(
    'pnpm',
    ['exec', 'dsh', '--profile', 'owp-live', '--dump-config'],
    { env: environment },
  )
  if (
    !composed.includes("name: '@openworkproof/dsh-plugin'") ||
    !composed.includes('id: openworkproof-dsh')
  ) {
    fail('packed OpenWorkProof bundle is absent from the composed DSH profile')
  }

  const installedEntry = realpathSync(
    join(
      temporaryHome,
      'profiles',
      'owp-live',
      'node_modules',
      '@openworkproof',
      'dsh-plugin',
      'lib',
      'index.js',
    ),
  )
  const { OwpPolicy, createOwpTools } = await import(
    pathToFileURL(installedEntry).href
  )
  const policy = new OwpPolicy({
    mode: 'enforce',
    caseId: 'c'.repeat(64),
    sessionId: 'preflight-session',
    authorize: async () => ({
      kind: 'allow',
      decisionToken: 'd'.repeat(64),
    }),
  })
  const execution = (name, arguments_, token = Symbol(name)) =>
    Object.freeze({
      callId: `call-${name}`,
      rootCallId: `root-${name}`,
      name,
      arguments: arguments_,
      signal: new AbortController().signal,
      token,
      deferContext() {},
      concludeTurn() {},
    })

  for (const name of ['write', 'edit', 'bash']) {
    if (policy.guard(execution(name, {})) !== 'OWP_NATIVE_MUTATOR_DENIED') {
      fail(`packed plugin did not deny native mutator ${name}`)
    }
  }

  const bridgeCalls = []
  const bridge = {
    async call(messageType, payload) {
      bridgeCalls.push({ messageType, payload })
      return {
        message_type: 'action_result',
        payload: {
          status: 'ok',
          result_digest: 'f'.repeat(64),
          reason_code: null,
          error_kind: null,
        },
      }
    },
  }
  const [patchTool] = createOwpTools(bridge, policy, 'c'.repeat(64))
  const patchArguments = {
    patch_utf8: '*** Begin Patch\n*** End Patch',
    target_paths: ['src/app.py'],
  }
  const patchExecution = execution(
    'owp_apply_patch',
    patchArguments,
    Symbol('owp_apply_patch'),
  )
  const decision = await policy.preExecute(
    patchExecution,
    async () => ({ kind: 'allow' }),
  )
  if (decision.kind !== 'allow' || policy.guard(patchExecution) !== undefined) {
    fail('packed OWP tool did not pass the monotonic authorization gate')
  }
  await patchTool.execute(patchArguments, patchExecution)
  if (
    bridgeCalls.length !== 1 ||
    bridgeCalls[0].messageType !== 'action_execute' ||
    JSON.stringify(bridgeCalls[0]).includes('argv')
  ) {
    fail('packed OWP tool emitted a non-closed bridge action')
  }

  const defaultCoreRoot = resolve(
    pluginRoot,
    '../openWorkProof/.worktrees/deepseek-harness-plugin-v01',
  )
  const coreRoot = resolve(process.env.OWP_CORE_ROOT ?? defaultCoreRoot)
  const python = join(coreRoot, '.venv', 'bin', 'python')
  if (!existsSync(python)) fail('OWP core virtual environment is unavailable')
  run(
    python,
    ['-m', 'pytest', '-q', 'tests/test_dsh_end_to_end_v01.py'],
    { cwd: coreRoot, capture: false },
  )

  const digest = createHash('sha256')
    .update(readFileSync(artifact))
    .digest('hex')
  const nodeVersion = process.version
  const pythonVersion = run(python, ['--version'], { cwd: coreRoot })
  const owpVersion = run(
    python,
    ['-c', 'import openworkproof; print(openworkproof.__version__)'],
    { cwd: coreRoot },
  )
  process.stdout.write(
    `${JSON.stringify(
      {
        status: 'PASS',
        boundary:
          'local release preflight; not external reproduction, adoption, or DeepSeek endorsement',
        artifact,
        artifact_sha256: digest,
        dsh_version: dshVersion,
        plugin_version: '0.1.0',
        openworkproof_version: owpVersion,
        node_version: nodeVersion,
        python_version: pythonVersion,
        checks: [
          'packed_profile_loaded',
          'native_write_edit_bash_denied',
          'monotonic_authorization_gate',
          'closed_action_payload',
          'real_owp_delivery_fixture',
          'offline_tamper_rejected',
        ],
      },
      null,
      2,
    )}\n`,
  )
} finally {
  rmSync(temporaryHome, { recursive: true, force: true })
}
