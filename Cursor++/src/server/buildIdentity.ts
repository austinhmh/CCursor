import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

declare const __CCURSOR_BUILD_ID__: string

export const BUILD_IDENTITY_PROTOCOL_VERSION = 1
export const RUNTIME_BUILD_ID = typeof __CCURSOR_BUILD_ID__ === 'string'
  ? __CCURSOR_BUILD_ID__
  : 'development'
export const PROCESS_STARTED_AT = new Date().toISOString()

export interface BuildManifest {
  protocolVersion: number
  buildId: string
  builtAt: string
  extensionSha256: string
}

export type BuildReadinessReason
  = | 'BUILD_MANIFEST_MISSING'
    | 'BUILD_MANIFEST_INVALID'
    | 'BUILD_ID_MISMATCH'
    | 'EXTENSION_BUNDLE_MISSING'
    | 'EXTENSION_SHA256_MISMATCH'

export interface BuildIdentityStatus {
  protocolVersion: number
  ready: boolean
  runtimeBuildId: string
  diskBuildId?: string
  processStartedAt: string
  reason?: BuildReadinessReason
}

function parseBuildManifest(manifestPath: string): BuildManifest | undefined {
  if (!existsSync(manifestPath))
    return undefined
  try {
    const value = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<BuildManifest>
    if (value.protocolVersion !== BUILD_IDENTITY_PROTOCOL_VERSION
      || typeof value.buildId !== 'string'
      || value.buildId.length === 0
      || typeof value.builtAt !== 'string'
      || typeof value.extensionSha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(value.extensionSha256)) {
      return undefined
    }
    return value as BuildManifest
  }
  catch {
    return undefined
  }
}

function hashFile(filePath: string): string | undefined {
  if (!existsSync(filePath))
    return undefined
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function evaluateBuildIdentity(options: {
  runtimeBuildId: string
  manifest?: BuildManifest
  extensionSha256?: string
  processStartedAt?: string
  manifestExists?: boolean
  extensionExists?: boolean
}): BuildIdentityStatus {
  const baseStatus = {
    protocolVersion: BUILD_IDENTITY_PROTOCOL_VERSION,
    runtimeBuildId: options.runtimeBuildId,
    processStartedAt: options.processStartedAt ?? PROCESS_STARTED_AT,
  }
  if (options.manifestExists === false)
    return { ...baseStatus, ready: false, reason: 'BUILD_MANIFEST_MISSING' }
  if (!options.manifest)
    return { ...baseStatus, ready: false, reason: 'BUILD_MANIFEST_INVALID' }
  if (options.runtimeBuildId !== options.manifest.buildId) {
    return {
      ...baseStatus,
      ready: false,
      diskBuildId: options.manifest.buildId,
      reason: 'BUILD_ID_MISMATCH',
    }
  }
  if (options.extensionExists === false) {
    return {
      ...baseStatus,
      ready: false,
      diskBuildId: options.manifest.buildId,
      reason: 'EXTENSION_BUNDLE_MISSING',
    }
  }
  if (options.extensionSha256 !== options.manifest.extensionSha256) {
    return {
      ...baseStatus,
      ready: false,
      diskBuildId: options.manifest.buildId,
      reason: 'EXTENSION_SHA256_MISMATCH',
    }
  }
  return {
    ...baseStatus,
    ready: true,
    diskBuildId: options.manifest.buildId,
  }
}

export function getBuildIdentityStatus(options: {
  runtimeBuildId?: string
  manifestPath?: string
  extensionPath?: string
} = {}): BuildIdentityStatus {
  const manifestPath = options.manifestPath ?? join(__dirname, 'build-manifest.json')
  const extensionPath = options.extensionPath ?? join(__dirname, 'extension.js')
  const manifestExists = existsSync(manifestPath)
  const extensionExists = existsSync(extensionPath)
  return evaluateBuildIdentity({
    runtimeBuildId: options.runtimeBuildId ?? RUNTIME_BUILD_ID,
    manifest: parseBuildManifest(manifestPath),
    extensionSha256: hashFile(extensionPath),
    manifestExists,
    extensionExists,
  })
}

export function assertRuntimeReadyForCanary(status = getBuildIdentityStatus()): void {
  if (!status.ready) {
    throw new Error(
      `cache_canary_not_ready: ${status.reason ?? 'UNKNOWN'}; fully quit and restart Cursor before validation`,
    )
  }
}
