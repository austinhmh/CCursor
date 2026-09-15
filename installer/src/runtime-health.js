const DEFAULT_HEALTH_URL = 'http://127.0.0.1:39831/health';
const DEFAULT_HEALTH_TIMEOUT_MS = 1500;

export async function fetchRuntimeHealth(options = {}) {
  const fetchImplementation = options.fetchImplementation ?? globalThis.fetch;
  const healthUrl = options.healthUrl ?? process.env.CCURSOR_HEALTH_URL ?? DEFAULT_HEALTH_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImplementation(healthUrl, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!response.ok)
      throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    if (!body || typeof body !== 'object')
      throw new Error('invalid JSON object');
    return body;
  }
  finally {
    clearTimeout(timeout);
  }
}

export function evaluateRuntimeHealth(health) {
  if (!health
    || health.protocolVersion !== 1
    || typeof health.ready !== 'boolean'
    || typeof health.runtimeBuildId !== 'string'
    || typeof health.processStartedAt !== 'string') {
    return { ready: false, reason: 'OLD_HEALTH_SCHEMA' };
  }
  if (!health.ready) {
    return {
      ready: false,
      reason: typeof health.reason === 'string' ? health.reason : 'RUNTIME_NOT_READY',
      runtimeBuildId: health.runtimeBuildId,
      diskBuildId: typeof health.diskBuildId === 'string' ? health.diskBuildId : undefined,
      processStartedAt: health.processStartedAt,
    };
  }
  if (typeof health.diskBuildId !== 'string' || health.diskBuildId !== health.runtimeBuildId) {
    return {
      ready: false,
      reason: 'BUILD_ID_MISMATCH',
      runtimeBuildId: health.runtimeBuildId,
      diskBuildId: health.diskBuildId,
      processStartedAt: health.processStartedAt,
    };
  }
  return {
    ready: true,
    runtimeBuildId: health.runtimeBuildId,
    diskBuildId: health.diskBuildId,
    processStartedAt: health.processStartedAt,
  };
}
