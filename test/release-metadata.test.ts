import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const readRepositoryFile = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

describe('public release metadata', () => {
  it('publishes a discoverable community plugin with a source-build hook', () => {
    const packageJson = JSON.parse(readRepositoryFile('package.json')) as {
      repository?: { type: string; url: string }
      homepage?: string
      bugs?: { url: string }
      keywords?: string[]
      scripts?: Record<string, string>
    }

    expect(packageJson.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/dengyier/openworkproof-dsh-plugin.git',
    })
    expect(packageJson.homepage).toBe(
      'https://github.com/dengyier/openworkproof-dsh-plugin#readme',
    )
    expect(packageJson.bugs?.url).toBe(
      'https://github.com/dengyier/openworkproof-dsh-plugin/issues',
    )
    expect(packageJson.keywords).toContain('dsh-plugin')
    expect(packageJson.scripts?.prepare).toBe('pnpm build')
  })

  it.each([
    ['README.md', 'community plugin', 'OpenWorkProof Core `1.4.0`'],
    ['README_zh.md', '社区插件', 'OpenWorkProof Core `1.4.0`'],
  ])('states the public compatibility and endorsement boundary in %s', (
    readmePath,
    communityLabel,
    coreVersion,
  ) => {
    const readme = readRepositoryFile(readmePath)

    expect(readme).toContain(communityLabel)
    expect(readme).toContain(coreVersion)
    expect(readme).toContain('@openworkproof/dsh-plugin')
    expect(readme).toContain('github:dengyier/openworkproof-dsh-plugin#v0.1.0')
    expect(readme).toContain('not_evidenced')
  })
})
