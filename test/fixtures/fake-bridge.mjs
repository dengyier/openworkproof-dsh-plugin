import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'

const mode = process.argv[2] ?? 'normal'
const markerPath = process.argv[3]
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })

lines.on('line', (line) => {
  const request = JSON.parse(line)
  if (mode === 'timeout') return
  if (mode === 'action-timeout' && request.message_type === 'action_execute') {
    appendFileSync(markerPath, 'action_execute\n')
    return
  }
  if (mode === 'malformed') {
    process.stdout.write('not-json\n')
    return
  }
  if (mode === 'oversized-no-newline') {
    process.stdout.write('a'.repeat(1_048_577))
    return
  }
  const response = {
    schema_version: 'openworkproof-dsh-bridge/0.1',
    request_id: request.request_id,
    session_id: request.session_id,
    message_type: request.message_type === 'shutdown' ? 'shutdown' : 'ready',
    sequence: request.sequence,
    timestamp: request.timestamp,
    payload: {
      status: request.message_type === 'shutdown' ? 'ok' : 'ready',
      result_digest: null,
      reason_code: null,
      error_kind: null,
      decision_token: null,
      expires_at: null,
      bridge_version: '0.1.0',
      openworkproof_version: mode === 'wrong-version' ? '9.9.9' : '1.4.0',
      host_version: '0.1.1-rc.2',
    },
  }
  process.stdout.write(`${JSON.stringify(response)}\n`)
  if (request.message_type === 'shutdown') process.exit(0)
})
