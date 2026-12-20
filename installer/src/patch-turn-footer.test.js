import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteTurnFooter } from './patch-turn-footer.js';

// 按 Cursor 3.32.10 workbench.anysphere-ui.js 的操作栏 O$a 与时间戳 V$a 精简, 保留补丁匹配的形态
const FOOTER_SOURCE = 'function Bar(t){const{layer:n,row:r}=t;return jsxs("div",{...attrs({rootClass:"agent-transcript-turn-actions-trailing",s:[]}),children:[]})}'
  + 'function Stamp(t){const{timestampSubtitle:l,timestampTitle:u,timestampLabel:x}=t;const I=attrs({rootClass:"agent-transcript-turn-actions-timestamp",s:[]});return jsx(Text,{...I,"aria-label":u,color:"tertiary",rootStyle:{},size:"md",children:x})}';

function loadPatchedComponents() {
  const rewrite = rewriteTurnFooter(FOOTER_SOURCE);
  assert.equal(rewrite.status, 'patched');
  const createElement = (type, props) => ({ type, props });
  return new Function('jsx', 'jsxs', 'attrs', 'Text', `${rewrite.code};return{Bar,Stamp}`)(createElement, createElement, () => ({}), 'Text');
}

function describeChildren(element) {
  return element.props.children.map(child => child.props?.className ?? child);
}

test('expands the timestamp and exposes the turn ids', () => {
  const { Bar, Stamp } = loadPatchedComponents();
  assert.equal(Bar({ row: { humanBubbleId: 'a', continuationHumanBubbleIds: ['b'] } }).props['data-byok-turn-ids'], 'a b');
  assert.deepEqual(
    describeChildren(Stamp({ timestampTitle: 'Dec 1', timestampSubtitle: 'Worked for 9m 3s', timestampLabel: '11m ago' })),
    ['Dec 1', ' \u00B7 ', 'Worked for 9m 3s \u00B7 ', 'byok-turn-usage', '11m ago'],
  );
});

test('omits missing ids and duration', () => {
  const { Bar, Stamp } = loadPatchedComponents();
  assert.equal(Bar({ row: {} }).props['data-byok-turn-ids'], '');
  assert.deepEqual(
    describeChildren(Stamp({ timestampTitle: 'Dec 1', timestampLabel: '11m ago' })),
    ['Dec 1', ' \u00B7 ', '', 'byok-turn-usage', '11m ago'],
  );
});

test('leaves code untouched when already patched or the components are missing', () => {
  const patchedCode = rewriteTurnFooter(FOOTER_SOURCE).code;
  assert.equal(rewriteTurnFooter(patchedCode).status, 'already-patched');
  assert.deepEqual(rewriteTurnFooter('function Other(){}'), { status: 'anchor-not-unique', code: 'function Other(){}' });
});
