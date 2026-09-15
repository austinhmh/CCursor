import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateRuntimeHealth, fetchRuntimeHealth } from './runtime-health.js';

test('evaluateRuntimeHealth rejects old schemas and runtime/disk mismatches', () => {
  assert.deepEqual(evaluateRuntimeHealth({ ok: true, mode: 'byok' }), {
    ready: false,
    reason: 'OLD_HEALTH_SCHEMA',
  });
  assert.deepEqual(evaluateRuntimeHealth({
    protocolVersion: 1,
    ready: false,
    runtimeBuildId: 'runtime-a',
    diskBuildId: 'disk-b',
    processStartedAt: '2026-09-13T00:00:00.000Z',
    reason: 'BUILD_ID_MISMATCH',
  }), {
    ready: false,
    reason: 'BUILD_ID_MISMATCH',
    runtimeBuildId: 'runtime-a',
    diskBuildId: 'disk-b',
    processStartedAt: '2026-09-13T00:00:00.000Z',
  });
});

test('evaluateRuntimeHealth accepts matching runtime and disk IDs', () => {
  assert.deepEqual(evaluateRuntimeHealth({
    protocolVersion: 1,
    ready: true,
    runtimeBuildId: 'build-a',
    diskBuildId: 'build-a',
    processStartedAt: '2026-09-13T00:00:00.000Z',
  }), {
    ready: true,
    runtimeBuildId: 'build-a',
    diskBuildId: 'build-a',
    processStartedAt: '2026-09-13T00:00:00.000Z',
  });
});

test('fetchRuntimeHealth uses a bounded request and returns parsed JSON', async () => {
  let observedSignal;
  const health = await fetchRuntimeHealth({
    healthUrl: 'http://127.0.0.1:39831/health',
    timeoutMs: 100,
    fetchImplementation: async (_url, options) => {
      observedSignal = options.signal;
      return new Response(JSON.stringify({
        protocolVersion: 1,
        ready: true,
        runtimeBuildId: 'build-a',
        diskBuildId: 'build-a',
        processStartedAt: '2026-09-13T00:00:00.000Z',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  assert.equal(observedSignal instanceof AbortSignal, true);
  assert.equal(health.ready, true);
});
