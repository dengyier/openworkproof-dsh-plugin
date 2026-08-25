import { fileURLToPath } from 'node:url'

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
      openworkproofVersion: '1.3.0',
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

  it('requires an explicit case directory in enforce mode', () => {
    expect(() => resolvePluginConfig({ mode: 'enforce' })).toThrow(
      'OWP_CASE_DIRECTORY_REQUIRED',
    )
  })

  it('rejects unknown runtime mode and language values from profile YAML', () => {
    expect(() =>
      resolvePluginConfig({ mode: 'observe' } as never),
    ).toThrow('OWP_PLUGIN_CONFIG_INVALID')
    expect(() =>
      resolvePluginConfig({ language: 'fr' } as never),
    ).toThrow('OWP_PLUGIN_CONFIG_INVALID')
  })
})
