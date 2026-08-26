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
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const EXPECTED_DSH_VERSION = '0.1.1-rc.2'
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const artifact = resolve(process.argv[2] ?? '')
const manifestPath = process.argv[3] ? resolve(process.argv[3]) : undefined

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

if (!artifact || !existsSync(artifact)) fail('packed plugin artifact is required')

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

  const defaultCoreRoot = resolve(
    pluginRoot,
    '../openWorkProof/.worktrees/deepseek-harness-plugin-v01',
  )
  const coreRoot = resolve(process.env.OWP_CORE_ROOT ?? defaultCoreRoot)
  const python = join(coreRoot, '.venv', 'bin', 'python')
  if (!existsSync(python)) fail('OWP core virtual environment is unavailable')
  const caseRoot = join(temporaryHome, 'case')
  const exportRoot = join(temporaryHome, 'delivery')
  const resultPath = join(temporaryHome, 'host-result.json')
  run(
    python,
    ['-m', 'pytest', '-q', 'tests/test_dsh_live_case_v01.py'],
    {
      cwd: coreRoot,
      capture: false,
      env: { ...environment, OWP_DSH_LIVE_CASE_ROOT: caseRoot },
    },
  )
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
  writeFileSync(
    overlay,
    [
      '- id: openworkproof-dsh',
      "  name: '@openworkproof/dsh-plugin'",
      '  config:',
      '    mode: enforce',
      '    language: en',
      `    bridgeCommand: ${JSON.stringify(python)}`,
      '    bridgeArgs: [-m, openworkproof.cli, dsh-bridge, --stdio]',
      `    caseDirectory: ${JSON.stringify(caseRoot)}`,
      '    requestTimeoutMs: 5000',
      '- id: openworkproof-preflight-driver',
      "  name: '@openworkproof/dsh-preflight-driver'",
      '',
    ].join('\n'),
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
  run(
    'pnpm',
    ['exec', 'dsh', '--profile', 'headless', '--patch', overlay, 'owp preflight'],
    {
      env: {
        ...environment,
        OWP_CASE_DIRECTORY: caseRoot,
        OWP_PREFLIGHT_DRIVER: '1',
        OWP_PREFLIGHT_RESULT: resultPath,
        OWP_PREFLIGHT_EXPORT: exportRoot,
      },
    },
  )
  if (!existsSync(resultPath)) fail('real DSH host emitted no preflight result')
  const hostResult = JSON.parse(readFileSync(resultPath, 'utf8'))
  for (const field of [
    'native_mutator_denied',
    'action_committed',
    'observation_correlated',
    'verification_bound',
    'export_created',
  ]) {
    if (hostResult[field] !== true) fail(`real DSH host check failed: ${field}`)
  }
  run(python, ['-m', 'openworkproof.cli', 'audit-replay', exportRoot], {
    cwd: coreRoot,
  })
  appendFileSync(join(exportRoot, 'manifest.json'), ' ')
  runExpectFailure(
    python,
    ['-m', 'openworkproof.cli', 'audit-replay', exportRoot],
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
    artifact,
    artifact_sha256: digest,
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
      'authorized_owp_action',
      'observation_correlated',
      'bound_verification',
      'clean_export_replayed_in_second_process',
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
