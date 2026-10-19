import { createHash } from 'node:crypto';
import { parse } from 'acorn';
import { fullAncestor } from 'acorn-walk';

export const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_SYMBOLS = Object.freeze([
  'submitChatMaybeAbortCurrent',
  'stopChat',
  'acceptToolCall',
  'rejectToolCall',
]);

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const CLASS_TYPES = new Set(['ClassDeclaration', 'ClassExpression']);
const MEMBER_TYPES = new Set(['MethodDefinition', 'Property', 'PropertyDefinition']);
const MAX_MATCHES = 10000;
const MAX_ENCLOSING_SECTIONS = 8;
const PREVIEW_WIDTH = 96;

function readStaticKey(keyNode, computed) {
  if (!keyNode) return null;
  if (!computed && keyNode.type === 'Identifier') return keyNode.name;
  if (!computed && keyNode.type === 'PrivateIdentifier') return `#${keyNode.name}`;
  if (keyNode.type === 'Literal' && typeof keyNode.value === 'string') return keyNode.value;
  return null;
}

function readReferenceName(referenceNode) {
  let currentNode = referenceNode;
  while (currentNode?.type === 'ChainExpression') currentNode = currentNode.expression;
  if (currentNode?.type === 'Identifier') return currentNode.name;
  if (currentNode?.type === 'MemberExpression') return readStaticKey(currentNode.property, currentNode.computed);
  return null;
}

function buildLineStarts(sourceText) {
  const lineStarts = [0];
  for (let sourceOffset = 0; sourceOffset < sourceText.length; sourceOffset++) {
    const characterCode = sourceText.charCodeAt(sourceOffset);
    if (characterCode === 13) {
      if (sourceText.charCodeAt(sourceOffset + 1) === 10) sourceOffset++;
      lineStarts.push(sourceOffset + 1);
    } else if (characterCode === 10 || characterCode === 0x2028 || characterCode === 0x2029) {
      lineStarts.push(sourceOffset + 1);
    }
  }
  return lineStarts;
}

function locateOffset(lineStarts, sourceOffset) {
  let lowerIndex = 0;
  let upperIndex = lineStarts.length - 1;
  while (lowerIndex < upperIndex) {
    const middleIndex = Math.floor((lowerIndex + upperIndex + 1) / 2);
    if (lineStarts[middleIndex] <= sourceOffset) lowerIndex = middleIndex;
    else upperIndex = middleIndex - 1;
  }
  return { line: lowerIndex + 1, column: sourceOffset - lineStarts[lowerIndex] };
}

function describeRange(lineStarts, startOffset, endOffset) {
  const startPosition = locateOffset(lineStarts, startOffset);
  const endPosition = locateOffset(lineStarts, endOffset);
  return {
    start: startOffset,
    end: endOffset,
    startLine: startPosition.line,
    startColumn: startPosition.column,
    endLine: endPosition.line,
    endColumn: endPosition.column,
  };
}

function nextFragmentEnd(sourceText, startOffset, endOffset, width) {
  let fragmentEnd = Math.min(startOffset + width, endOffset);
  if (fragmentEnd < endOffset) {
    const previousCode = sourceText.charCodeAt(fragmentEnd - 1);
    const followingCode = sourceText.charCodeAt(fragmentEnd);
    const splitsSurrogatePair = previousCode >= 0xd800 && previousCode <= 0xdbff
      && followingCode >= 0xdc00 && followingCode <= 0xdfff;
    if (splitsSurrogatePair) fragmentEnd--;
  }
  return fragmentEnd;
}

export function inspectSource(sourceText, symbolNames = DEFAULT_SYMBOLS, sourceType = 'module') {
  if (typeof sourceText !== 'string') throw new TypeError('sourceText must be a string');
  if (!['module', 'script'].includes(sourceType)) throw new Error('sourceType must be module or script');
  if (!Array.isArray(symbolNames) || symbolNames.length === 0 || symbolNames.length > 32) {
    throw new Error('Provide 1 to 32 symbol names');
  }
  if (symbolNames.some(name => typeof name !== 'string' || name.length === 0 || name.length > 128 || name.trim() !== name)) {
    throw new Error('Invalid symbol name');
  }
  const sourceBytes = Buffer.byteLength(sourceText, 'utf8');
  if (sourceBytes > MAX_SOURCE_BYTES) throw new Error('Source exceeds the 128 MiB input limit');
  const requestedSymbols = [...new Set(symbolNames)];
  const requestedSet = new Set(requestedSymbols);
  const lineStarts = buildLineStarts(sourceText);
  const sourceSha256 = createHash('sha256').update(sourceText, 'utf8').digest('hex');
  const syntaxTree = parse(sourceText, { ecmaVersion: 'latest', sourceType, allowHashBang: true });
  const matches = [];

  fullAncestor(syntaxTree, (node, _state, ancestors) => {
    let symbolName = null;
    let kind = null;
    let functionNode = null;
    if (MEMBER_TYPES.has(node.type) && FUNCTION_TYPES.has(node.value?.type)) {
      symbolName = readStaticKey(node.key, node.computed);
      kind = 'definition';
      functionNode = node.value;
    } else if (node.type === 'FunctionDeclaration' && node.id) {
      symbolName = node.id.name;
      kind = 'definition';
      functionNode = node;
    } else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && FUNCTION_TYPES.has(node.init?.type)) {
      symbolName = node.id.name;
      kind = 'definition';
      functionNode = node.init;
    } else if (node.type === 'AssignmentExpression' && node.operator === '=' && FUNCTION_TYPES.has(node.right?.type)) {
      symbolName = readReferenceName(node.left);
      kind = 'definition';
      functionNode = node.right;
    } else if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      symbolName = readReferenceName(node.callee);
      kind = 'call';
    }
    if (!kind || !requestedSet.has(symbolName)) return;
    if (matches.length >= MAX_MATCHES) throw new Error('Match budget exceeded; query fewer symbols');

    const sections = { match: describeRange(lineStarts, node.start, node.end) };
    if (functionNode) sections.signature = describeRange(lineStarts, node.start, functionNode.body.start);
    let ownerClass = null;
    let ownerClassIndex = -1;
    for (let ancestorIndex = ancestors.length - 2; ancestorIndex >= 0; ancestorIndex--) {
      if (CLASS_TYPES.has(ancestors[ancestorIndex].type)) {
        ownerClass = ancestors[ancestorIndex];
        ownerClassIndex = ancestorIndex;
        break;
      }
    }
    let ownerName = null;
    if (ownerClass) {
      ownerName = ownerClass.id?.name ?? null;
      const ownerParent = ancestors[ownerClassIndex - 1];
      if (!ownerName && ownerParent?.type === 'VariableDeclarator' && ownerParent.init === ownerClass
        && ownerParent.id.type === 'Identifier') {
        ownerName = ownerParent.id.name;
      }
      if (!ownerName && ownerParent?.type === 'AssignmentExpression' && ownerParent.right === ownerClass) {
        ownerName = sourceText.slice(ownerParent.left.start, Math.min(ownerParent.left.end, ownerParent.left.start + PREVIEW_WIDTH));
      }
      ownerName ??= `anonymous-class@${ownerClass.start}`;
      sections.class = describeRange(lineStarts, ownerClass.start, ownerClass.end);
      const constructorNode = ownerClass.body.body.find(member => member.type === 'MethodDefinition' && member.kind === 'constructor');
      if (constructorNode) sections.constructor = describeRange(lineStarts, constructorNode.start, constructorNode.end);
    }

    let enclosingCount = 0;
    if (kind === 'call') {
      for (let ancestorIndex = ancestors.length - 2; ancestorIndex >= 0; ancestorIndex--) {
        const ancestorNode = ancestors[ancestorIndex];
        if (!FUNCTION_TYPES.has(ancestorNode.type)) continue;
        enclosingCount++;
        if (enclosingCount > MAX_ENCLOSING_SECTIONS) continue;
        const parentNode = ancestors[ancestorIndex - 1];
        const wrapsValue = parentNode && MEMBER_TYPES.has(parentNode.type) && parentNode.value === ancestorNode;
        const wrapsInitializer = parentNode?.type === 'VariableDeclarator' && parentNode.init === ancestorNode;
        const wrapsAssignment = parentNode?.type === 'AssignmentExpression' && parentNode.right === ancestorNode;
        const enclosingNode = wrapsValue || wrapsInitializer || wrapsAssignment ? parentNode : ancestorNode;
        const sectionName = enclosingCount === 1 ? 'enclosing' : `enclosing_${enclosingCount}`;
        sections[sectionName] = describeRange(lineStarts, enclosingNode.start, enclosingNode.end);
      }
    }
    let bundleWrapperKey = null;
    for (let ancestorIndex = ancestors.length - 2; ancestorIndex >= 0; ancestorIndex--) {
      const ancestorNode = ancestors[ancestorIndex];
      const propertyName = ancestorNode.type === 'Property' ? readStaticKey(ancestorNode.key, ancestorNode.computed) : null;
      if (propertyName?.endsWith('.js')) {
        bundleWrapperKey = propertyName;
        break;
      }
    }
    const previewEnd = nextFragmentEnd(sourceText, node.start, node.end, PREVIEW_WIDTH);
    matches.push({
      id: `${kind}:${symbolName}@${node.start}`,
      symbol: symbolName,
      kind,
      syntax: node.type,
      methodKind: node.type === 'MethodDefinition' ? node.kind : null,
      functionShape: functionNode ? {
        async: functionNode.async === true,
        generator: functionNode.generator === true,
        parameterCount: functionNode.params.length,
        bodyType: functionNode.body.type,
      } : null,
      ownerName,
      bundleWrapperKey,
      enclosingCount,
      sections,
      preview: sourceText.slice(node.start, previewEnd),
      previewTruncated: previewEnd < node.end,
    });
  });

  matches.sort((left, right) => left.sections.match.start - right.sections.match.start || left.kind.localeCompare(right.kind));
  const summary = requestedSymbols.map(symbol => {
    const definitions = matches.filter(match => match.symbol === symbol && match.kind === 'definition').length;
    const calls = matches.filter(match => match.symbol === symbol && match.kind === 'call').length;
    return { symbol, definitions, calls, status: definitions > 0 ? 'definitions_found' : calls > 0 ? 'calls_only' : 'not_found' };
  });
  return { sourceSha256, sourceBytes, sourceLength: sourceText.length, sourceType, requestedSymbols, summary, matches };
}

export function buildReport(sourceText, inspection, options = {}) {
  const { kind = 'all', offset = 0, limit = 20, fragmentWidth = 160, matchId, section = 'match', expectedSha256 } = options;
  if (!['all', 'definition', 'call'].includes(kind)) throw new Error('kind must be all, definition or call');
  for (const [name, value, minimum, maximum] of [
    ['offset', offset, 0, Number.MAX_SAFE_INTEGER],
    ['limit', limit, 1, 50],
    ['fragmentWidth', fragmentWidth, 2, 240],
  ]) {
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid ${name}`);
  }
  const sourceSha256 = createHash('sha256').update(sourceText, 'utf8').digest('hex');
  if (sourceSha256 !== inspection.sourceSha256) throw new Error('Source changed since inspection');
  if (expectedSha256 !== undefined && (!/^[0-9a-f]{64}$/.test(expectedSha256) || expectedSha256 !== sourceSha256)) {
    throw new Error('Expected SHA-256 does not match the current source');
  }
  const common = {
    formatVersion: 1,
    sourceSha256,
    sourceBytes: inspection.sourceBytes,
    sourceLength: inspection.sourceLength,
    sourceType: inspection.sourceType,
    offsetUnits: 'UTF-16 code units; start inclusive, end exclusive',
    lineBase: 1,
    columnBase: 0,
    parseComplete: true,
    summary: inspection.summary,
  };
  if (!matchId) {
    const selectedMatches = inspection.matches.filter(match => kind === 'all' || match.kind === kind);
    if (offset > selectedMatches.length) throw new Error('Index offset is past the available matches');
    const page = selectedMatches.slice(offset, offset + limit);
    const nextOffset = offset + page.length < selectedMatches.length ? offset + page.length : null;
    return { ...common, mode: 'index', kind, total: selectedMatches.length, offset, limit, nextOffset, matches: page };
  }
  if (!expectedSha256) throw new Error('Detail requests require expectedSha256 from the index');
  const selectedMatch = inspection.matches.find(match => match.id === matchId);
  if (!selectedMatch) throw new Error('Unknown match ID for this source');
  if (!Object.hasOwn(selectedMatch.sections, section)) throw new Error(`Section ${section} is not available for this match`);
  const selectedRange = selectedMatch.sections[section];
  const lineStarts = buildLineStarts(sourceText);
  const fragments = [];
  let fragmentIndex = 0;
  let sourceOffset = selectedRange.start;
  while (sourceOffset < selectedRange.end) {
    const fragmentEnd = nextFragmentEnd(sourceText, sourceOffset, selectedRange.end, fragmentWidth);
    if (fragmentIndex >= offset && fragmentIndex - offset < limit) {
      fragments.push({
        index: fragmentIndex,
        ...describeRange(lineStarts, sourceOffset, fragmentEnd),
        text: sourceText.slice(sourceOffset, fragmentEnd),
      });
    }
    fragmentIndex++;
    sourceOffset = fragmentEnd;
  }
  if (offset > fragmentIndex) throw new Error('Fragment offset is past the selected section');
  const nextOffset = offset + fragments.length < fragmentIndex ? offset + fragments.length : null;
  const sectionSha256 = createHash('sha256').update(sourceText.slice(selectedRange.start, selectedRange.end), 'utf8').digest('hex');
  return {
    ...common,
    mode: 'source',
    match: selectedMatch,
    section,
    range: selectedRange,
    sectionSha256,
    fragmentWidth,
    totalFragments: fragmentIndex,
    offset,
    limit,
    nextOffset,
    fragments,
  };
}
