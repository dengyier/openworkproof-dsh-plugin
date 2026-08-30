import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  SUPPORTED_HOST_VERSIONS,
  checkHostCompatibility,
  detectHostVersion,
} from '../src/host-version.js'

describe('DeepSeek Harness host version compatibility', () => {
  it('declares the exact supported host version matrix', () => {
    expect(SUPPORTED_HOST_VERSIONS).toEqual(['0.1.1-rc.2'])
  })

  it('accepts the supported rc.2 host version', () => {
    expect(checkHostCompatibility('0.1.1-rc.2')).toEqual({
      compatible: true,
      version: '0.1.1-rc.2',
    })
  })

  it('rejects an unsupported rc.6 host version', () => {
    expect(checkHostCompatibility('0.1.0-rc.6')).toEqual({
      compatible: false,
      version: '0.1.0-rc.6',
      reason: 'HOST_VERSION_UNSUPPORTED',
    })
  })

  it('rejects an unavailable host version', () => {
    expect(checkHostCompatibility(undefined)).toEqual({
      compatible: false,
      reason: 'HOST_VERSION_UNAVAILABLE',
    })
  })

  it('detects the installed host version rather than a hardcoded constant', () => {
    expect(detectHostVersion()).toBe('0.1.1-rc.2')
  })

  it('detects the package behind a symlinked dsh executable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'owp-dsh-host-version-'))
    const packageRoot = join(
      root,
      'lib',
      'node_modules',
      '@deepseek-ai',
      'dsh',
    )
    const executable = join(packageRoot, 'lib', 'bin.js')
    const symlinkedExecutable = join(root, 'bin', 'dsh')
    const originalArgv1 = process.argv[1]
    try {
      await mkdir(join(packageRoot, 'lib'), { recursive: true })
      await mkdir(join(root, 'bin'), { recursive: true })
      await writeFile(
        join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9' }),
      )
      await writeFile(executable, '')
      await symlink(executable, symlinkedExecutable)
      process.argv[1] = symlinkedExecutable

      expect(detectHostVersion()).toBe('9.9.9')
    } finally {
      process.argv[1] = originalArgv1
      await rm(root, { recursive: true, force: true })
    }
  })
})
