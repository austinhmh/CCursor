/**
 * 转录区页脚展开日期、Worked for 与整轮用量 (workbench.anysphere-ui.js)
 *
 * 客户端只显示相对时间, 日期和 Worked for 挂在它的 tooltip 属性上。
 *
 * 修补两处:
 *   1. 操作栏容器加 data-byok-turn-ids, 值为该轮用户气泡 id (= 服务端 turn_usage.turn_id)
 *   2. 时间戳节点的 children 由相对时间改为 [日期, Worked for, 用量占位 span, 相对时间]
 * 占位 span 由 patch-inject.js 的 renderer hook 填充; 它没有 React children, 填充内容不会被重渲染覆盖。
 *
 * 定位: rootClass 字面量不随压缩改名, 变量名从 props 解构中读取, 用 acorn 校验形态。
 * 找不到、不唯一或形态不符时跳过并告警, 保持原生行为。备份沿用 inject 的 tag。
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';

// 占位节点类名, 与 patch-inject.js 的选择器一致, 兼作已修补标记
const FOOTER_MARKER = 'byok-turn-usage';
const TRAILING_ANCHOR = 'rootClass:"agent-transcript-turn-actions-trailing"';
const TIMESTAMP_ANCHOR = 'rootClass:"agent-transcript-turn-actions-timestamp"';

function propertyKey(property) {
  return property.type === 'Property' ? property.key.name ?? property.key.value : undefined;
}

function parseEnclosingFunction(code, anchor) {
  const anchorIndex = code.indexOf(anchor);
  if (anchorIndex === -1 || code.indexOf(anchor, anchorIndex + 1) !== -1) return null;
  const functionStart = code.lastIndexOf('function ', anchorIndex);
  if (functionStart === -1) return null;
  try {
    const functionNode = acorn.parseExpressionAt(code, functionStart, { ecmaVersion: 2022 });
    return functionNode.type === 'FunctionExpression' && functionNode.end > anchorIndex ? functionNode : null;
  }
  catch {
    return null;
  }
}

/** props 解构 `{propertyName: local}` 中的局部变量名 */
function findBoundName(functionNode, propertyName) {
  let boundName;
  walk.simple(functionNode, {
    ObjectPattern(pattern) {
      for (const property of pattern.properties) {
        if (propertyKey(property) === propertyName && property.value.type === 'Identifier')
          boundName = property.value.name;
      }
    },
  });
  return boundName;
}

function findElementCalls(functionNode, matches) {
  const elementCalls = [];
  walk.simple(functionNode, {
    CallExpression(call) {
      if (call.arguments[1]?.type === 'ObjectExpression' && matches(call.arguments[0], call.arguments[1].properties))
        elementCalls.push(call);
    },
  });
  return elementCalls;
}

/** 改写单个源码; 单独导出, 测试可直接喂源码片段 */
export function rewriteTurnFooter(code) {
  if (code.includes(FOOTER_MARKER)) return { status: 'already-patched', code };
  const trailingFunction = parseEnclosingFunction(code, TRAILING_ANCHOR);
  const timestampFunction = parseEnclosingFunction(code, TIMESTAMP_ANCHOR);
  if (!trailingFunction || !timestampFunction) return { status: 'anchor-not-unique', code };

  const trailingCalls = findElementCalls(trailingFunction, (elementType, properties) => elementType.value === 'div'
    && properties.some(property => property.type === 'SpreadElement' && code.slice(property.start, property.end).includes(TRAILING_ANCHOR)));
  const timestampCalls = findElementCalls(timestampFunction, (_elementType, properties) =>
    ['aria-label', 'rootStyle', 'children'].every(key => properties.some(property => propertyKey(property) === key)));
  const rowName = findBoundName(trailingFunction, 'row');
  const titleName = findBoundName(timestampFunction, 'timestampTitle');
  const subtitleName = findBoundName(timestampFunction, 'timestampSubtitle');
  if (trailingCalls.length !== 1 || timestampCalls.length !== 1 || !rowName || !titleName || !subtitleName)
    return { status: 'unexpected-shape', code };

  const trailingProps = trailingCalls[0].arguments[1];
  const timestampCall = timestampCalls[0];
  const relativeTime = timestampCall.arguments[1].properties.find(property => propertyKey(property) === 'children').value;
  if (timestampCall.callee.type !== 'Identifier' || relativeTime.type !== 'Identifier')
    return { status: 'unexpected-shape', code };

  const jsxName = timestampCall.callee.name;
  const edits = [
    {
      start: trailingProps.start + 1,
      end: trailingProps.start + 1,
      text: `"data-byok-turn-ids":[${rowName}.humanBubbleId].concat(${rowName}.continuationHumanBubbleIds||[]).filter(Boolean).join(" "),`,
    },
    {
      start: relativeTime.start,
      end: relativeTime.end,
      text: `[${titleName}," \\u00B7 ",${subtitleName}?${subtitleName}+" \\u00B7 ":"",${jsxName}("span",{className:"${FOOTER_MARKER}"},"${FOOTER_MARKER}"),${relativeTime.name}]`,
    },
  ];
  // 从后向前替换, 前面的偏移不受影响
  edits.sort((left, right) => right.start - left.start);
  const patchedCode = edits.reduce((current, edit) => current.slice(0, edit.start) + edit.text + current.slice(edit.end), code);
  return { status: 'patched', code: patchedCode };
}

export function patchTurnFooter(paths, log) {
  log?.('[turn-footer] Expanding the turn footer...');
  if (!existsSync(paths.uiJs)) {
    log?.('  workbench.anysphere-ui.js not found, skipping');
    return;
  }
  const rewrite = rewriteTurnFooter(readFileSync(paths.uiJs, 'utf-8'));
  if (rewrite.status === 'already-patched') {
    log?.('  already patched');
    return;
  }
  if (rewrite.status !== 'patched') {
    log?.(`  WARNING: turn footer components not found (${rewrite.status}), skipping`);
    return;
  }
  createBackup(paths.uiJs, 'inject', log);
  writeFileSync(paths.uiJs, rewrite.code);
  updateChecksums(paths, [paths.uiJs], 'inject', log);
  log?.('[turn-footer] Done');
}
