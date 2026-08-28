#!/usr/bin/env node

import { existsSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

const marker = process.env.OWP_ACK_LOSS_MARKER
const [command, ...args] = process.argv.slice(2)
if (!marker || !command) throw new Error('ACK-loss proxy arguments are required')

const child = spawn(command, args, {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: process.env,
})
let buffered = ''

process.stdin.pipe(child.stdin)
child.stdout.on('data', (chunk) => {
  buffered += chunk.toString('utf8')
  while (true) {
    const newline = buffered.indexOf('\n')
    if (newline === -1) return
    const line = buffered.slice(0, newline)
    buffered = buffered.slice(newline + 1)
    let response
    try {
      response = JSON.parse(line)
    } catch {
      process.stdout.write(`${line}\n`)
      continue
    }
    if (response.message_type === 'action_result' && !existsSync(marker)) {
      writeFileSync(marker, 'action_result acknowledgement intentionally dropped\n')
      continue
    }
    process.stdout.write(`${line}\n`)
  }
})

const terminateChild = () => {
  if (child.exitCode === null) child.kill('SIGTERM')
}
process.once('SIGTERM', terminateChild)
process.once('SIGINT', terminateChild)
child.once('exit', (code, signal) => {
  if (buffered !== '') process.stdout.write(buffered)
  process.exitCode = code ?? (signal ? 1 : 0)
})
