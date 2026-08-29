import { createHash, randomUUID } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

import type { OwpPluginConfig } from './config.js'
import { COMPATIBILITY } from './compatibility.js'
import { detectHostVersion } from './host-version.js'

const MAX_LINE_BYTES = 1_048_576
const EXPECTED = COMPATIBILITY

export interface BridgeReady {
  readonly bridgeVersion: typeof EXPECTED.bridgeVersion
  readonly openworkproofVersion: typeof EXPECTED.openworkproofVersion
  readonly hostVersion: string
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timeout: NodeJS.Timeout
  readonly sequence: number
  readonly responseType: string
}

const RESPONSE_TYPE: Readonly<Record<string, string>> = {
  hello: 'ready',
  case_open: 'case_status',
  authorization_check: 'authorization_result',
  observation_commit: 'observation_result',
  action_execute: 'action_result',
  verify_request: 'verify_result',
  acceptance_draft: 'acceptance_draft_result',
  export_request: 'export_result',
  shutdown: 'shutdown',
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(',')}}`
}

function timestamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export class BridgeClient {
  ready!: BridgeReady

  private readonly child: ChildProcessWithoutNullStreams
  private readonly config: OwpPluginConfig
  private readonly sessionId: string
  private readonly hostVersion: string
  private readonly pending = new Map<string, PendingRequest>()
  private stdoutBuffer = Buffer.alloc(0)
  private sequence = 0
  private closed = false

  get sessionIdentifier(): string {
    return this.sessionId
  }

  private constructor(
    config: OwpPluginConfig,
    child: ChildProcessWithoutNullStreams,
    sessionId: string,
    hostVersion: string,
  ) {
    this.config = config
    this.child = child
    this.sessionId = sessionId
    this.hostVersion = hostVersion
  }

  static async start(
    config: OwpPluginConfig,
    hostVersion: string | undefined = detectHostVersion(),
  ): Promise<BridgeClient> {
    const detected = hostVersion ?? 'unknown'
    const child = spawn(config.bridgeCommand, [...config.bridgeArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: { ...process.env },
    })
    const sessionId = `dsh-${randomUUID()}`
    const client = new BridgeClient(config, child, sessionId, detected)
    client.attach()
    try {
      const response = await client.call('hello', {
        host: 'deepseek-harness',
        host_version: detected,
        adapter_version: EXPECTED.adapterVersion,
        bridge_protocol: '0.1',
      })
      client.ready = client.parseReady(response)
      return client
    } catch (error) {
      client.failAll(
        error instanceof Error ? error : new Error('OWP_BRIDGE_START_FAILED'),
      )
      client.terminate()
      throw error
    }
  }

  private attach(): void {
    this.child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk))
    this.child.stdout.once('end', () => {
      if (!this.closed && this.stdoutBuffer.length !== 0) {
        this.failAll(new Error('OWP_BRIDGE_PROTOCOL_ERROR'))
        this.terminate()
      }
    })
    this.child.once('error', () =>
      this.failAll(new Error('OWP_BRIDGE_PROCESS_ERROR')),
    )
    this.child.once('exit', () => {
      if (!this.closed) this.failAll(new Error('OWP_BRIDGE_PROCESS_EXITED'))
    })
    this.child.stderr.on('data', (chunk: Buffer) => {
      const redacted = chunk
        .toString('utf8')
        .replace(/\b[0-9a-f]{64}\b/gi, '[REDACTED_DIGEST]')
        .replace(/(token|password|private[_ -]?key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
      process.stderr.write(redacted)
    })
  }

  private onStdout(chunk: Buffer): void {
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk])
    while (true) {
      const newline = this.stdoutBuffer.indexOf(0x0a)
      if (newline === -1) {
        if (this.stdoutBuffer.length > MAX_LINE_BYTES) {
          this.failAll(new Error('OWP_BRIDGE_LINE_TOO_LARGE'))
          this.terminate()
        }
        return
      }
      if (newline > MAX_LINE_BYTES) {
        this.failAll(new Error('OWP_BRIDGE_LINE_TOO_LARGE'))
        this.terminate()
        return
      }
      let line = this.stdoutBuffer.subarray(0, newline)
      this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1)
      if (line.at(-1) === 0x0d) line = line.subarray(0, line.length - 1)
      this.onLine(line.toString('utf8'))
      if (this.closed) return
    }
  }

  private parseReady(value: unknown): BridgeReady {
    if (!isRecord(value) || value.message_type !== 'ready') {
      throw new Error('OWP_BRIDGE_PROTOCOL_ERROR')
    }
    const payload = value.payload
    if (
      !isRecord(payload) ||
      payload.status !== 'ready' ||
      payload.bridge_version !== EXPECTED.bridgeVersion ||
      payload.openworkproof_version !== EXPECTED.openworkproofVersion ||
      payload.host_version !== this.hostVersion
    ) {
      throw new Error('OWP_BRIDGE_VERSION_MISMATCH')
    }
    return {
      bridgeVersion: EXPECTED.bridgeVersion,
      openworkproofVersion: EXPECTED.openworkproofVersion,
      hostVersion: this.hostVersion,
    }
  }

  private onLine(line: string): void {
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      this.failAll(new Error('OWP_BRIDGE_PROTOCOL_ERROR'))
      this.terminate()
      return
    }
    let response: unknown
    try {
      response = JSON.parse(line)
    } catch {
      this.failAll(new Error('OWP_BRIDGE_PROTOCOL_ERROR'))
      this.terminate()
      return
    }
    if (!isRecord(response) || typeof response.request_id !== 'string') {
      this.failAll(new Error('OWP_BRIDGE_PROTOCOL_ERROR'))
      this.terminate()
      return
    }
    const pending = this.pending.get(response.request_id)
    if (!pending) {
      this.failAll(new Error('OWP_BRIDGE_UNKNOWN_RESPONSE'))
      this.terminate()
      return
    }
    const keys = Object.keys(response).sort()
    if (
      keys.join(',') !==
        'message_type,payload,request_id,schema_version,sequence,session_id,timestamp' ||
      response.schema_version !== 'openworkproof-dsh-bridge/0.1' ||
      response.session_id !== this.sessionId ||
      response.sequence !== pending.sequence ||
      response.message_type !== pending.responseType ||
      !isRecord(response.payload)
    ) {
      this.failAll(new Error('OWP_BRIDGE_PROTOCOL_ERROR'))
      this.terminate()
      return
    }
    clearTimeout(pending.timeout)
    this.pending.delete(response.request_id)
    pending.resolve(response)
  }

  async call(messageType: string, payload: unknown): Promise<unknown> {
    if (this.closed) throw new Error('OWP_BRIDGE_CLOSED')
    const sequence = this.sequence++
    const withoutId = {
      schema_version: 'openworkproof-dsh-bridge/0.1',
      session_id: this.sessionId,
      message_type: messageType,
      sequence,
      timestamp: timestamp(),
      payload,
    }
    const requestId = createHash('sha256')
      .update(stableJson(withoutId))
      .digest('hex')
    const request = { ...withoutId, request_id: requestId }
    const line = `${stableJson(request)}\n`
    const responseType = RESPONSE_TYPE[messageType]
    if (!responseType) throw new Error('OWP_BRIDGE_MESSAGE_UNSUPPORTED')
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error('OWP_BRIDGE_TIMEOUT'))
        this.terminate()
      }, this.config.requestTimeoutMs)
      this.pending.set(requestId, {
        resolve,
        reject,
        timeout,
        sequence,
        responseType,
      })
      this.child.stdin.write(line, 'utf8', (error) => {
        if (!error) return
        clearTimeout(timeout)
        this.pending.delete(requestId)
        reject(new Error('OWP_BRIDGE_WRITE_FAILED'))
      })
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    try {
      await this.call('shutdown', { reason: 'client_shutdown' })
    } catch {
      // Termination below is the fail-closed cleanup path.
    }
    this.closed = true
    this.terminate()
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private terminate(): void {
    this.closed = true
    this.stdoutBuffer = Buffer.alloc(0)
    this.child.stdin.destroy()
    if (this.child.exitCode === null) this.child.kill('SIGTERM')
  }
}
