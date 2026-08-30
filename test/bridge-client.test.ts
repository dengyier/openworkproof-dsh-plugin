import { fileURLToPath } from 'node:url'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BridgeClient } from '../src/bridge-client.js'
import { resolvePluginConfig } from '../src/config.js'

const fixture = fileURLToPath(
  new URL('./fixtures/fake-bridge.mjs', import.meta.url),
)
const clients: BridgeClient[] = []

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => client.close()))
})

function config(mode = 'normal') {
  return resolvePluginConfig({
    mode: 'audit',
    caseDirectory: '/private/case',
    bridgeCommand: process.execPath,
    bridgeArgs: [fixture, mode],
    requestTimeoutMs: 500,
  })
}

describe('BridgeClient', () => {
  it('negotiates exact versions before any case request', async () => {
    const client = await BridgeClient.start(config())
    clients.push(client)

    expect(client.ready).toEqual({
      bridgeVersion: '0.1.0',
      openworkproofVersion: '1.4.0',
      hostVersion: '0.1.1-rc.2',
    })
  })

  it.each(['malformed', 'wrong-version', 'timeout'])(
    'fails closed on %s bridge startup',
    async (mode) => {
      await expect(BridgeClient.start(config(mode))).rejects.toThrow(
        'OWP_BRIDGE_',
      )
    },
  )

  it('fails closed before buffering an oversized unterminated bridge line', async () => {
    await expect(BridgeClient.start(config('oversized-no-newline'))).rejects.toThrow(
      'OWP_BRIDGE_LINE_TOO_LARGE',
    )
  })

  it.each(['audit', 'enforce'] as const)(
    'requires an explicit case directory in active %s mode',
    (mode) => {
      expect(() => resolvePluginConfig({ mode })).toThrow(
        'OWP_CASE_DIRECTORY_REQUIRED',
      )
    },
  )

  it('permits an explicitly disabled unconfigured base profile', () => {
    expect(resolvePluginConfig({ enabled: false })).toMatchObject({
      enabled: false,
      mode: 'audit',
      caseDirectory: undefined,
    })
  })

  it('rejects unknown runtime mode and language values from profile YAML', () => {
    expect(() =>
      resolvePluginConfig({ mode: 'observe' } as never),
    ).toThrow('OWP_PLUGIN_CONFIG_INVALID')
    expect(() =>
      resolvePluginConfig({ language: 'fr' } as never),
    ).toThrow('OWP_PLUGIN_CONFIG_INVALID')
  })

  it('does not replay a consequential action after an indeterminate timeout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'owp-dsh-client-'))
    const marker = join(directory, 'calls.log')
    const client = await BridgeClient.start(
      resolvePluginConfig({
        mode: 'audit',
        caseDirectory: '/private/case',
        bridgeCommand: process.execPath,
        bridgeArgs: [fixture, 'action-timeout', marker],
        requestTimeoutMs: 500,
      }),
    )
    clients.push(client)
    try {
      await expect(
        client.call('action_execute', { consequential: true }),
      ).rejects.toThrow('OWP_BRIDGE_TIMEOUT')
      expect(await readFile(marker, 'utf8')).toBe('action_execute\n')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
