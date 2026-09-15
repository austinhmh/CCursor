import type { BuildManifest } from '../buildIdentity'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertRuntimeReadyForCanary,
  evaluateBuildIdentity,
  getBuildIdentityStatus,
} from '../buildIdentity'

const temporaryDirectories: string[] = []

function createManifest(buildId: string, extensionSha256: string): BuildManifest {
  return {
    protocolVersion: 1,
    buildId,
    builtAt: '2026-09-13T00:00:00.000Z',
    extensionSha256,
  }
}

afterEach(() => {
  while (temporaryDirectories.length > 0)
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true })
})

describe('runtime and disk build identity', () => {
  it('rejects runtime A with disk B and accepts matching A/A and B/B pairs', () => {
    const digest = 'a'.repeat(64)
    const runtimeAWithDiskB = evaluateBuildIdentity({
      runtimeBuildId: 'runtime-a',
      manifest: createManifest('disk-b', digest),
      extensionSha256: digest,
      manifestExists: true,
      extensionExists: true,
    })
    const matchingA = evaluateBuildIdentity({
      runtimeBuildId: 'build-a',
      manifest: createManifest('build-a', digest),
      extensionSha256: digest,
      manifestExists: true,
      extensionExists: true,
    })
    const matchingB = evaluateBuildIdentity({
      runtimeBuildId: 'build-b',
      manifest: createManifest('build-b', digest),
      extensionSha256: digest,
      manifestExists: true,
      extensionExists: true,
    })

    expect(runtimeAWithDiskB).toMatchObject({
      ready: false,
      runtimeBuildId: 'runtime-a',
      diskBuildId: 'disk-b',
      reason: 'BUILD_ID_MISMATCH',
    })
    expect(matchingA.ready).toBe(true)
    expect(matchingB.ready).toBe(true)
  })

  it('verifies the on-disk extension digest before declaring readiness', () => {
    const temporaryDirectory = mkdtempSync(join(tmpdir(), 'ccursor-build-identity-'))
    temporaryDirectories.push(temporaryDirectory)
    const extensionPath = join(temporaryDirectory, 'extension.js')
    const manifestPath = join(temporaryDirectory, 'build-manifest.json')
    const extensionBytes = Buffer.from('compiled extension bundle')
    const extensionSha256 = createHash('sha256').update(extensionBytes).digest('hex')
    writeFileSync(extensionPath, extensionBytes)
    writeFileSync(manifestPath, JSON.stringify(createManifest('build-a', extensionSha256)))

    expect(getBuildIdentityStatus({
      runtimeBuildId: 'build-a',
      manifestPath,
      extensionPath,
    }).ready).toBe(true)

    writeFileSync(extensionPath, 'changed bundle')
    expect(getBuildIdentityStatus({
      runtimeBuildId: 'build-a',
      manifestPath,
      extensionPath,
    })).toMatchObject({
      ready: false,
      reason: 'EXTENSION_SHA256_MISMATCH',
    })
  })

  it('blocks live cache canaries until runtime and disk are ready', () => {
    const mismatch = evaluateBuildIdentity({
      runtimeBuildId: 'runtime-a',
      manifest: createManifest('disk-b', 'a'.repeat(64)),
      extensionSha256: 'a'.repeat(64),
      manifestExists: true,
      extensionExists: true,
    })
    const ready = evaluateBuildIdentity({
      runtimeBuildId: 'build-a',
      manifest: createManifest('build-a', 'a'.repeat(64)),
      extensionSha256: 'a'.repeat(64),
      manifestExists: true,
      extensionExists: true,
    })

    expect(() => assertRuntimeReadyForCanary(mismatch))
      .toThrow('cache_canary_not_ready: BUILD_ID_MISMATCH')
    expect(() => assertRuntimeReadyForCanary(ready)).not.toThrow()
  })
})
