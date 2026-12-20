import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteComposerChatRef } from './patch-composer-chat-ref.js';

// 按 Cursor 3.32.10 composerChatService 精简: 前面另有一个类, 构造函数末句无分号
const SERVICE_SOURCE = 'var Other=class extends Z{constructor(e){super(),this.value=e}},Service=class extends Z{constructor(e,t){super(),this._composerDataService=e,this._other=t}async submitChatMaybeAbortCurrent(e,t,i){return[e,t,i]}}';

test('exports the submit service instance from its constructor', () => {
  const rewrite = rewriteComposerChatRef(SERVICE_SOURCE);
  assert.equal(rewrite.status, 'patched');
  const fakeGlobal = {};
  const Service = new Function('Z', 'globalThis', `${rewrite.code};return Service`)(class {}, fakeGlobal);
  const instance = new Service('data', 'other');
  assert.equal(fakeGlobal.__byokComposerChat, instance);
  assert.equal(instance._composerDataService, 'data');
});

test('leaves code untouched when already patched or the service is missing', () => {
  const patchedCode = rewriteComposerChatRef(SERVICE_SOURCE).code;
  assert.equal(rewriteComposerChatRef(patchedCode).status, 'already-patched');
  const sourceWithoutAnchor = 'var Other=class extends Z{constructor(){super()}}';
  assert.deepEqual(rewriteComposerChatRef(sourceWithoutAnchor), { status: 'anchor-not-unique', code: sourceWithoutAnchor });
  const sourceWithoutDataService = SERVICE_SOURCE.replace('this._composerDataService=e,', '');
  assert.equal(rewriteComposerChatRef(sourceWithoutDataService).status, 'unexpected-shape');
});
