import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteEditModel } from './patch-edit-model.js';

// 按 Cursor 3.32.10 workbench.glass.main.js 的 Sk_ / yk_ / ok_ 精简, 保留补丁匹配的形态
const EDIT_SOURCE = 'function Select(t){return{composerId:t.runtime.inputs.composerDataHandle().data.composerId,agentReference:t.runtime.inputs.agentReference(),initialText:""}}'
  + 'function Row(i,e){return jsx(Input,{agentReference:i.agentReference,commandService:e.editServices.commandService,composerId:i.composerId,initialContextImages:[],modelConfigService:e.editServices.modelConfigService})}'
  + 'function Input({initialText:t,modelConfigService:r,agentReference:c,initialContextImages:d,editorMaxHeight:f}){const un=c?.composerDataHandle,{presentation:hn}=picker();return un?.data.modelConfig??r.getModelConfig("composer")}';

function readEditModel(agentReference) {
  const rewrite = rewriteEditModel(EDIT_SOURCE);
  assert.equal(rewrite.status, 'patched');
  const { Select, Row } = new Function('jsx', 'picker', `${rewrite.code};return{Select,Row}`)((component, props) => component(props), () => ({}));
  const inputs = {
    composerDataHandle: () => ({ data: { composerId: 'a', modelConfig: 'conversation' } }),
    agentReference: () => agentReference,
  };
  const editServices = { commandService: {}, modelConfigService: { getModelConfig: () => 'global' } };
  return Row(Select({ runtime: { inputs } }), { editServices });
}

test('uses the conversation model when there is no agent reference', () => {
  assert.equal(readEditModel(undefined), 'conversation');
});

test('keeps the agent reference handle first', () => {
  assert.equal(readEditModel({ composerDataHandle: { data: { modelConfig: 'agent' } } }), 'agent');
});

test('leaves code untouched when already patched or any anchor is missing', () => {
  assert.equal(rewriteEditModel(rewriteEditModel(EDIT_SOURCE).code).status, 'already-patched');
  const incompleteSource = EDIT_SOURCE.replace('{presentation:hn}', '{other:hn}');
  assert.deepEqual(rewriteEditModel(incompleteSource), { status: 'anchor-not-unique', code: incompleteSource });
});
