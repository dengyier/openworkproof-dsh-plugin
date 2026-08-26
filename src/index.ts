import type { Context } from '@deepseek-ai/cordis'

import { BridgeClient } from './bridge-client.js'
import { COMPATIBILITY } from './compatibility.js'
import { createOwpCommands } from './commands.js'
import { resolvePluginConfig } from './config.js'
import { EvidenceCorrelator } from './evidence.js'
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

function caseIdFromResponse(value: unknown): string {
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
    !/^[0-9a-f]{64}$/u.test(value.payload.result_digest)
  ) {
    throw new Error('OWP_CASE_OPEN_FAILED')
  }
  return value.payload.result_digest
}

export async function apply(
  ctx: Context,
  input: import('./config.js').OwpPluginConfigInput = {},
): Promise<() => Promise<void>> {
  const config = resolvePluginConfig(input)
  if (!config.enabled) return async () => undefined
  const caseDirectory = config.caseDirectory
  if (caseDirectory === undefined) throw new Error('OWP_CASE_DIRECTORY_REQUIRED')
  const bridge = await BridgeClient.start(config)
  const disposers: Array<() => unknown> = []
  let correlator: EvidenceCorrelator | undefined
  let verifiedPatch:
    | { readonly receiptDigest: string; readonly verificationDigest: string }
    | undefined
  try {
    const response = await bridge.call('case_open', {
      case_manifest_path: caseDirectory,
    })
      const caseId = caseIdFromResponse(response)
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
      for (const definition of createOwpTools(bridge, policy, caseId)) {
        disposers.push(ctx.tools.register(definition))
      }
      for (const definition of createOwpCommands(bridge, {
        caseId,
        caseDirectory,
        language: config.language,
        patchReceiptDigest: () =>
          correlator?.latestReceiptFor('owp_apply_patch'),
        recordVerification: (verificationDigest) => {
          const receiptDigest = correlator?.latestReceiptFor('owp_apply_patch')
          if (receiptDigest !== undefined) {
            verifiedPatch = { receiptDigest, verificationDigest }
          }
        },
        state: () => {
          const latest = correlator?.latestResult()
          if (latest === undefined) return { status: 'UNKNOWN', gapCodes: [] }
          const patchReceipt = correlator?.latestReceiptFor('owp_apply_patch')
          const verificationDigest =
            patchReceipt !== undefined &&
            verifiedPatch?.receiptDigest === patchReceipt
              ? verifiedPatch.verificationDigest
              : undefined
          return {
            status:
              verificationDigest === undefined ? latest.status : 'VERIFIED',
            gapCodes: latest.gapCodes,
            ...(latest.observationDigest === undefined
              ? {}
              : { observationDigest: latest.observationDigest }),
            ...(latest.receiptDigest === undefined
              ? {}
              : { receiptDigest: latest.receiptDigest }),
            ...(verificationDigest === undefined
              ? {}
              : { verificationDigest }),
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
