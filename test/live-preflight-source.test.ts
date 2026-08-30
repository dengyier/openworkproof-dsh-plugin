import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

describe('packed live preflight', () => {
  it('uses the real DSH host instead of direct policy or fake bridge seams', async () => {
    const source = await readFile(
      new URL('../scripts/live-preflight.mjs', import.meta.url),
      'utf8',
    )

    expect(source).not.toContain('new OwpPolicy')
    expect(source).not.toContain('createOwpTools')
    expect(source).not.toContain('const bridge = {')
    expect(source).toContain("'real_dsh_host_tool_call'")
    expect(source).toContain("'bound_verification'")
    expect(source).toContain("'commit_ack_loss_recovered'")
    expect(source).toContain("'observation_commit_failed_closed'")
    expect(source).toContain("'offline_tamper_rejected'")
    expect(source).toContain('deny-observation-response.mjs')
    expect(source).toContain("schema_version: 'openworkproof-dsh-preflight/0.1'")
    expect(source).toContain('core_revision:')
    expect(source).toContain('plugin_revision:')
    expect(source).toContain('core_artifact_sha256:')
    expect(source).toContain('artifact: basename(artifact)')
    expect(source).toContain('core_artifact: basename(coreArtifact)')
    expect(source).toContain("['-m', 'venv'")
    expect(source).toContain("['-m', 'pip', 'install', coreArtifact]")
    expect(source).toContain('written preflight manifest did not verify')
    expect(source).toContain('drop-first-action-response.mjs')
    expect(source).toContain('OWP_CORE_ROOT is required')
    expect(source).not.toContain('/Users/molin')

    const bridgeTest = await readFile(
      new URL('./real-bridge.test.ts', import.meta.url),
      'utf8',
    )
    expect(bridgeTest).not.toContain('/Users/molin')
  })

  it('covers every native mutator and the observation failure injection', async () => {
    const driver = await readFile(
      new URL('../scripts/preflight-driver/index.js', import.meta.url),
      'utf8',
    )

    for (const mutator of [
      'write',
      'edit',
      'bash',
      'pwsh',
      'str_replace_editor',
      'cordis_define',
      'cordis_run',
      'cordis_stop',
      'cordis_undefine',
    ]) {
      expect(driver).toContain(`'${mutator}'`)
    }
    expect(driver).toContain('observation-fail')
    expect(driver).toContain('OBSERVATION_COMMIT_FAILED')
  })

  it('executes the pinned host read-only tool surface before protected actions', async () => {
    const driver = await readFile(
      new URL('../scripts/preflight-driver/index.js', import.meta.url),
      'utf8',
    )
    const source = await readFile(
      new URL('../scripts/live-preflight.mjs', import.meta.url),
      'utf8',
    )

    for (const tool of ['read', 'glob', 'grep', 'web_search']) {
      expect(driver).toContain(`'${tool}'`)
    }
    expect(driver).toContain('read_only_tools_observed')
    expect(source).toContain("'read_only_tools_observed'")
  })

  it('requires an exact OpenWorkProof wheel beside the plugin tarball', () => {
    const directory = mkdtempSync(join(tmpdir(), 'owp-preflight-input-'))
    const pluginArtifact = join(directory, 'plugin.tgz')
    writeFileSync(pluginArtifact, '')

    expect(() =>
      execFileSync('node', ['scripts/live-preflight.mjs', pluginArtifact], {
        encoding: 'utf8',
      }),
    ).toThrow(/packed OpenWorkProof wheel is required/)
  })

  it('requires an explicit Core source checkout for live fixtures', () => {
    const directory = mkdtempSync(join(tmpdir(), 'owp-preflight-core-root-'))
    const pluginArtifact = join(directory, 'plugin.tgz')
    const coreArtifact = join(directory, 'core.whl')
    writeFileSync(pluginArtifact, '')
    writeFileSync(coreArtifact, '')

    expect(() =>
      execFileSync(
        'node',
        ['scripts/live-preflight.mjs', pluginArtifact, coreArtifact],
        {
          encoding: 'utf8',
          env: { ...process.env, OWP_CORE_ROOT: '' },
        },
      ),
    ).toThrow(/OWP_CORE_ROOT is required/)
  })
})
