import { readFile } from 'node:fs/promises'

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
    expect(source).toContain("'offline_tamper_rejected'")
    expect(source).toContain("schema_version: 'openworkproof-dsh-preflight/0.1'")
    expect(source).toContain('core_revision:')
    expect(source).toContain('plugin_revision:')
    expect(source).toContain('written preflight manifest did not verify')
  })
})
