/**
 * 导出会话提交服务实例 (两个 workbench bundle)
 *
 * renderer hook 的定时保活要往指定会话提交消息, 需要 composerChatService 的
 * submitChatMaybeAbortCurrent(composerId, text) 与其 _composerDataService (判断生成中 / 草稿)。
 *
 * 定位: 方法名 submitChatMaybeAbortCurrent 不随压缩改名且全文唯一; 取其前最近的
 * `class extends X{constructor(` 用 acorn 解析, 校验类体包含锚点且构造函数给 _composerDataService 赋值,
 * 只在构造函数体末尾追加一句赋值。找不到或形态不符时跳过并告警, 保持原生行为。备份沿用 inject 的 tag。
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import * as acorn from 'acorn';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';

const SUBMIT_METHOD_ANCHOR = 'async submitChatMaybeAbortCurrent(';
const COMPOSER_CHAT_REF_MARKER = '/*BYOK-COMPOSER-CHAT-REF*/';
// 3.32.10 中类起点距锚点约 52K, 留足余量
const CLASS_SEARCH_WINDOW = 400_000;
const SERVICE_CLASS_PATTERN = /class extends [\w$.]+\{constructor\(/g;

function findEnclosingServiceClass(code, anchorIndex) {
  SERVICE_CLASS_PATTERN.lastIndex = Math.max(0, anchorIndex - CLASS_SEARCH_WINDOW);
  let nearestClassStart = -1;
  for (let match = SERVICE_CLASS_PATTERN.exec(code); match && match.index < anchorIndex; match = SERVICE_CLASS_PATTERN.exec(code))
    nearestClassStart = match.index;
  if (nearestClassStart === -1) return null;
  try {
    // `X=class...,Y=...` 会被解析成逗号序列, 首项即该类
    let classNode = acorn.parseExpressionAt(code, nearestClassStart, { ecmaVersion: 'latest' });
    if (classNode.type === 'SequenceExpression') classNode = classNode.expressions[0];
    const containsAnchor = classNode.type === 'ClassExpression' && classNode.start < anchorIndex && classNode.end > anchorIndex;
    return containsAnchor ? classNode : null;
  }
  catch {
    return null;
  }
}

/** 改写单个 workbench 源码; 单独导出, 测试可直接喂源码片段 */
export function rewriteComposerChatRef(code) {
  if (code.includes(COMPOSER_CHAT_REF_MARKER)) return { status: 'already-patched', code };
  const anchorIndex = code.indexOf(SUBMIT_METHOD_ANCHOR);
  if (anchorIndex === -1 || code.indexOf(SUBMIT_METHOD_ANCHOR, anchorIndex + 1) !== -1)
    return { status: 'anchor-not-unique', code };
  const serviceClass = findEnclosingServiceClass(code, anchorIndex);
  if (!serviceClass) return { status: 'class-not-found', code };
  const constructorMethod = serviceClass.body.body.find(member => member.kind === 'constructor');
  const constructorSource = constructorMethod ? code.slice(constructorMethod.start, constructorMethod.end) : '';
  // 保活依赖 _composerDataService 判断生成中与草稿, 缺失则不改
  if (!constructorSource.includes('this._composerDataService='))
    return { status: 'unexpected-shape', code };
  const insertIndex = constructorMethod.value.body.end - 1;
  // 前导分号兼容构造函数末句无分号
  const exportStatement = `;${COMPOSER_CHAT_REF_MARKER}globalThis.__byokComposerChat=this`;
  return { status: 'patched', code: code.slice(0, insertIndex) + exportStatement + code.slice(insertIndex) };
}

export function patchComposerChatRef(paths, log) {
  log?.('[composer-chat-ref] Exposing the composer chat service...');
  const modifiedWorkbenchFiles = [];
  for (const [workbenchFile, label] of [[paths.workbenchJs, 'desktop'], [paths.glassJs, 'glass']]) {
    if (!existsSync(workbenchFile)) continue;
    const rewrite = rewriteComposerChatRef(readFileSync(workbenchFile, 'utf-8'));
    if (rewrite.status === 'already-patched') {
      log?.(`  ${label}: already patched`);
      continue;
    }
    if (rewrite.status !== 'patched') {
      log?.(`  ${label}: WARNING: composer chat service not found (${rewrite.status}), skipping`);
      continue;
    }
    createBackup(workbenchFile, 'inject', log);
    writeFileSync(workbenchFile, rewrite.code);
    modifiedWorkbenchFiles.push(workbenchFile);
    log?.(`  ${label}: patched`);
  }
  if (modifiedWorkbenchFiles.length > 0) updateChecksums(paths, modifiedWorkbenchFiles, 'inject', log);
  log?.('[composer-chat-ref] Done');
}
