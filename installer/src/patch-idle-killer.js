/**
 * 关闭 Cursor 的空闲扩展进程回收 (workbench 里的 IdleTimeContribution)
 *
 * 本地窗口失焦、连续空闲达到阈值 (statsig idle_extension_host_killer_config, 日志里是 30 分钟)
 * 且可用内存低于阈值 (日志里是 10%) 时, Cursor 会 hardStopLocalExtensionHosts() 停掉这个窗口的扩展进程。
 * BYOK 服务端只跑在其中一个窗口的扩展进程里, 它被停掉时其他窗口正在跑的回合会一起断流;
 * 回收前的 describeActiveAgentWork() 只检查本窗口的 AI 生成, 看不到这种跨窗口占用。
 *
 * 修补: 让 maybeStopExtensionHostsForIdle() 一进入就返回。它是两个 workbench 里
 * hardStopLocalExtensionHosts() 唯一的调用方; 方法名是属性名, 不会被压缩改名。
 *
 * 备份沿用 inject 的 tag: 两者都只改这两个 workbench 文件, inject 的备份就是原始文件,
 * uninstall 恢复 inject 组时一并还原, 不必再多复制一份约 80MB 的备份。
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';

const IDLE_STOP_METHOD_ENTRY = 'async maybeStopExtensionHostsForIdle(){';
const KEEP_EXTENSION_HOSTS_GUARD = '/*BYOK-KEEP-EXTENSION-HOSTS*/return;';

export function patchIdleKiller(paths, log) {
  log?.('[idle-killer] Disabling idle extension host stop...');

  const modifiedWorkbenchFiles = [];
  for (const [workbenchFile, label] of [[paths.workbenchJs, 'desktop'], [paths.glassJs, 'glass']]) {
    if (!existsSync(workbenchFile)) continue;
    const workbenchCode = readFileSync(workbenchFile, 'utf-8');
    if (workbenchCode.includes(IDLE_STOP_METHOD_ENTRY + KEEP_EXTENSION_HOSTS_GUARD)) {
      log?.(`  ${label}: already disabled`);
      continue;
    }
    if (!workbenchCode.includes(IDLE_STOP_METHOD_ENTRY)) {
      log?.(`  ${label}: WARNING: maybeStopExtensionHostsForIdle() not found, skipping`);
      continue;
    }
    createBackup(workbenchFile, 'inject', log);
    writeFileSync(workbenchFile, workbenchCode.replaceAll(IDLE_STOP_METHOD_ENTRY, IDLE_STOP_METHOD_ENTRY + KEEP_EXTENSION_HOSTS_GUARD));
    modifiedWorkbenchFiles.push(workbenchFile);
    log?.(`  ${label}: disabled`);
  }

  if (modifiedWorkbenchFiles.length > 0) updateChecksums(paths, modifiedWorkbenchFiles, 'inject', log);
  log?.('[idle-killer] Done');
}
