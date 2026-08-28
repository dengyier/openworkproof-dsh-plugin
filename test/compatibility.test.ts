import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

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

  it('keeps host API packages build-only to avoid split runtime instances', () => {
    const packageJson = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../package.json', import.meta.url)),
        'utf8',
      ),
    ) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }

    expect(packageJson.dependencies).toBeUndefined()
    expect(packageJson.devDependencies).toMatchObject({
      '@deepseek-ai/dsh-commands': '0.1.1-rc.2',
      '@deepseek-ai/dsh-session': '0.1.1-rc.2',
      '@deepseek-ai/dsh-tools': '0.1.1-rc.2',
    })
    const installedHost = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL('../node_modules/@deepseek-ai/dsh/package.json', import.meta.url),
        ),
        'utf8',
      ),
    ) as { version: string }
    expect(installedHost.version).toBe('0.1.1-rc.2')
  })
})
