import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  guardAgentHostTopology,
  hasAgentHostTopology,
  isAgentHostTopologyGuarded,
  locateTopologyRhs,
} from './agent-host-topology.js';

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

test('skips bundles without the topology service', () => {
  const source = 'console.log("pre-3.13 workbench");';
  assert.equal(hasAgentHostTopology(source), false);
  assert.deepEqual(guardAgentHostTopology(source, 'desktop'), { source, changed: false });
});
