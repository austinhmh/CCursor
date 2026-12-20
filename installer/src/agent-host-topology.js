/**
 * Agent Host 拓扑守卫 (Cursor 3.13+, renderer: desktop + glass).
 *
 * Cursor 在窗口启动时决定一次 agent 拓扑 (CursorAgentHostEnablementService):
 *   this._agentHostEnabled = (cursor_agent_host gate || 私有推理 || 本地 token) && 远端工作区策略
 *   - true  → extension-host 实现: 由 cursor-agent-host 扩展执行 turn
 *   - false → legacy 实现: 经本地 cursor-always-local 发出 RunSSE (Cursor++ 可拦截)
 * 开关与 cursor-agent-host 扩展同在 3.13.25 引入; gate 内置默认 false, 由服务端 Statsig 灰度开启 (3.23 前后)。
 * 3.32.10 起字段改名为 _topologyEnabled, 远端工作区策略移到 isCursorAgentHostEnabled() 里判断。
 *
 * 远端工作区 (Remote-SSH / WSL / Dev Container) 的问题 (PR #33):
 *   cursor-agent-host 未声明 extensionKind → 默认 workspace → 在远端扩展宿主运行。
 *   installer 只能修补本地 app, 远端 ~/.cursor-server 里的 agent host 不经任何 BYOK 路由,
 *   且远端的 127.0.0.1 也不是本机 BYOK server —— BYOK 模型名被直发官方, 返回
 *   ERROR_BAD_MODEL_NAME。3.32.10 的远端 agent host 走 local loop 时会经本地客户端转发
 *   RunInference: BidiAppend 命中白名单到达 BYOK server, 但不是 AgentClientMessage, 返回 400。
 *   拓扑为 false 时 Cursor 直接不启动 cursor-agent-host 扩展
 *   (扩展过滤器 cursorAgentHostEnabled), turn 回到本地 legacy 链路。
 *
 * 改写: 把赋值右侧交给 hook payload 的 __byokAgentHostTopology 决定 (见 patch-inject.js),
 * 仅「(远端窗口 或 Agents Window) + BYOK 开」时返回 false; 本地 IDE 窗口与 BYOK 关闭时原值不变。
 * Agents Window 里该服务是整窗单例 (3.32.10: Ft(LT,…,0,1)), 本地根工作区算出的拓扑会原样用于
 * 之后挂载的 Remote-SSH 工作区, 宿主窗口的 remoteAuthority 又恒为空, 所以只能按窗口类型整窗决定。
 *
 *   this._agentHostEnabled=RHS
 *   ⇒ this._agentHostEnabled=(globalThis.__byokAgentHostTopology?globalThis.__byokAgentHostTopology(RHS):RHS)
 *
 * Cursor 紧随其后的日志 "effective agent-host topology is …" 读取的是改写后的最终值,
 * renderer.log 如实反映守卫的决定。
 *
 * 定位手法来自 PR #33 (rainoffallingstar): 唯一赋值点 + acorn.parseExpressionAt 精确框出 RHS
 * (`this.X=RHS,t.info(...)` 会被解析为 SequenceExpression, 取首项才不会吞掉后续日志调用)。
 * 不做整文件 parse (workbench 40MB+, 单次 10s 以上), 改写后对替换区域局部重新解析校验。
 */
import * as acorn from 'acorn';

export const TOPOLOGY_MARKER = '__byokAgentHostTopology';
const ASSIGN_PATTERN = 'this\\._(?:agentHostEnabled|topologyEnabled)=';
const ASSIGN_RE = new RegExp(`${ASSIGN_PATTERN}(?!=)`, 'g');
const GUARDED_RE = new RegExp(`${ASSIGN_PATTERN}\\(/\\*${TOPOLOGY_MARKER}\\*/`);
// 服务的日志前缀。字段名会随版本变, 有服务却找不到赋值点时必须报错, 不能当作 pre-3.13 跳过。
const SERVICE_FINGERPRINT = '[CursorAgentHostEnablementService]';

function parseExpressionAt(source, offset, label, preserveParens = false) {
  try {
    let node = acorn.parseExpressionAt(source, offset, { ecmaVersion: 'latest', sourceType: 'module', preserveParens });
    if (node.type === 'SequenceExpression') node = node.expressions[0];
    return node;
  }
  catch (error) {
    throw new Error(`${label}: agent host topology RHS parse failed at ${offset}: ${error.message}`);
  }
}

/** 该 bundle 是否带拓扑开关 (pre-3.13 无) */
export function hasAgentHostTopology(source) {
  return source.includes(SERVICE_FINGERPRINT) || source.search(ASSIGN_RE) !== -1;
}

export function isAgentHostTopologyGuarded(source) {
  return GUARDED_RE.test(source);
}

/**
 * 定位唯一赋值点的 RHS。找不到 / 多处赋值 / RHS 形态异常 → 抛错 (fail closed: 版本改写了判定, 需要更新 installer)。
 * @returns {{ start: number, end: number, rhs: string }}
 */
export function locateTopologyRhs(source, label) {
  const assignments = [...source.matchAll(ASSIGN_RE)];
  if (assignments.length === 0) {
    throw new Error(`${label}: agent host topology assignment not found (shape changed; installer needs update)`);
  }
  if (assignments.length > 1) {
    throw new Error(`${label}: multiple agent host topology assignments (shape changed; installer needs update)`);
  }
  const start = assignments[0].index + assignments[0][0].length;
  const node = parseExpressionAt(source, start, label);
  const rhs = source.slice(start, node.end);
  // 压缩产物里 RHS 是几个局部变量的布尔组合; 过长或跨行说明定位偏了, 宁可不改
  if (!rhs || rhs.length > 200 || rhs.includes('\n')) {
    throw new Error(`${label}: agent host topology RHS looks wrong ("${rhs.slice(0, 60)}")`);
  }
  return { start, end: node.end, rhs };
}

/**
 * @returns {{ source: string, changed: boolean, rhs?: string }}
 */
export function guardAgentHostTopology(source, label) {
  if (!hasAgentHostTopology(source) || isAgentHostTopologyGuarded(source)) return { source, changed: false };
  const { start, end, rhs } = locateTopologyRhs(source, label);
  const wrapped = `(/*${TOPOLOGY_MARKER}*/globalThis.${TOPOLOGY_MARKER}?globalThis.${TOPOLOGY_MARKER}(${rhs}):${rhs})`;
  const out = source.slice(0, start) + wrapped + source.slice(end);
  // 局部校验: 同一位置重新解析应恰好覆盖 wrapped, 后续代码 (日志调用) 原样保留
  const verify = parseExpressionAt(out, start, `${label} (topology guarded)`, true);
  if (verify.end !== start + wrapped.length || verify.expression?.type !== 'ConditionalExpression') {
    throw new Error(`${label}: agent host topology guard verification failed`);
  }
  return { source: out, changed: true, rhs };
}
