import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

export const SUPPORTED_HOST_VERSIONS = ['0.1.1-rc.2'] as const

export type HostCompatibility =
  | { readonly compatible: true; readonly version: string }
  | {
      readonly compatible: false
      readonly version?: string
      readonly reason: 'HOST_VERSION_UNAVAILABLE' | 'HOST_VERSION_UNSUPPORTED'
    }

function readDshPackageVersion(packagePath: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as {
      name?: unknown
      version?: unknown
    }
    if (parsed.name !== '@deepseek-ai/dsh') return undefined
    return typeof parsed.version === 'string' && parsed.version !== ''
      ? parsed.version
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Detect the version of the DeepSeek Harness host that is actually running this
 * plugin process. This is never the plugin's own devDependency version or a
 * hardcoded constant: the primary anchor is the executing dsh binary
 * (``process.argv[1]``), which is the same package.json the dsh CLI itself
 * reads for ``--version``.
 */
export function detectHostVersion(): string | undefined {
  const bin = process.argv[1]
  if (typeof bin === 'string' && bin !== '') {
    let executable = resolve(bin)
    try {
      executable = realpathSync(executable)
    } catch {
      // Preserve the unresolved path for non-dsh entrypoints and let the
      // package-resolution fallback below decide compatibility.
    }
    const binDirectory = dirname(executable)
    for (const candidate of [
      resolve(binDirectory, '..', 'package.json'),
      resolve(binDirectory, 'package.json'),
      resolve(binDirectory, '..', '..', 'package.json'),
    ]) {
      const version = readDshPackageVersion(candidate)
      if (version !== undefined) return version
    }
  }
  // Fallback for non-dsh entrypoints such as unit tests: resolve the host
  // package from this plugin's own module graph. In a packed profile the host
  // package is intentionally absent from that graph, so this returns undefined
  // (fail closed) rather than fabricating a version.
  try {
    const require = createRequire(import.meta.url)
    return readDshPackageVersion(
      require.resolve('@deepseek-ai/dsh/package.json'),
    )
  } catch {
    return undefined
  }
}

export function checkHostCompatibility(
  version: string | undefined,
): HostCompatibility {
  if (version === undefined) {
    return { compatible: false, reason: 'HOST_VERSION_UNAVAILABLE' }
  }
  if (!(SUPPORTED_HOST_VERSIONS as readonly string[]).includes(version)) {
    return { compatible: false, version, reason: 'HOST_VERSION_UNSUPPORTED' }
  }
  return { compatible: true, version }
}
