import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildReport, inspectSource } from './native-source-report.mjs';

test('separates real definitions from comments, strings and call sites', () => {
  const sourceText = [
    '// async submitChatMaybeAbortCurrent(fake) {}',
    'const misleading = "stopChat(fake) {}";',
    'class ComposerChatService {',
    '  constructor(composerDataService) { this.composerDataService = composerDataService; }',
    '  async submitChatMaybeAbortCurrent(composerId, text, options = {}) { return this.submitChat(composerId, text, options); }',
    '  stopChat(handle, reason = "user_stopped_generation") { return reason; }',
    '}',
    'service.submitChatMaybeAbortCurrent("conversation", "hello");',
  ].join('\n');
  const inspection = inspectSource(sourceText, ['submitChatMaybeAbortCurrent', 'stopChat']);
  assert.equal(inspection.matches.filter(match => match.kind === 'definition').length, 2);
  assert.equal(inspection.matches.filter(match => match.kind === 'call').length, 1);
  const definition = inspection.matches.find(match => match.symbol === 'submitChatMaybeAbortCurrent' && match.kind === 'definition');
  assert.ok(definition);
  assert.equal(definition.ownerName, 'ComposerChatService');
  assert.deepEqual(definition.functionShape, { async: true, generator: false, parameterCount: 3, bodyType: 'BlockStatement' });
  const signature = definition.sections.signature;
  assert.equal(sourceText.slice(signature.start, signature.end), 'async submitChatMaybeAbortCurrent(composerId, text, options = {}) ');
  assert.match(sourceText.slice(definition.sections.constructor.start, definition.sections.constructor.end), /this\.composerDataService = composerDataService/);
});

test('reconstructs a long method beyond the normal tool line limit across all pages', () => {
  const methodSource = `async submitChatMaybeAbortCurrent(composerId, text) { return "${'payload'.repeat(1000)}"; }`;
  const sourceText = `const banner = "${'prefix'.repeat(20000)}"; class LongService { ${methodSource} }`;
  const inspection = inspectSource(sourceText, ['submitChatMaybeAbortCurrent']);
  const definition = inspection.matches.find(match => match.kind === 'definition');
  assert.ok(definition.sections.match.start > 100000);
  const recoveredFragments = [];
  let offset = 0;
  do {
    const page = buildReport(sourceText, inspection, {
      matchId: definition.id, expectedSha256: inspection.sourceSha256,
      section: 'match', offset, limit: 7, fragmentWidth: 80,
    });
    assert.ok(page.fragments.length <= 7);
    for (const fragment of page.fragments) {
      assert.ok(fragment.text.length <= 80);
      assert.equal(fragment.text, sourceText.slice(fragment.start, fragment.end));
      recoveredFragments.push(fragment.text);
    }
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(recoveredFragments.join(''), methodSource);
});

test('handles literal computed names, regex braces, templates and optional calls', () => {
  const sourceText = [
    'const handlers = { ["acceptToolCall"]: async (toolCallId) => ({ pattern: /[{}]/, text: `literal { ${toolCallId} }` }) };',
    'handlers?.["acceptToolCall"]?.("tool-1");',
  ].join('\n');
  const inspection = inspectSource(sourceText, ['acceptToolCall']);
  assert.equal(inspection.summary[0].definitions, 1);
  assert.equal(inspection.summary[0].calls, 1);
  const definition = inspection.matches.find(match => match.kind === 'definition');
  assert.equal(definition.functionShape.bodyType, 'ObjectExpression');
  assert.equal(definition.ownerName, null);
});

test('supports declared, variable, assigned and class-field functions', () => {
  const sourceText = [
    'function stopChat(handle) { return handle; }',
    'const acceptToolCall = (toolCallId) => toolCallId;',
    'controller.rejectToolCall = function (toolCallId) { return toolCallId; };',
    'class Controls { submitChatMaybeAbortCurrent = async (composerId) => composerId; }',
  ].join('\n');
  const inspection = inspectSource(sourceText);
  assert.equal(inspection.matches.length, 4);
  assert.ok(inspection.summary.every(entry => entry.definitions === 1 && entry.calls === 0));
});

test('distinguishes identical names and records assigned class owners and module wrappers', () => {
  const sourceText = 'register({"source/controller.js"() { FirstController = class { stopChat() {} }; const SecondController = class { stopChat() {} }; }});';
  const inspection = inspectSource(sourceText, ['stopChat']);
  assert.equal(new Set(inspection.matches.map(match => match.id)).size, 2);
  assert.deepEqual(inspection.matches.map(match => match.ownerName), ['FirstController', 'SecondController']);
  assert.ok(inspection.matches.every(match => match.bundleWrapperKey === 'source/controller.js'));
});

test('records constructor call sites with their factory context without instantiating them', () => {
  const sourceText = 'function acquire(runtime) { return new NativeLease(runtime); }';
  const inspection = inspectSource(sourceText, ['NativeLease']);
  const invocation = inspection.matches[0];
  assert.equal(invocation.kind, 'call');
  assert.equal(invocation.syntax, 'NewExpression');
  assert.equal(inspection.summary[0].status, 'calls_only');
  assert.equal(sourceText.slice(invocation.sections.enclosing.start, invocation.sections.enclosing.end), sourceText);
});

test('reports calls-only and missing symbols without guessing dynamic property names', () => {
  const sourceText = 'controller.stopChat(handle); controller[methodName](handle); controller["accept" + "ToolCall"](handle);';
  const inspection = inspectSource(sourceText, ['stopChat', 'acceptToolCall']);
  assert.deepEqual(inspection.summary, [
    { symbol: 'stopChat', definitions: 0, calls: 1, status: 'calls_only' },
    { symbol: 'acceptToolCall', definitions: 0, calls: 0, status: 'not_found' },
  ]);
  assert.equal(buildReport(sourceText, inspection, { kind: 'definition' }).total, 0);
});

test('preserves UTF-16 offsets, original CRLF lines and surrogate pairs', () => {
  const unicodeCharacter = String.fromCodePoint(0x1f680);
  const sourceText = `const marker = "${unicodeCharacter}";\r\nclass Controls {\r\n  stopChat() { return "${unicodeCharacter.repeat(5)}"; }\r\n}\u2028`;
  const inspection = inspectSource(sourceText, ['stopChat']);
  const definition = inspection.matches[0];
  assert.equal(definition.sections.match.startLine, 3);
  assert.equal(definition.sections.match.startColumn, 2);
  assert.equal(definition.sections.match.start, sourceText.indexOf('stopChat'));
  assert.ok(Buffer.byteLength(sourceText.slice(0, definition.sections.match.start), 'utf8') > definition.sections.match.start);
  const page = buildReport(sourceText, inspection, {
    matchId: definition.id, expectedSha256: inspection.sourceSha256, fragmentWidth: 2, limit: 50,
  });
  assert.equal(page.nextOffset, null);
  assert.equal(page.fragments.map(fragment => fragment.text).join(''), sourceText.slice(definition.sections.match.start, definition.sections.match.end));
  for (const fragment of page.fragments) {
    const lastCode = fragment.text.charCodeAt(fragment.text.length - 1);
    const nextCode = sourceText.charCodeAt(fragment.end);
    const splitPair = lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff;
    assert.equal(splitPair, false);
  }
});

test('exposes nested callable context without inventing a constructor', () => {
  const sourceText = 'class Caller { run() { const onAccept = () => controller.acceptToolCall("tool-1"); return onAccept; } }';
  const inspection = inspectSource(sourceText, ['acceptToolCall']);
  const invocation = inspection.matches[0];
  assert.equal(invocation.enclosingCount, 2);
  assert.match(sourceText.slice(invocation.sections.enclosing.start, invocation.sections.enclosing.end), /^onAccept =/);
  assert.match(sourceText.slice(invocation.sections.enclosing_2.start, invocation.sections.enclosing_2.end), /^run\(\)/);
  assert.throws(() => buildReport(sourceText, inspection, {
    matchId: invocation.id, expectedSha256: inspection.sourceSha256, section: 'constructor',
  }), /not available/);
});

test('requires an exact source hash for detail extraction', () => {
  const sourceText = 'class Controls { stopChat() {} }';
  const inspection = inspectSource(sourceText, ['stopChat']);
  const matchId = inspection.matches[0].id;
  assert.throws(() => buildReport(sourceText, inspection, { matchId }), /require expectedSha256/);
  assert.throws(() => buildReport(sourceText, inspection, { matchId, expectedSha256: '0'.repeat(64) }), /does not match/);
  assert.throws(() => buildReport(`${sourceText} `, inspection, { matchId, expectedSha256: inspection.sourceSha256 }), /Source changed/);
  assert.throws(() => buildReport(sourceText, inspection, {
    matchId: 'definition:stopChat@0', expectedSha256: inspection.sourceSha256,
  }), /Unknown match ID/);
});

test('validates page boundaries and exposes continuation metadata', () => {
  const sourceText = 'class Controls { stopChat() {} } service.stopChat();';
  const inspection = inspectSource(sourceText, ['stopChat']);
  const firstPage = buildReport(sourceText, inspection, { limit: 1 });
  assert.equal(firstPage.total, 2);
  assert.equal(firstPage.matches.length, 1);
  assert.equal(firstPage.nextOffset, 1);
  assert.equal(buildReport(sourceText, inspection, { offset: firstPage.nextOffset, limit: 1 }).nextOffset, null);
  assert.throws(() => buildReport(sourceText, inspection, { offset: 3 }), /past the available/);
  assert.throws(() => buildReport(sourceText, inspection, { limit: 0 }), /Invalid limit/);
  assert.throws(() => buildReport(sourceText, inspection, { fragmentWidth: 1 }), /Invalid fragmentWidth/);
  assert.throws(() => buildReport(sourceText, inspection, { offset: 0.5 }), /Invalid offset/);
  assert.throws(() => buildReport(sourceText, inspection, {
    matchId: inspection.matches[0].id, expectedSha256: inspection.sourceSha256, offset: 1000,
  }), /Fragment offset/);
});

test('does not resolve imports or execute the analyzed source', () => {
  const sourceText = [
    'import missingModule from "module-that-is-not-installed";',
    'throw new Error("target code must never execute");',
    'process.exit(99);',
    'class Controls { stopChat() { return missingModule; } }',
  ].join('\n');
  assert.equal(inspectSource(sourceText, ['stopChat']).summary[0].definitions, 1);
});

test('rejects incomplete syntax rather than returning a partial match', () => {
  assert.throws(() => inspectSource('class Controls { stopChat(', ['stopChat']), SyntaxError);
  assert.throws(() => inspectSource('class Controls {}', []), /1 to 32/);
  assert.throws(() => inspectSource('class Controls {}', [' stopChat']), /Invalid symbol name/);
  assert.throws(() => inspectSource('class Controls {}', ['stopChat'], 'typescript'), /sourceType/);
});

test('CLI help and invalid options do not require opening a target', () => {
  const cliPath = fileURLToPath(new URL('./inspect-native.mjs', import.meta.url));
  const helpResult = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.equal(helpResult.status, 0);
  assert.match(helpResult.stdout, /Usage:/);
  const invalidResult = spawnSync(process.execPath, [cliPath, '--file', '/nonexistent/cursor-bundle.js', '--limit', '0'], { encoding: 'utf8' });
  assert.equal(invalidResult.status, 1);
  assert.match(JSON.parse(invalidResult.stderr).error, /Invalid integer/);
  const missingHashResult = spawnSync(process.execPath, [cliPath, '--file', '/nonexistent/cursor-bundle.js', '--match', 'unversioned'], { encoding: 'utf8' });
  assert.equal(missingHashResult.status, 1);
  assert.match(JSON.parse(missingHashResult.stderr).error, /requires --expected-sha256/);
});
