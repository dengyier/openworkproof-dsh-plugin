import type { Context } from '@deepseek-ai/cordis'

import { BridgeClient } from './bridge-client.js'
import { COMPATIBILITY } from './compatibility.js'
import { createOwpCommands } from './commands.js'
import type { OwpVerificationRecord } from './commands.js'
import { resolvePluginConfig } from './config.js'
import { EvidenceCorrelator } from './evidence.js'
import { checkHostCompatibility, detectHostVersion } from './host-version.js'
import { OwpPolicy, parseAuthorizationResponse } from './policy.js'
import { createOwpTools } from './tools.js'

export { requiredCompatibilitySymbols } from './compatibility.js'
export { COMPATIBILITY } from './compatibility.js'
export type { CompatibilityTypeProof } from './compatibility.js'
export { BridgeClient } from './bridge-client.js'
export { resolvePluginConfig } from './config.js'
export type { OwpPluginConfig, OwpPluginConfigInput } from './config.js'
export { OwpPolicy } from './policy.js'
export { createOwpTools } from './tools.js'
export { EvidenceCorrelator } from './evidence.js'
export { createOwpCommands } from './commands.js'
export {
  SUPPORTED_HOST_VERSIONS,
  checkHostCompatibility,
  detectHostVersion,
} from './host-version.js'
export type { HostCompatibility } from './host-version.js'

export const inject = ['tools', 'commands'] as const

export function createCompatibilityProbe() {
  return {
    dshVersion: COMPATIBILITY.hostVersion,
    asyncPreExecute: true,
    monotonicGuard: true,
    liveResult: true,
    durableSessionEvent: true,
    commands: true,
  } as const
}

export function caseFromResponse(value: unknown): {
  readonly caseId: string
  readonly mode: 'audit' | 'enforce'
} {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('message_type' in value) ||
    value.message_type !== 'case_status' ||
    !('payload' in value) ||
    value.payload === null ||
    typeof value.payload !== 'object' ||
    Array.isArray(value.payload) ||
    !('status' in value.payload) ||
    value.payload.status !== 'ok' ||
    !('result_digest' in value.payload) ||
    typeof value.payload.result_digest !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(value.payload.result_digest) ||
    !('case_mode' in value.payload) ||
    (value.payload.case_mode !== 'audit' && value.payload.case_mode !== 'enforce')
  ) {
    throw new Error('OWP_CASE_OPEN_FAILED')
  }
  return {
    caseId: value.payload.result_digest,
    mode: value.payload.case_mode,
  }
}

export function toolsEnabledForMode(mode: 'audit' | 'enforce'): boolean {
  return mode === 'enforce'
}

export async function apply(
  ctx: Context,
  input: import('./config.js').OwpPluginConfigInput = {},
): Promise<() => Promise<void>> {
  const config = resolvePluginConfig(input)
  if (!config.enabled) return async () => undefined
  const caseDirectory = config.caseDirectory
  if (caseDirectory === undefined) throw new Error('OWP_CASE_DIRECTORY_REQUIRED')
  const hostVersion = detectHostVersion()
  const hostCompatibility = checkHostCompatibility(hostVersion)
  if (config.mode === 'enforce' && !hostCompatibility.compatible) {
    throw new Error('OWP_HOST_VERSION_INCOMPATIBLE')
  }
  const bridge = await BridgeClient.start(config, hostVersion)
  const disposers: Array<() => unknown> = []
  let correlator: EvidenceCorrelator | undefined
  let verifiedPatch:
    | { readonly receiptDigest: string; readonly verification: OwpVerificationRecord }
    | undefined
  try {
    const response = await bridge.call('case_open', {
      case_manifest_path: caseDirectory,
    })
      const openedCase = caseFromResponse(response)
      if (openedCase.mode !== config.mode) throw new Error('OWP_CASE_MODE_MISMATCH')
      const caseId = openedCase.caseId
      const policy = new OwpPolicy({
        mode: config.mode,
        caseId,
        sessionId: bridge.sessionIdentifier,
        authorize: async (request) =>
          parseAuthorizationResponse(
            await bridge.call('authorization_check', request),
          ),
      })
      correlator = new EvidenceCorrelator({
        bridge,
        caseId,
        sessionId: bridge.sessionIdentifier,
        hostVersion: hostVersion ?? 'unknown',
        hostIncompatible: !hostCompatibility.compatible,
      })
      disposers.push(
        ctx.on('tools/pre-execute', async (exec, next) =>
          await policy.preExecute(exec, next),
        ),
      )
      disposers.push(ctx.tools.guard((exec) => policy.guard(exec)))
      disposers.push(
        ctx.on('tools/result', (exec, result) => {
          correlator?.observeLive(exec, result)
        }),
      )
      disposers.push(
        ctx.on('session/event', (session, event) => {
          correlator?.observeDurable(session, event)
        }),
      )
      if (toolsEnabledForMode(config.mode)) {
        for (const definition of createOwpTools(bridge, policy, caseId)) {
          disposers.push(ctx.tools.register(definition))
        }
      }
      for (const definition of createOwpCommands(bridge, {
        caseId,
        caseDirectory,
        language: config.language,
        patchReceiptDigest: () =>
          correlator?.latestReceiptFor('owp_apply_patch'),
        recordVerification: (verification, receiptDigest) => {
          verifiedPatch = { receiptDigest, verification }
        },
        state: () => {
          const latest = correlator?.latestResult()
          const patchReceipt =
            correlator?.latestReceiptFor('owp_apply_patch') ??
            verifiedPatch?.receiptDigest
          const verification =
            patchReceipt !== undefined &&
            verifiedPatch?.receiptDigest === patchReceipt
              ? verifiedPatch.verification
              : undefined
          return {
            status:
              verification === undefined
                ? (latest?.status ?? 'UNKNOWN')
                : verification.status,
            gapCodes: latest?.gapCodes ?? [],
            ...(latest?.observationDigest === undefined
              ? {}
              : { observationDigest: latest.observationDigest }),
            ...(latest?.receiptDigest === undefined
              ? {}
              : { receiptDigest: latest.receiptDigest }),
            ...(verification?.digest === undefined
              ? {}
              : { verificationDigest: verification.digest }),
          }
        },
      })) {
        disposers.push(ctx.commands.register(definition))
      }
  } catch (error) {
    await bridge.close()
    throw error
  }
  return async () => {
    for (const dispose of disposers.reverse()) dispose()
    await correlator?.drain()
    await bridge.close()
  }
}
