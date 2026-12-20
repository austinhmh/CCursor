/**
 * 编辑历史消息时的模型跟随当前会话 (两个 workbench bundle)
 *
 * 编辑输入组件只从 agentReference 取会话句柄; 编辑器窗口里它为空, 于是模型的显示和选择都落到全局默认,
 * 与会话实际使用的模型不一致。
 *
 * 修补: 编辑行把当前会话句柄作为新 prop 传给编辑输入组件, 没有 agentReference 时改用它。
 * 提交路径不改: 请求里的 requestedModel 本来就取自会话。
 *
 * 定位: 正则由不随压缩改名的属性名组成, 四处必须各唯一命中, 任一处不符则整个 bundle 不改并告警。
 * 备份沿用 inject 的 tag, 由 uninstall 的 inject 组还原。
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';

// 新增 prop 名, 兼作已修补标记
const HANDLE_PROP = 'byokEditComposerHandle';

const EDIT_MODEL_REWRITES = [
  // 编辑行的 selector 带上会话句柄
  {
    pattern: /return\{(composerId:([\w$]+)\.runtime\.inputs\.composerDataHandle\(\)\.data\.composerId,agentReference:)/g,
    replace: (_match, rest, rowProps) => `return{${HANDLE_PROP}:${rowProps}.runtime.inputs.composerDataHandle(),${rest}`,
  },
  // 编辑行把句柄传给编辑输入组件
  {
    pattern: /\{(agentReference:([\w$]+)\.agentReference,commandService:[\w$]+\.editServices\.commandService,composerId:\2\.composerId,initialContextImages:)/g,
    replace: (_match, rest, selected) => `{${HANDLE_PROP}:${selected}.${HANDLE_PROP},${rest}`,
  },
  // 编辑输入组件的 props 解构
  {
    pattern: /(function [\w$]+\(\{)(initialText:[^{}]{0,400},agentReference:[\w$]+,initialContextImages:[^{}]{0,400}editorMaxHeight:[\w$]+\}\)\{)/g,
    replace: (_match, head, rest) => `${head}${HANDLE_PROP},${rest}`,
  },
  // agentReference 的句柄仍然优先
  {
    pattern: /([\w$]+=[\w$]+\?\.composerDataHandle)(,\{presentation:)/g,
    replace: (_match, head, rest) => `${head}??${HANDLE_PROP}${rest}`,
  },
];

/** 改写单个 workbench 源码; 单独导出, 测试可直接喂源码片段 */
export function rewriteEditModel(workbenchCode) {
  if (workbenchCode.includes(HANDLE_PROP)) return { status: 'already-patched', code: workbenchCode };
  let patchedCode = workbenchCode;
  for (const { pattern, replace } of EDIT_MODEL_REWRITES) {
    if ([...workbenchCode.matchAll(pattern)].length !== 1) return { status: 'anchor-not-unique', code: workbenchCode };
    patchedCode = patchedCode.replace(pattern, replace);
  }
  return { status: 'patched', code: patchedCode };
}

export function patchEditModel(paths, log) {
  log?.('[edit-model] Making the edit box follow the conversation model...');

  const modifiedWorkbenchFiles = [];
  for (const [workbenchFile, label] of [[paths.workbenchJs, 'desktop'], [paths.glassJs, 'glass']]) {
    if (!existsSync(workbenchFile)) continue;
    const rewrite = rewriteEditModel(readFileSync(workbenchFile, 'utf-8'));
    if (rewrite.status === 'already-patched') {
      log?.(`  ${label}: already patched`);
      continue;
    }
    if (rewrite.status !== 'patched') {
      log?.(`  ${label}: WARNING: edit box components not found (${rewrite.status}), skipping`);
      continue;
    }
    createBackup(workbenchFile, 'inject', log);
    writeFileSync(workbenchFile, rewrite.code);
    modifiedWorkbenchFiles.push(workbenchFile);
    log?.(`  ${label}: patched`);
  }

  if (modifiedWorkbenchFiles.length > 0) updateChecksums(paths, modifiedWorkbenchFiles, 'inject', log);
  log?.('[edit-model] Done');
}
