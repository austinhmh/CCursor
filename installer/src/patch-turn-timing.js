/**
 * 转录区 Worked for 改为按整轮计时 (两个 workbench bundle)
 *
 * 客户端用 durationMetadataBySourceId (bubbleId → {startMs, completedAtMs}) 计算时间戳提示和折叠头的 Worked for,
 * 口径是“第一条工作气泡 → 该轮最后一条 assistant 文本”。被打断、没有最终回答的轮次会把中途文本当成终点,
 * 之后的工具调用和思考都不计。
 *
 * 修补: 构建这张表的函数返回前, 把每轮第一条 AI 气泡的 startMs 改成用户发送时刻, completedAtMs 改成该轮最后一次活动
 * (气泡开始/完成时刻、思考结束时刻, 以及服务端从 run 开始累计的 turnDurationMs), 原生算法据此算出“用户发送 → 最后活动”。
 * 轮次边界与客户端一致: 非 steer、非模拟消息的用户气泡开启新一轮。
 *
 * 定位: `?.includeRoutedModelLabel??!0,` 由属性名组成, 不随压缩改名; 用 acorn 校验函数形态后只替换末尾的 return。
 * 找不到或不唯一时跳过并告警, 保持原生行为。备份沿用 inject 的 tag, 理由同 patch-idle-killer.js。
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import * as acorn from 'acorn';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';

const DURATION_METADATA_ANCHOR = '?.includeRoutedModelLabel??!0,';
const TURN_WORK_TIMING_MARKER = '/*BYOK-TURN-WORK-TIMING*/';
// 运行在 renderer: headers 是按会话顺序的气泡头, durationMetadata 是原函数构建好的 Map
const TURN_WORK_TIMING_ADJUSTER = TURN_WORK_TIMING_MARKER
  + '(function(headers,durationMetadata){'
  + 'var turnStartMs,turnEndMs,turnFirstAiBubbleId;'
  + 'function finishTurn(){'
  + 'if(turnStartMs===void 0||turnFirstAiBubbleId===void 0||!(turnEndMs>turnStartMs))return;'
  + 'durationMetadata.set(turnFirstAiBubbleId,Object.assign({},durationMetadata.get(turnFirstAiBubbleId),{startMs:turnStartMs,completedAtMs:turnEndMs}))'
  + '}'
  + 'for(var headerIndex=0;headerIndex<headers.length;headerIndex++){'
  + 'var header=headers[headerIndex];if(!header)continue;var grouping=header.grouping||{};'
  + 'if(header.type===1&&grouping.isSteer!==true&&grouping.isSimulatedMsg!==true){'
  + 'finishTurn();var humanEntry=durationMetadata.get(header.bubbleId);'
  + 'turnStartMs=humanEntry&&humanEntry.startMs;turnEndMs=turnStartMs;turnFirstAiBubbleId=void 0;continue'
  + '}'
  + 'if(turnStartMs===void 0)continue;'
  + 'var bubbleEntry=durationMetadata.get(header.bubbleId);'
  + 'if(turnFirstAiBubbleId===void 0&&header.type===2&&bubbleEntry)turnFirstAiBubbleId=header.bubbleId;'
  + 'if(bubbleEntry&&bubbleEntry.startMs>turnEndMs)turnEndMs=bubbleEntry.startMs;'
  + 'if(bubbleEntry&&bubbleEntry.completedAtMs>turnEndMs)turnEndMs=bubbleEntry.completedAtMs;'
  + 'if(bubbleEntry&&grouping.thinkingDurationMs>0&&bubbleEntry.startMs+grouping.thinkingDurationMs>turnEndMs)turnEndMs=bubbleEntry.startMs+grouping.thinkingDurationMs;'
  + 'if(grouping.turnDurationMs>turnEndMs-turnStartMs)turnEndMs=turnStartMs+grouping.turnDurationMs'
  + '}'
  + 'finishTurn();return durationMetadata'
  + '})';

/** 改写单个 workbench 源码; 单独导出, 测试可直接喂源码片段 */
export function rewriteTurnWorkTiming(workbenchCode) {
  if (workbenchCode.includes(TURN_WORK_TIMING_MARKER))
    return { status: 'already-patched', code: workbenchCode };
  const anchorIndex = workbenchCode.indexOf(DURATION_METADATA_ANCHOR);
  if (anchorIndex === -1 || workbenchCode.indexOf(DURATION_METADATA_ANCHOR, anchorIndex + 1) !== -1)
    return { status: 'anchor-not-unique', code: workbenchCode };
  const functionStart = workbenchCode.lastIndexOf('function ', anchorIndex);
  if (functionStart === -1 || anchorIndex - functionStart > 200)
    return { status: 'function-not-found', code: workbenchCode };

  let builderFunction;
  try {
    builderFunction = acorn.parseExpressionAt(workbenchCode, functionStart, { ecmaVersion: 2022 });
  }
  catch {
    return { status: 'function-not-found', code: workbenchCode };
  }
  const bodyStatements = builderFunction.body?.body ?? [];
  const returnStatement = bodyStatements[bodyStatements.length - 1];
  const headersParameter = builderFunction.params?.[0];
  if (builderFunction.type !== 'FunctionExpression' || builderFunction.params.length !== 2 || headersParameter.type !== 'Identifier'
    || returnStatement?.type !== 'ReturnStatement' || returnStatement.argument?.type !== 'Identifier')
    return { status: 'unexpected-shape', code: workbenchCode };

  const patchedReturn = `return ${TURN_WORK_TIMING_ADJUSTER}(${headersParameter.name},${returnStatement.argument.name})`;
  return {
    status: 'patched',
    code: workbenchCode.slice(0, returnStatement.start) + patchedReturn + workbenchCode.slice(returnStatement.end),
  };
}

export function patchTurnWorkTiming(paths, log) {
  log?.('[turn-timing] Measuring Worked for over the whole turn...');

  const modifiedWorkbenchFiles = [];
  for (const [workbenchFile, label] of [[paths.workbenchJs, 'desktop'], [paths.glassJs, 'glass']]) {
    if (!existsSync(workbenchFile)) continue;
    const rewrite = rewriteTurnWorkTiming(readFileSync(workbenchFile, 'utf-8'));
    if (rewrite.status === 'already-patched') {
      log?.(`  ${label}: already patched`);
      continue;
    }
    if (rewrite.status !== 'patched') {
      log?.(`  ${label}: WARNING: duration metadata builder not found (${rewrite.status}), skipping`);
      continue;
    }
    createBackup(workbenchFile, 'inject', log);
    writeFileSync(workbenchFile, rewrite.code);
    modifiedWorkbenchFiles.push(workbenchFile);
    log?.(`  ${label}: patched`);
  }

  if (modifiedWorkbenchFiles.length > 0) updateChecksums(paths, modifiedWorkbenchFiles, 'inject', log);
  log?.('[turn-timing] Done');
}
