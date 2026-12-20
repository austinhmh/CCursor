import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  guardAgentHostTopology,
  hasAgentHostTopology,
  isAgentHostTopologyGuarded,
  locateTopologyRhs,
} from './agent-host-topology.js';
import { buildHookPayload } from './patch-inject.js';

// Cursor 3.32.10 workbench: CursorAgentHostEnablementService constructor, reduced to its decision.
const CURSOR_332_SERVICE = `globalThis.Service=class{constructor(d,l,c,t){this._isGlass=!1,this._topologyEnabled=d&&!l||c,t.info(\`[CursorAgentHostEnablementService] effective agent-host topology is \${this.isCursorAgentHostEnabled()?"enabled":"disabled"}\`)}isCursorAgentHostEnabled(){return this._topologyEnabled&&(this._isGlass||!0)}};`;

// Cursor 3.13 to 3.27 shape.
const CURSOR_327_SERVICE = `globalThis.Service=class{constructor(d,l,c,t){this._agentHostEnabled=(d||c)&&!l,t.info(\`[CursorAgentHostEnablementService] effective agent-host topology is \${this._agentHostEnabled?"enabled":"disabled"}\`)}isCursorAgentHostEnabled(){return this._agentHostEnabled}};`;

function decide(source, topologyHook) {
  const messages = [];
  const context = { __byokAgentHostTopology: topologyHook };
  context.globalThis = context;
  vm.runInNewContext(source, context);
  const service = new context.Service(true, false, false, { info: message => messages.push(message) });
  return { enabled: service.isCursorAgentHostEnabled(), messages };
}

for (const [version, source] of [['3.32.10', CURSOR_332_SERVICE], ['3.27', CURSOR_327_SERVICE]]) {
  test(`lets the hook turn the agent host off on Cursor ${version}`, () => {
    const guarded = guardAgentHostTopology(source, 'desktop');
    assert.equal(guarded.changed, true);
    assert.equal(isAgentHostTopologyGuarded(guarded.source), true);

    const seen = [];
    const remote = decide(guarded.source, (enabled) => { seen.push(enabled); return false; });
    assert.deepEqual(seen, [true]);
    assert.equal(remote.enabled, false);
    assert.deepEqual(remote.messages, ['[CursorAgentHostEnablementService] effective agent-host topology is disabled']);

    assert.equal(decide(guarded.source, enabled => enabled).enabled, true);
    assert.equal(decide(guarded.source, undefined).enabled, true);
  });

  test(`leaves an already guarded Cursor ${version} bundle unchanged`, () => {
    const once = guardAgentHostTopology(source, 'desktop');
    const twice = guardAgentHostTopology(once.source, 'desktop');
    assert.equal(twice.changed, false);
    assert.equal(twice.source, once.source);
  });
}

test('fails closed when the service exists but the assignment was renamed', () => {
  const renamed = CURSOR_332_SERVICE.replaceAll('_topologyEnabled', '_renamedEnabled');
  assert.equal(hasAgentHostTopology(renamed), true);
  assert.equal(isAgentHostTopologyGuarded(renamed), false);
  assert.throws(() => guardAgentHostTopology(renamed, 'desktop'), /assignment not found/);
});

test('refuses more than one assignment', () => {
  assert.throws(() => locateTopologyRhs(CURSOR_332_SERVICE + CURSOR_327_SERVICE, 'desktop'), /multiple agent host topology assignments/);
});

test('does not mistake a comparison for the assignment', () => {
  const compared = `${CURSOR_332_SERVICE}globalThis.check=function(){return this._topologyEnabled===!0};`;
  assert.equal(locateTopologyRhs(compared, 'desktop').rhs, 'd&&!l||c');
});

// The payload is a whole renderer IIFE; only the topology hook is evaluated, with its free variables stubbed.
function runTopologyHook({ label, remoteAuthority, byokOn, enabled }) {
  const payload = buildHookPayload(true, label);
  const hookStart = payload.indexOf('globalThis.__byokAgentHostTopology=function');
  const hookEndMarker = 'return on?false:enabled};';
  const hookEnd = payload.indexOf(hookEndMarker, hookStart);
  assert.ok(hookStart !== -1 && hookEnd !== -1, 'topology hook not found in payload');
  const hookSource = payload.slice(hookStart, hookEnd + hookEndMarker.length);
  const isGlassWindowDeclaration = payload.match(/var _isGlassWindow=(true|false);/)[0];

  const logged = [];
  const context = {
    console: { log: message => logged.push(message) },
    vscode: { context: { configuration: () => ({ remoteAuthority }) } },
  };
  context.globalThis = context;
  vm.runInNewContext(`${isGlassWindowDeclaration}var _byokTopology=null;function __byokModeOn(){return ${byokOn}}${hookSource}`, context);
  return { enabled: context.__byokAgentHostTopology(enabled), logged };
}

test('topology hook: local IDE window keeps the official topology', () => {
  assert.equal(runTopologyHook({ label: 'desktop', remoteAuthority: '', byokOn: true, enabled: true }).enabled, true);
});

test('topology hook: remote IDE window with BYOK on falls back to legacy', () => {
  const result = runTopologyHook({ label: 'desktop', remoteAuthority: 'ssh-remote+box', byokOn: true, enabled: true });
  assert.equal(result.enabled, false);
  assert.match(result.logged[0], /remote window \(ssh-remote\+box\)/);
});

test('topology hook: agents window with BYOK on falls back to legacy even though its remoteAuthority is empty', () => {
  const result = runTopologyHook({ label: 'glass', remoteAuthority: '', byokOn: true, enabled: true });
  assert.equal(result.enabled, false);
  assert.match(result.logged[0], /agents window/);
});

test('topology hook: BYOK off or topology already off leaves the value untouched', () => {
  assert.equal(runTopologyHook({ label: 'glass', remoteAuthority: '', byokOn: false, enabled: true }).enabled, true);
  assert.equal(runTopologyHook({ label: 'desktop', remoteAuthority: 'ssh-remote+box', byokOn: false, enabled: true }).enabled, true);
  assert.equal(runTopologyHook({ label: 'glass', remoteAuthority: '', byokOn: true, enabled: false }).enabled, false);
});

test('skips bundles without the topology service', () => {
  const source = 'console.log("pre-3.13 workbench");';
  assert.equal(hasAgentHostTopology(source), false);
  assert.deepEqual(guardAgentHostTopology(source, 'desktop'), { source, changed: false });
});
