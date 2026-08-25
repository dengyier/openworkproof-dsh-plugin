export { requiredCompatibilitySymbols } from './compatibility.js'
export type { CompatibilityTypeProof } from './compatibility.js'

export function createCompatibilityProbe() {
  return {
    dshVersion: '0.1.1-rc.2',
    asyncPreExecute: true,
    monotonicGuard: true,
    liveResult: true,
    durableSessionEvent: true,
    commands: true,
  } as const
}

export function apply(): void {}
