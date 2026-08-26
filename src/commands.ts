import { resolve } from 'node:path'

import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'

import type { OwpPluginConfig } from './config.js'
import type { EvidenceGapCode } from './evidence.js'
import type { BridgeCaller } from './tools.js'

export interface OwpCommandState {
  readonly status: 'UNKNOWN' | 'CORRELATED' | 'VERIFIED' | 'REFUTED'
  readonly gapCodes: readonly EvidenceGapCode[]
  readonly observationDigest?: string
  readonly receiptDigest?: string
  readonly verificationDigest?: string
}

export interface OwpCommandOptions {
  readonly caseId: string
  readonly caseDirectory: string
  readonly language: OwpPluginConfig['language']
  readonly state: () => OwpCommandState
  readonly patchReceiptDigest?: () => string | undefined
  readonly recordVerification?: (digest: string) => void
}

function statusLine(state: OwpCommandState, language: 'en' | 'zh-CN'): string {
  if (language === 'zh-CN') {
    if (state.status === 'VERIFIED') return 'VERIFIED — 等待人工验收'
    if (state.status === 'REFUTED') return 'REFUTED — 已阻止人工验收'
    if (state.status === 'CORRELATED') return 'CORRELATED — 等待独立验证'
    return 'UNKNOWN — 证据不完整'
  }
  if (state.status === 'VERIFIED') {
    return 'VERIFIED — AWAITING HUMAN ACCEPTANCE'
  }
  if (state.status === 'REFUTED') return 'REFUTED — HUMAN ACCEPTANCE BLOCKED'
  if (state.status === 'CORRELATED') {
    return 'CORRELATED — INDEPENDENT VERIFICATION PENDING'
  }
  return 'UNKNOWN — EVIDENCE INCOMPLETE'
}

function evidenceText(state: OwpCommandState, language: 'en' | 'zh-CN'): string {
  const gaps = state.gapCodes.length === 0 ? 'none' : state.gapCodes.join(', ')
  const observation = state.observationDigest ?? 'not_evidenced'
  const receipt = state.receiptDigest ?? 'not_evidenced'
  const verification = state.verificationDigest ?? 'not_evidenced'
  if (language === 'zh-CN') {
    return [
      statusLine(state, language),
      `证据缺口: ${gaps}`,
      `ObservationRecord: ${observation}`,
      `ActionReceipt: ${receipt}`,
      `VerificationDecision: ${verification}`,
    ].join('\n')
  }
  return [
    statusLine(state, language),
    `Evidence gaps: ${gaps}`,
    `ObservationRecord: ${observation}`,
    `ActionReceipt: ${receipt}`,
    `VerificationDecision: ${verification}`,
  ].join('\n')
}

function parseExportResponse(value: unknown): string | undefined {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('message_type' in value) ||
    value.message_type !== 'export_result' ||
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
    return undefined
  }
  return value.payload.result_digest
}

function parseVerifyResponse(value: unknown): {
  readonly status: 'ok' | 'denied' | 'unknown' | 'error'
  readonly digest?: string
  readonly reason?: string
} | undefined {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('message_type' in value) ||
    value.message_type !== 'verify_result' ||
    !('payload' in value) ||
    value.payload === null ||
    typeof value.payload !== 'object' ||
    Array.isArray(value.payload) ||
    !('status' in value.payload) ||
    !['ok', 'denied', 'unknown', 'error'].includes(String(value.payload.status))
  ) {
    return undefined
  }
  const digest =
    'result_digest' in value.payload &&
    typeof value.payload.result_digest === 'string' &&
    /^[0-9a-f]{64}$/u.test(value.payload.result_digest)
      ? value.payload.result_digest
      : undefined
  const reason =
    'reason_code' in value.payload &&
    typeof value.payload.reason_code === 'string'
      ? value.payload.reason_code
      : undefined
  if (value.payload.status === 'ok' && digest === undefined) return undefined
  if (value.payload.status !== 'ok' && reason === undefined) return undefined
  return {
    status: value.payload.status as 'ok' | 'denied' | 'unknown' | 'error',
    ...(digest === undefined ? {} : { digest }),
    ...(reason === undefined ? {} : { reason }),
  }
}

export function createOwpCommands(
  bridge: BridgeCaller,
  options: OwpCommandOptions,
): CommandDefinition[] {
  const status: CommandDefinition = {
    name: 'owp-status',
    description:
      options.language === 'zh-CN'
        ? '查看 OpenWorkProof 当前验证与人工验收边界'
        : 'Show current OpenWorkProof verification and human-acceptance boundary',
    handler: () => ({
      kind: 'success',
      text: statusLine(options.state(), options.language),
    }),
  }
  const evidence: CommandDefinition = {
    name: 'owp-evidence',
    description:
      options.language === 'zh-CN'
        ? '查看证据覆盖、摘要与明确缺口'
        : 'Show evidence coverage, digests, and explicit gaps',
    handler: () => ({
      kind: 'success',
      text: evidenceText(options.state(), options.language),
    }),
  }
  const verify: CommandDefinition = {
    name: 'owp-verify',
    description:
      options.language === 'zh-CN'
        ? '由 OpenWorkProof 独立回读并验证最新补丁交付'
        : 'Independently read back and verify the latest patch delivery',
    async handler(): Promise<CommandResult> {
      const receiptDigest = options.patchReceiptDigest?.()
      if (receiptDigest === undefined) {
        return {
          kind: 'error',
          text:
            options.language === 'zh-CN'
              ? 'OWP_VERIFY_RECEIPT_REQUIRED：尚无因果完整的补丁回执。'
              : 'OWP_VERIFY_RECEIPT_REQUIRED: no causally complete patch receipt is available.',
        }
      }
      const response = parseVerifyResponse(
        await bridge.call('verify_request', {
          case_id: options.caseId,
          action_receipt_digest: receiptDigest,
        }),
      )
      if (response?.status !== 'ok' || response.digest === undefined) {
        const reason = response?.reason ?? 'OWP_VERIFY_FAILED'
        return {
          kind: 'error',
          text:
            options.language === 'zh-CN'
              ? `${reason}：独立验证未形成 VERIFIED 结论。`
              : `${reason}: independent verification did not reach VERIFIED.`,
        }
      }
      options.recordVerification?.(response.digest)
      return {
        kind: 'success',
        text:
          options.language === 'zh-CN'
            ? `VERIFIED — 等待人工验收\nVerificationDecision: ${response.digest}`
            : `VERIFIED — AWAITING HUMAN ACCEPTANCE\nVerificationDecision: ${response.digest}`,
      }
    },
  }
  const exportCommand: CommandDefinition = {
    name: 'owp-export',
    description:
      options.language === 'zh-CN'
        ? '导出可离线复核的交付证据包'
        : 'Export an offline-verifiable delivery evidence bundle',
    input: {
      hint:
        options.language === 'zh-CN'
          ? '可选：绝对输出目录'
          : 'optional absolute output directory',
    },
    async handler(invocation): Promise<CommandResult> {
      const supplied = invocation.rawInput.trim()
      const destination = supplied || `${options.caseDirectory}.delivery`
      if (
        !destination.startsWith('/') ||
        destination.includes('\0') ||
        Buffer.byteLength(destination, 'utf8') > 4096
      ) {
        return {
          kind: 'error',
          text:
            options.language === 'zh-CN'
              ? 'OWP_EXPORT_DESTINATION_INVALID：输出目录必须是绝对路径。'
              : 'OWP_EXPORT_DESTINATION_INVALID: destination must be absolute.',
        }
      }
      const normalized = resolve(destination)
      const response = await bridge.call('export_request', {
        case_id: options.caseId,
        destination: normalized,
      })
      const digest = parseExportResponse(response)
      if (digest === undefined) {
        return {
          kind: 'error',
          text:
            options.language === 'zh-CN'
              ? 'OWP_EXPORT_FAILED：bridge 未返回可验证导出摘要。'
              : 'OWP_EXPORT_FAILED: bridge returned no verifiable export digest.',
        }
      }
      const verify = `owp audit-replay ${JSON.stringify(normalized)}`
      return {
        kind: 'success',
        text:
          options.language === 'zh-CN'
            ? `导出目录: ${normalized}\n导出摘要: ${digest}\n离线复核: ${verify}\n验收仍需由外部 Acceptor 单独完成。`
            : `Export path: ${normalized}\nExport digest: ${digest}\nOffline verification: ${verify}\nAcceptance still requires a separate external Acceptor.`,
      }
    },
  }
  return [status, evidence, verify, exportCommand]
}
