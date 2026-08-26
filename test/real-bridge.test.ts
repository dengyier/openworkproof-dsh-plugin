import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { BridgeClient } from '../src/bridge-client.js'
import { resolvePluginConfig } from '../src/config.js'

const coreRoot = resolve(
  process.env.OWP_CORE_ROOT ??
    '/Users/molin/Project/openWorkProof/.worktrees/deepseek-harness-plugin-v01',
)

describe('real OpenWorkProof bridge compatibility', () => {
  it('negotiates the exact packaged compatibility tuple', async () => {
    const client = await BridgeClient.start(
      resolvePluginConfig({
        mode: 'audit',
        caseDirectory: '/private/not-opened-by-handshake-test',
        bridgeCommand: resolve(coreRoot, '.venv/bin/owp'),
        bridgeArgs: ['dsh-bridge', '--stdio'],
        requestTimeoutMs: 5_000,
      }),
    )

    try {
      expect(client.ready).toEqual({
        bridgeVersion: '0.1.0',
        openworkproofVersion: '1.4.0',
        hostVersion: '0.1.1-rc.2',
      })
    } finally {
      await client.close()
    }
  })
})
