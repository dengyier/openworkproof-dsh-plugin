import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'

import { apply } from '../src/index.js'

describe('plugin activation', () => {
  it('ships an explicitly disabled unconfigured base profile', async () => {
    const patchPath = fileURLToPath(
      new URL('../cordis.patch.yml', import.meta.url),
    )
    const patch = await readFile(patchPath, 'utf8')

    expect(patch).toContain('enabled: false')
    expect(patch).not.toContain('caseDirectory:')
  })

  it('does not start the bridge when the profile is disabled', async () => {
    const dispose = await apply({} as Context, { enabled: false })

    await expect(dispose()).resolves.toBeUndefined()
  })
})
