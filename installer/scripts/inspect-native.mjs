import { open, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildReport, DEFAULT_SYMBOLS, inspectSource, MAX_SOURCE_BYTES } from './native-source-report.mjs';

const USAGE = [
  'Usage: node inspect-native.mjs --file <path> [options]',
  '--symbol <name>              Repeat to select exact symbols; default: four control entry names.',
  '--source-type module|script  Strict parser mode; default: module.',
  '--kind all|definition|call   Index filter; default: all.',
  '--offset <integer>           Index or fragment page offset; default: 0.',
  '--limit <1..50>              Maximum records or fragments; default: 20.',
  '--match <id>                 Extract one occurrence listed by index mode.',
  '--expected-sha256 <hash>     Required with --match; copy it from the index.',
  '--section <name>             match, signature, class, constructor, enclosing, enclosing_2, etc.',
  '--width <2..240>             Source code units per fragment; default: 160.',
  '--help                      Show usage; do not open a file.',
  'Exit codes: 0 success, 1 input/parse/report error, 2 empty selected index.',
].join('\n');

function parseOptions(argumentList) {
  const options = {
    symbolNames: [], sourceType: 'module', kind: 'all', offset: 0, limit: 20, fragmentWidth: 160, section: 'match',
  };
  const valueFlags = new Map([
    ['--file', 'filePath'],
    ['--source-type', 'sourceType'],
    ['--kind', 'kind'],
    ['--offset', 'offset'],
    ['--limit', 'limit'],
    ['--match', 'matchId'],
    ['--section', 'section'],
    ['--expected-sha256', 'expectedSha256'],
    ['--width', 'fragmentWidth'],
  ]);
  const numericOptions = new Map([
    ['offset', [0, Number.MAX_SAFE_INTEGER]],
    ['limit', [1, 50]],
    ['fragmentWidth', [2, 240]],
  ]);
  const seenFlags = new Set();
  for (let argumentIndex = 0; argumentIndex < argumentList.length; argumentIndex++) {
    const flag = argumentList[argumentIndex];
    if (flag === '--help') { options.help = true; continue; }
    if (flag !== '--symbol' && !valueFlags.has(flag)) throw new Error(`Unknown option: ${flag}`);
    if (flag !== '--symbol' && seenFlags.has(flag)) throw new Error(`Duplicate option: ${flag}`);
    const value = argumentList[++argumentIndex];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    if (flag === '--symbol') { options.symbolNames.push(value); continue; }
    seenFlags.add(flag);
    const propertyName = valueFlags.get(flag);
    if (numericOptions.has(propertyName)) {
      const numericValue = Number(value);
      const [minimum, maximum] = numericOptions.get(propertyName);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(numericValue) || numericValue < minimum || numericValue > maximum) {
        throw new Error(`Invalid integer for ${flag}`);
      }
      options[propertyName] = numericValue;
    } else {
      options[propertyName] = value;
    }
  }
  if (!options.help && !options.filePath) throw new Error('--file is required');
  if (!['module', 'script'].includes(options.sourceType)) throw new Error('sourceType must be module or script');
  if (!['all', 'definition', 'call'].includes(options.kind)) throw new Error('kind must be all, definition or call');
  if (seenFlags.has('--section') && !options.matchId) throw new Error('--section requires --match');
  if (options.matchId && !options.expectedSha256) throw new Error('--match requires --expected-sha256');
  if (options.symbolNames.length === 0) options.symbolNames = [...DEFAULT_SYMBOLS];
  return options;
}

async function readSourceSnapshot(filePath) {
  const absolutePath = resolve(filePath);
  const fileHandle = await open(absolutePath, 'r');
  try {
    const beforeRead = await fileHandle.stat();
    if (!beforeRead.isFile()) throw new Error('Input must be a regular file');
    if (beforeRead.size > MAX_SOURCE_BYTES) throw new Error('Input exceeds the 128 MiB limit');
    const fileBytes = await fileHandle.readFile();
    const afterRead = await fileHandle.stat();
    const currentPath = await stat(absolutePath);
    // This detects ordinary in-place writes and path replacement, not an OS snapshot lock.
    const changedDuringRead = [afterRead, currentPath].some(fileState => (
      beforeRead.size !== fileState.size || beforeRead.mtimeMs !== fileState.mtimeMs
      || beforeRead.ctimeMs !== fileState.ctimeMs || beforeRead.ino !== fileState.ino
      || beforeRead.dev !== fileState.dev
    )) || fileBytes.length !== afterRead.size;
    if (changedDuringRead) throw new Error('Input changed while reading; retry against a stable file');
    if (fileBytes.length > MAX_SOURCE_BYTES) throw new Error('Input grew beyond the 128 MiB limit');
    const sourceText = fileBytes.toString('utf8');
    if (!Buffer.from(sourceText, 'utf8').equals(fileBytes)) throw new Error('Input is not lossless UTF-8');
    return { absolutePath, sourceText, size: fileBytes.length, modifiedAt: afterRead.mtime.toISOString() };
  } finally {
    await fileHandle.close();
  }
}

async function runCli(argumentList) {
  const options = parseOptions(argumentList);
  if (options.help) { process.stdout.write(`${USAGE}\n`); return; }
  const snapshot = await readSourceSnapshot(options.filePath);
  const inspection = inspectSource(snapshot.sourceText, options.symbolNames, options.sourceType);
  const page = buildReport(snapshot.sourceText, inspection, options);
  const report = { file: { path: snapshot.absolutePath, bytes: snapshot.size, modifiedAt: snapshot.modifiedAt }, ...page };
  const output = `${JSON.stringify(report, null, 2)}\n`;
  await new Promise((resolveWrite, rejectWrite) => {
    process.stdout.write(output, error => error ? rejectWrite(error) : resolveWrite());
  });
  process.exitCode = page.mode === 'index' && page.total === 0 ? 2 : 0;
}

runCli(process.argv.slice(2)).catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ error: message.slice(0, 2000) })}\n`);
  process.exitCode = 1;
});
