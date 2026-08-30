#!/usr/bin/env node

import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'

const EXPECTED_DSH_VERSION = '0.1.1-rc.2'
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const artifactArgument = process.argv[2]
const coreArtifactArgument = process.argv[3]
const artifact = artifactArgument === undefined ? '' : resolve(artifactArgument)
const coreArtifact =
  coreArtifactArgument === undefined ? '' : resolve(coreArtifactArgument)
const manifestPath = process.argv[4] ? resolve(process.argv[4]) : undefined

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

function runExpectFailure(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? pluginRoot,
    env: options.env ?? process.env,
    encoding: 'utf8',
    stdio: 'pipe',
  })
  if (result.status === 0) {
    fail(`${command} ${args.join(' ')} unexpectedly succeeded`)
  }
}

function waitForFile(path, timeoutMs = 180_000) {
  const started = Date.now()
  return new Promise((resolvePromise, rejectPromise) => {
    const poll = () => {
      if (existsSync(path)) return resolvePromise()
      if (Date.now() - started >= timeoutMs) {
        return rejectPromise(new Error(`timed out waiting for ${path}`))
      }
      setTimeout(poll, 50)
    }
    poll()
  })
}

function start(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? pluginRoot,
    env: options.env ?? process.env,
    stdio: 'inherit',
  })
  return {
    child,
    completed: new Promise((resolvePromise, rejectPromise) => {
      child.once('error', rejectPromise)
      child.once('exit', (code) => {
        if (code === 0) resolvePromise()
        else rejectPromise(new Error(`${command} exited with ${code}`))
      })
    }),
  }
}

if (!artifact || !existsSync(artifact)) fail('packed plugin artifact is required')
if (!coreArtifact || !existsSync(coreArtifact)) {
  fail('packed OpenWorkProof wheel is required')
}
if (!process.env.OWP_CORE_ROOT) {
  fail('OWP_CORE_ROOT is required for the exact Core source checkout')
}
const coreRoot = resolve(process.env.OWP_CORE_ROOT)

const dshVersion = run('pnpm', ['exec', 'dsh', '--version'])
if (dshVersion !== EXPECTED_DSH_VERSION) {
  fail(`expected DeepSeek Harness ${EXPECTED_DSH_VERSION}, got ${dshVersion}`)
}

const temporaryHome = realpathSync(
  mkdtempSync(join(tmpdir(), 'owp-dsh-preflight-')),
)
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

  const sourcePython = join(coreRoot, '.venv', 'bin', 'python')
  if (!existsSync(sourcePython)) fail('OWP core virtual environment is unavailable')
  const runtime = join(temporaryHome, 'runtime')
  run('python3', ['-m', 'venv', runtime])
  const python = join(runtime, 'bin', 'python')
  run(python, ['-m', 'pip', 'install', coreArtifact])
  const caseRoot = join(temporaryHome, 'case')
  const exportRoot = join(temporaryHome, 'delivery')
  const patchResultPath = join(temporaryHome, 'host-patch.json')
  const ackLossMarker = join(temporaryHome, 'ack-loss.marker')
  const testsResultPath = join(temporaryHome, 'host-tests.json')
  const verifyResultPath = join(temporaryHome, 'host-verify.json')
  const patchReady = join(temporaryHome, 'patch-ready.json')
  const patchDone = join(temporaryHome, 'patch-done')
  const testsReady = join(temporaryHome, 'tests-ready.json')
  const testsDone = join(temporaryHome, 'tests-done')
  const coordinatorFinalized = join(temporaryHome, 'coordinator-finalized.json')
  const verifierSocket = join(temporaryHome, 'verifier.sock')
  const coordinator = start(
    sourcePython,
    ['-m', 'pytest', '-q', 'tests/test_dsh_live_case_v01.py'],
    {
      cwd: coreRoot,
      env: {
        ...environment,
        OWP_DSH_LIVE_CASE_ROOT: caseRoot,
        OWP_DSH_LIVE_COORDINATOR: '1',
        OWP_DSH_PATCH_READY: patchReady,
        OWP_DSH_PATCH_DONE: patchDone,
        OWP_DSH_TESTS_READY: testsReady,
        OWP_DSH_TESTS_DONE: testsDone,
        OWP_DSH_COORDINATOR_FINALIZED: coordinatorFinalized,
        OWP_DSH_VERIFIER_SOCKET: verifierSocket,
      },
    },
  )
  await waitForFile(patchReady)
  const coordinatorState = JSON.parse(readFileSync(patchReady, 'utf8'))
  run('pnpm', ['exec', 'dsh', '--profile', 'headless', '--help'], {
    env: environment,
  })
  run(
    'pnpm',
    ['exec', 'dsh', 'plugin', '--profile', 'headless', 'add', artifact],
    { env: environment },
  )
  run(
    'pnpm',
    [
      'exec',
      'dsh',
      'plugin',
      '--profile',
      'headless',
      'add',
      join(pluginRoot, 'scripts', 'preflight-driver'),
    ],
    { env: environment },
  )
  const overlay = join(temporaryHome, 'owp-live-preflight.patch.yml')
  const overlayLines = (bridgeCommand, bridgeArgs) => [
      '- id: openworkproof-dsh',
      "  name: '@openworkproof/dsh-plugin'",
      '  config:',
      '    mode: enforce',
      '    language: en',
      `    bridgeCommand: ${JSON.stringify(bridgeCommand)}`,
      `    bridgeArgs: [${bridgeArgs.map((item) => JSON.stringify(item)).join(', ')}]`,
      `    caseDirectory: ${JSON.stringify(caseRoot)}`,
      '    requestTimeoutMs: 5000',
      '- id: openworkproof-preflight-driver',
      "  name: '@openworkproof/dsh-preflight-driver'",
      '',
    ]
  const bridgeArgs = [
    join(coreRoot, 'scripts', 'run_dsh_fixture_bridge.py'),
    '--at',
    coordinatorState.fixed_now,
  ]
  writeFileSync(
    overlay,
    overlayLines(python, bridgeArgs).join('\n'),
  )
  const runtimeProfile = run(
    'pnpm',
    ['exec', 'dsh', '--profile', 'headless', '--patch', overlay, '--dump-config'],
    { env: environment },
  )
  const hasPlugin = runtimeProfile.includes('@openworkproof/dsh-plugin')
  const hasDriver = runtimeProfile.includes('@openworkproof/dsh-preflight-driver')
  if (!hasPlugin || !hasDriver) {
    fail(
      `real DSH host profile is missing entries: plugin=${hasPlugin} driver=${hasDriver}`,
    )
  }
  const ackLossOverlay = join(temporaryHome, 'owp-ack-loss.patch.yml')
  const ackLossEnvironment = {
    ...environment,
    DSH_HOME: join(temporaryHome, 'ack-loss-dsh-home'),
  }
  run(
    'pnpm',
    ['exec', 'dsh', 'plugin', '--profile', 'headless', 'add', artifact],
    { env: ackLossEnvironment },
  )
  run(
    'pnpm',
    [
      'exec',
      'dsh',
      'plugin',
      '--profile',
      'headless',
      'add',
      join(pluginRoot, 'scripts', 'preflight-driver'),
    ],
    { env: ackLossEnvironment },
  )
  writeFileSync(
    ackLossOverlay,
    overlayLines(process.execPath, [
      join(pluginRoot, 'scripts', 'drop-first-action-response.mjs'),
      python,
      ...bridgeArgs,
    ]).join('\n'),
  )
  runExpectFailure(
    'pnpm',
    ['exec', 'dsh', '--profile', 'headless', '--patch', ackLossOverlay, 'owp preflight'],
    {
      env: {
        ...ackLossEnvironment,
        OWP_ACK_LOSS_MARKER: ackLossMarker,
        OWP_PREFLIGHT_ACK_LOSS_ATTEMPT: '1',
        OWP_CASE_DIRECTORY: caseRoot,
        OWP_PREFLIGHT_DRIVER: '1',
        OWP_PREFLIGHT_RESULT: patchResultPath,
        OWP_PREFLIGHT_EXPORT: exportRoot,
        OWP_PREFLIGHT_PHASE: 'patch',
        OWP_PREFLIGHT_SESSION_ID: 'dsh-e2e-patch',
      },
    },
  )
  if (!existsSync(ackLossMarker)) fail('commit acknowledgement loss was not injected')
  const observationDenyMarker = join(temporaryHome, 'observation-deny.marker')
  const observationFailResultPath = join(temporaryHome, 'host-observation-fail.json')
  const observationFailOverlay = join(temporaryHome, 'owp-observation-fail.patch.yml')
  const observationFailEnvironment = {
    ...environment,
    DSH_HOME: join(temporaryHome, 'observation-fail-dsh-home'),
  }
  run(
    'pnpm',
    ['exec', 'dsh', 'plugin', '--profile', 'headless', 'add', artifact],
    { env: observationFailEnvironment },
  )
  run(
    'pnpm',
    [
      'exec',
      'dsh',
      'plugin',
      '--profile',
      'headless',
      'add',
      join(pluginRoot, 'scripts', 'preflight-driver'),
    ],
    { env: observationFailEnvironment },
  )
  writeFileSync(
    observationFailOverlay,
    overlayLines(process.execPath, [
      join(pluginRoot, 'scripts', 'deny-observation-response.mjs'),
      python,
      ...bridgeArgs,
    ]).join('\n'),
  )
  run(
    'pnpm',
    [
      'exec',
      'dsh',
      '--profile',
      'headless',
      '--patch',
      observationFailOverlay,
      'owp preflight',
    ],
    {
      env: {
        ...observationFailEnvironment,
        OWP_OBSERVATION_DENY_MARKER: observationDenyMarker,
        OWP_CASE_DIRECTORY: caseRoot,
        OWP_PREFLIGHT_DRIVER: '1',
        OWP_PREFLIGHT_RESULT: observationFailResultPath,
        OWP_PREFLIGHT_EXPORT: exportRoot,
        OWP_PREFLIGHT_PHASE: 'observation-fail',
        OWP_PREFLIGHT_SESSION_ID: 'dsh-e2e-observation-fail',
      },
    },
  )
  if (!existsSync(observationDenyMarker)) fail('observation denial was not injected')
  const observationFailResult = JSON.parse(
    readFileSync(observationFailResultPath, 'utf8'),
  )
  if (observationFailResult.observation_failed_closed !== true) {
    fail('observation commit failure did not fail closed')
  }
  run(
    'pnpm',
    ['exec', 'dsh', '--profile', 'headless', '--patch', overlay, 'owp preflight'],
    {
      env: {
        ...environment,
        OWP_CASE_DIRECTORY: caseRoot,
        OWP_PREFLIGHT_DRIVER: '1',
        OWP_PREFLIGHT_RESULT: patchResultPath,
        OWP_PREFLIGHT_EXPORT: exportRoot,
        OWP_PREFLIGHT_PHASE: 'patch',
        OWP_PREFLIGHT_SESSION_ID: 'dsh-e2e-patch',
      },
    },
  )
  if (!existsSync(patchResultPath)) fail('real DSH host emitted no patch result')
  const patchResult = JSON.parse(readFileSync(patchResultPath, 'utf8'))
  for (const field of [
    'native_mutator_denied',
    'read_only_tools_observed',
    'action_committed',
    'observation_correlated',
  ]) {
    if (patchResult[field] !== true) fail(`real DSH host check failed: ${field}`)
  }
  writeFileSync(patchDone, '')
  await waitForFile(testsReady)
  run(
    'pnpm',
    ['exec', 'dsh', '--profile', 'headless', '--patch', overlay, 'owp preflight'],
    {
      env: {
        ...environment,
        OWP_CASE_DIRECTORY: caseRoot,
        OWP_PREFLIGHT_DRIVER: '1',
        OWP_PREFLIGHT_RESULT: testsResultPath,
        OWP_PREFLIGHT_EXPORT: exportRoot,
        OWP_PREFLIGHT_PHASE: 'tests',
        OWP_PREFLIGHT_SESSION_ID: 'dsh-e2e-tests',
        OWP_PATCH_RECEIPT_DIGEST: patchResult.patch_receipt_digest,
        OWP_TEST_PROFILE_DIGEST: coordinatorState.test_profile_digest,
      },
    },
  )
  if (!existsSync(testsResultPath)) fail('real DSH host emitted no test result')
  const testsResult = JSON.parse(readFileSync(testsResultPath, 'utf8'))
  for (const field of ['tests_committed', 'observation_correlated']) {
    if (testsResult[field] !== true) fail(`real DSH host check failed: ${field}`)
  }
  writeFileSync(testsDone, '')
  await coordinator.completed
  await waitForFile(coordinatorFinalized)
  run(
    'pnpm',
    ['exec', 'dsh', '--profile', 'headless', '--patch', overlay, 'owp preflight'],
    {
      env: {
        ...environment,
        OWP_CASE_DIRECTORY: caseRoot,
        OWP_PREFLIGHT_DRIVER: '1',
        OWP_PREFLIGHT_RESULT: verifyResultPath,
        OWP_PREFLIGHT_EXPORT: exportRoot,
        OWP_PREFLIGHT_PHASE: 'verify',
        OWP_PREFLIGHT_SESSION_ID: 'dsh-e2e-verify',
        OWP_PATCH_RECEIPT_DIGEST: patchResult.patch_receipt_digest,
      },
    },
  )
  if (!existsSync(verifyResultPath)) fail('real DSH host emitted no verify result')
  const verifyResult = JSON.parse(readFileSync(verifyResultPath, 'utf8'))
  const hostResult = {
    ...patchResult,
    ...testsResult,
    ...verifyResult,
    ...observationFailResult,
  }
  for (const field of [
    'native_mutator_denied',
    'read_only_tools_observed',
    'action_committed',
    'tests_committed',
    'observation_correlated',
    'observation_failed_closed',
    'verification_bound',
    'export_created',
  ]) {
    if (hostResult[field] !== true) fail(`real DSH host check failed: ${field}`)
  }
  run(python, ['-m', 'openworkproof.cli', 'dsh-delivery-verify', exportRoot], {
    cwd: coreRoot,
  })
  appendFileSync(join(exportRoot, 'manifest.json'), ' ')
  runExpectFailure(
    python,
    ['-m', 'openworkproof.cli', 'dsh-delivery-verify', exportRoot],
    { cwd: coreRoot },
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
  const manifest = {
    schema_version: 'openworkproof-dsh-preflight/0.1',
    status: 'PASS',
    boundary:
      'local release preflight; not external reproduction, adoption, or DeepSeek endorsement',
    core_revision: run('git', ['rev-parse', 'HEAD'], { cwd: coreRoot }),
    plugin_revision: run('git', ['rev-parse', 'HEAD'], { cwd: pluginRoot }),
    artifact: basename(artifact),
    artifact_sha256: digest,
    core_artifact: basename(coreArtifact),
    core_artifact_sha256: createHash('sha256')
      .update(readFileSync(coreArtifact))
      .digest('hex'),
    dsh_version: dshVersion,
    plugin_version: '0.1.0',
    openworkproof_version: owpVersion,
    node_version: nodeVersion,
    python_version: pythonVersion,
    command:
      'pnpm exec dsh --profile headless --patch <generated-owp-overlay> "owp preflight"',
    host_result_sha256: createHash('sha256')
      .update(JSON.stringify(hostResult))
      .digest('hex'),
    checks: [
      'packed_profile_loaded',
      'real_dsh_host_tool_call',
      'native_mutator_denied',
      'read_only_host_tools_observed',
      'authorized_owp_action',
      'commit_ack_loss_recovered',
      'observation_commit_failed_closed',
      'authorized_owp_test',
      'real_external_verifier_process',
      'observation_correlated',
      'bound_verification',
      'host_restart_before_verification',
      'clean_composed_export_verified_in_second_process',
      'offline_tamper_rejected',
    ],
  }
  const encodedManifest = `${JSON.stringify(manifest, null, 2)}\n`
  if (manifestPath !== undefined) {
    writeFileSync(manifestPath, encodedManifest)
    const written = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (
      written.schema_version !== 'openworkproof-dsh-preflight/0.1' ||
      written.status !== 'PASS' ||
      written.artifact_sha256 !== digest
    ) {
      fail('written preflight manifest did not verify')
    }
  }
  process.stdout.write(encodedManifest)
} finally {
  rmSync(temporaryHome, { recursive: true, force: true })
}
