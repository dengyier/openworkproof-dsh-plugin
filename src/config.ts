export interface OwpPluginConfig {
  readonly enabled: boolean
  readonly mode: 'audit' | 'enforce'
  readonly language: 'en' | 'zh-CN'
  readonly bridgeCommand: string
  readonly bridgeArgs: readonly string[]
  readonly caseDirectory?: string
  readonly requestTimeoutMs: number
}

export type OwpPluginConfigInput = Partial<OwpPluginConfig>

export function resolvePluginConfig(
  input: OwpPluginConfigInput = {},
): OwpPluginConfig {
  const config: OwpPluginConfig = {
    enabled: input.enabled ?? true,
    mode: input.mode ?? 'audit',
    language: input.language ?? 'en',
    bridgeCommand: input.bridgeCommand ?? 'owp',
    bridgeArgs: input.bridgeArgs ?? ['dsh-bridge', '--stdio'],
    caseDirectory: input.caseDirectory,
    requestTimeoutMs: input.requestTimeoutMs ?? 5_000,
  }
  if (
    typeof config.enabled !== 'boolean' ||
    !['audit', 'enforce'].includes(config.mode) ||
    !['en', 'zh-CN'].includes(config.language) ||
    !config.bridgeCommand ||
    config.bridgeArgs.some((value) => !value) ||
    !Number.isSafeInteger(config.requestTimeoutMs) ||
    config.requestTimeoutMs < 100 ||
    config.requestTimeoutMs > 30_000
    || (config.caseDirectory !== undefined && !config.caseDirectory.trim())
  ) {
    throw new Error('OWP_PLUGIN_CONFIG_INVALID')
  }
  if (config.enabled && !config.caseDirectory) {
    throw new Error('OWP_CASE_DIRECTORY_REQUIRED')
  }
  return config
}
