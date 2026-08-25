import type { Context, Events } from '@deepseek-ai/cordis'
import type {
  ToolExecution,
  ToolExecutionToken,
} from '@deepseek-ai/dsh-tools'

import '@deepseek-ai/dsh-commands'
import '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-tools'

type Assert<T extends true> = T
type AssertNever<T extends never> = T

type RequiredEventName =
  | 'tools/pre-execute'
  | 'tools/result'
  | 'session/event'

type _ToolsServiceExists = Assert<'tools' extends keyof Context ? true : false>
type _CommandsServiceExists = Assert<'commands' extends keyof Context ? true : false>
type _GuardExists = Assert<
  'guard' extends keyof Context['tools'] ? true : false
>
type _CommandRegisterExists = Assert<
  'register' extends keyof Context['commands'] ? true : false
>
type _RequiredEventsExist = AssertNever<Exclude<RequiredEventName, keyof Events>>

export type CompatibilityTypeProof = readonly [
  _ToolsServiceExists,
  _CommandsServiceExists,
  _GuardExists,
  _CommandRegisterExists,
  _RequiredEventsExist,
  ToolExecution,
  ToolExecutionToken,
]

export function requiredCompatibilitySymbols() {
  return [
    'tools.guard',
    'tools/pre-execute',
    'tools/result',
    'session/event',
    'commands.register',
  ] as const
}
