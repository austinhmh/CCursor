import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteTurnWorkTiming } from './patch-turn-timing.js';

// Cursor 3.20.17 workbench.glass.main.js 里时长元数据构建函数 hnl 的原文; Ko1 按同文件 createdAt 解析函数的行为重写
const GLASS_DURATION_METADATA_BUILDER = 'function Ko1(t){if(t===void 0)return;const e=new Date(t).getTime();return Number.isFinite(e)?e:void 0}'
  + 'function hnl(t,e){const n=e?.includeRoutedModelLabel??!0,i=new Map;for(const r of t){const s=r.startedAtMs??Ko1(r.createdAt),o=n?r.grouping?.routedModelLabel:void 0,a=e?.completedAtMsBySourceId?.get(r.bubbleId)??r.completedAtMs;s===void 0&&o===void 0&&a===void 0||i.set(r.bubbleId,{...s===void 0?{}:{startMs:s},...a===void 0?{}:{completedAtMs:a},...o===void 0?{}:{routedModelLabel:o}})}return i}';

function loadPatchedBuilder() {
  const rewrite = rewriteTurnWorkTiming(GLASS_DURATION_METADATA_BUILDER);
  assert.equal(rewrite.status, 'patched');
  return new Function(`${rewrite.code};return hnl`)();
}

test('measures an interrupted turn from the user message to its last activity', () => {
  // 会话 268cdf28 的本地实测时间: 这一轮在 cancelled-tool-call 处被下一条消息打断, 原生口径只量到 intermediate-text (25s)
  const durationMetadata = loadPatchedBuilder()([
    { bubbleId: 'previous-answer', type: 2, createdAt: '2026-10-24T05:29:47.297Z' },
    { bubbleId: 'user-message', type: 1, createdAt: '2026-10-24T05:29:49.234Z' },
    { bubbleId: 'first-thinking', type: 2, createdAt: '2026-10-24T05:30:24.026Z', grouping: { thinkingDurationMs: 11850 } },
    { bubbleId: 'intermediate-text', type: 2, createdAt: '2026-10-24T05:30:48.420Z' },
    { bubbleId: 'tool-call', type: 2, createdAt: '2026-10-24T05:31:35.114Z', grouping: { turnDurationMs: 13519 } },
    { bubbleId: 'cancelled-tool-call', type: 2, createdAt: '2026-10-24T05:32:10.195Z' },
    { bubbleId: 'next-user-message', type: 1, createdAt: '2026-10-24T05:32:10.979Z' },
  ]);
  const firstWorkTiming = durationMetadata.get('first-thinking');
  assert.equal(firstWorkTiming.startMs, Date.parse('2026-10-24T05:29:49.234Z'));
  assert.equal(firstWorkTiming.completedAtMs - firstWorkTiming.startMs, 140961);
  assert.equal(durationMetadata.get('intermediate-text').startMs, Date.parse('2026-10-24T05:30:48.420Z'));
});

test('keeps steer messages inside the turn and extends the end with the cumulative turn duration', () => {
  const userSentAt = Date.parse('2026-10-24T05:37:00.527Z');
  const durationMetadata = loadPatchedBuilder()([
    { bubbleId: 'user-message', type: 1, createdAt: '2026-10-24T05:37:00.527Z' },
    { bubbleId: 'first-thinking', type: 2, createdAt: '2026-10-24T05:37:22.825Z' },
    { bubbleId: 'steer-message', type: 1, createdAt: '2026-10-24T05:40:00.000Z', grouping: { isSteer: true } },
    { bubbleId: 'final-answer', type: 2, createdAt: '2026-10-24T05:51:04.379Z', grouping: { turnDurationMs: 930000 } },
  ]);
  const firstWorkTiming = durationMetadata.get('first-thinking');
  assert.equal(firstWorkTiming.startMs, userSentAt);
  assert.equal(firstWorkTiming.completedAtMs, userSentAt + 930000);
});

test('leaves code untouched when already patched or the builder is missing', () => {
  const patchedCode = rewriteTurnWorkTiming(GLASS_DURATION_METADATA_BUILDER).code;
  assert.equal(rewriteTurnWorkTiming(patchedCode).status, 'already-patched');
  assert.equal(rewriteTurnWorkTiming('function other(){return 1}').status, 'anchor-not-unique');
});
