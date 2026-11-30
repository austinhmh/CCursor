import assert from 'node:assert/strict';
import test from 'node:test';
import { disableAgentWebSocket, isAgentWebSocketDisabled } from './agent-websocket-guard.js';

// Cursor 3.32.10 的 always-local / agent-host 把传输门闩和 Statsig 目录放在同一个 bundle 里。
const CURSOR_332_WEBSOCKET_BUNDLE = [
  'function createAgentRunWebSocketSelection(){return"/agent/v1/run"}',
  'const transport=Object.freeze({service:"AgentService",method:"run",rpc:"agent-run",featureGate:"nal_websocket_client",poolConfig:"nal_websocket_client_pool",metricPrefix:"transport.agent_websocket"});',
  'const flags={nal_task_tool:{name:"nal_task_tool",client:!0,default:!0},nal_websocket_client:{name:"nal_websocket_client",client:!0,default:!1},network_access_control:{name:"network_access_control",client:!0,default:!0}};',
  'const accepted=["https://api.playground.cursor.sh","https://api2.cursor.sh"];',
].join('');

test('disables only the transport feature gate when the statsig catalog repeats the name', () => {
  const result = disableAgentWebSocket(CURSOR_332_WEBSOCKET_BUNDLE, 'cursor-3.32');

  assert.equal(result.required, true);
  assert.equal(result.changed, true);
  assert.match(result.source, /featureGate:"__byok_disabled_nal_websocket_client"/);
  assert.match(result.source, /nal_websocket_client:\{name:"nal_websocket_client",client:!0,default:!1\}/);
  assert.equal(result.source.includes('https://api2.cursor.sh'), false);
  assert.equal(isAgentWebSocketDisabled(result.source, 'cursor-3.32'), true);

  const again = disableAgentWebSocket(result.source, 'cursor-3.32');
  assert.equal(again.changed, false);
  assert.equal(again.source, result.source);
});

test('still disables a bundle that only contains the transport feature gate', () => {
  const source = CURSOR_332_WEBSOCKET_BUNDLE.replace(/const flags=\{.*?\};/, '');
  const result = disableAgentWebSocket(source, 'single-gate');

  assert.equal(result.changed, true);
  assert.match(result.source, /featureGate:"__byok_disabled_nal_websocket_client"/);
  assert.equal(isAgentWebSocketDisabled(result.source, 'single-gate'), true);
});

test('refuses an extra gate literal beside the transport feature gate', () => {
  const source = CURSOR_332_WEBSOCKET_BUNDLE.replace(
    'featureGate:"nal_websocket_client"',
    'featureGate:"nal_websocket_client",altGate:"nal_websocket_client"',
  );

  assert.throws(
    () => disableAgentWebSocket(source, 'two-gates'),
    /two-gates: expected one nal_websocket_client gate literal, found 2/,
  );
});
