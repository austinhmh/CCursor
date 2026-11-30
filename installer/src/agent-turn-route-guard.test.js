import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { assertTurnRouteShape, guardTurnRoute, isTurnRouteGuarded } from './agent-turn-route-guard.js';

// Cursor 3.32.10 cursor-agent-host/dist/main.js: last branch of the turn router.
const CURSOR_332_ROUTER = `const logger=createLogger("local-loop-turn-router");
async function route(o){
  if(o.hasModelCredentials)return H("byok-connect-routed");
  const i=Z(o);
  return void 0!==i?V(i,o):{runtime:"managed-local",reason:"eligible"};
}`;

function decide(source, routed) {
  const context = {
    createLogger: () => ({}),
    H: reason => ({ runtime: 'connect', reason }),
    V: reason => ({ runtime: 'fail', reason }),
    Z: () => undefined,
    __byokRpcRouted: routed,
  };
  context.globalThis = context;
  vm.runInNewContext(`${source};globalThis.route=route;`, context);
  return context.route({ hasModelCredentials: false });
}

test('routes BYOK turns to connect only while RunSSE is redirected locally', async () => {
  const guarded = guardTurnRoute(CURSOR_332_ROUTER, 'main.js');
  assert.equal(guarded.changed, 1);
  assert.equal(isTurnRouteGuarded(guarded.source), true);

  const seen = [];
  const byok = await decide(guarded.source, (path) => { seen.push(path); return true; });
  assert.equal(byok.runtime, 'connect');
  assert.equal(byok.reason, 'byok-connect-routed');
  assert.deepEqual(seen, ['/agent.v1.AgentService/RunSSE']);

  const official = await decide(guarded.source, () => false);
  assert.equal(official.runtime, 'managed-local');
  assert.equal(official.reason, 'eligible');
});

test('leaves an already guarded router unchanged', () => {
  const once = guardTurnRoute(CURSOR_332_ROUTER, 'main.js');
  const twice = guardTurnRoute(once.source, 'main.js');
  assert.equal(twice.changed, 0);
  assert.equal(twice.source, once.source);
});

test('fails closed when the router exists but the eligible branch changed shape', () => {
  const reshaped = CURSOR_332_ROUTER.replace('reason:"eligible"', 'reason:"eligible",tier:1');
  assert.throws(
    () => assertTurnRouteShape([{ file: 'main.js', source: reshaped }]),
    /eligible route not found/,
  );
});
