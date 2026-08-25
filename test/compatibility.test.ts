import { describe, expect, it } from 'vitest'

import {
  createCompatibilityProbe,
  inject,
  requiredCompatibilitySymbols,
} from '../src/index.js'

describe('DeepSeek Harness compatibility', () => {
  it('requires async pre-execute, monotonic guard, result and durable events', () => {
    expect(createCompatibilityProbe()).toEqual({
      dshVersion: '0.1.1-rc.2',
      asyncPreExecute: true,
      monotonicGuard: true,
      liveResult: true,
      durableSessionEvent: true,
      commands: true,
    })
  })

  it('names every exact host seam used by the plugin', () => {
    expect(requiredCompatibilitySymbols()).toEqual([
      'tools.guard',
      'tools/pre-execute',
      'tools/result',
      'session/event',
      'commands.register',
    ])
    expect(inject).toEqual(['tools', 'commands'])
  })
})
