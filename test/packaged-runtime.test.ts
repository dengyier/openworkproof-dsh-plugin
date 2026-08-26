import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

const projectRoot = resolve(import.meta.dirname, '..')

describe('packed plugin runtime', () => {
  it('imports from a clean DSH profile without unresolved host modules', async () => {
    execFileSync('pnpm', ['build'], { cwd: projectRoot, stdio: 'pipe' })
    const packDirectory = mkdtempSync(join(tmpdir(), 'owp-pack-'))
    const packOutput = execFileSync(
      'pnpm',
      ['pack', '--pack-destination', packDirectory],
      { cwd: projectRoot, encoding: 'utf8' },
    ).trim()
    const artifact = packOutput.split('\n').at(-1)
    if (artifact === undefined || !artifact.endsWith('.tgz')) {
      throw new Error('packed artifact path was not emitted')
    }
    const dshHome = mkdtempSync(join(tmpdir(), 'owp-dsh-home-'))
    execFileSync(
      'pnpm',
      ['exec', 'dsh', 'plugin', '--profile', 'owp-pack-test', 'add', artifact],
      {
        cwd: projectRoot,
        env: { ...process.env, DSH_HOME: dshHome },
        stdio: 'pipe',
      },
    )
    const entry = join(
      dshHome,
      'profiles',
      'owp-pack-test',
      'node_modules',
      '@openworkproof',
      'dsh-plugin',
      'lib',
      'index.js',
    )

    const plugin = await import(pathToFileURL(entry).href)
    expect(plugin.COMPATIBILITY).toMatchObject({
      openworkproofVersion: '1.4.0',
      hostVersion: '0.1.1-rc.2',
    })
  }, 20_000)
})
