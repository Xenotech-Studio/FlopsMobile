/**
 * 与 Web/Desktop `flops-chat-ui/utils/normalizeMarkdownBold.js` 同口径的加粗兼容修复：
 * 修复 CommonMark 在闭合星号前空格、中文/标点邻接等场景下 `**...**` / `***...***` 露出字面星号的问题。
 */

export const DEFAULT_BOLD_SENTINEL = '\uE800';

const CM_PUNCT_RE = /[\p{P}\p{S}]/u;
const HORIZ_SPACE_RE = /[ \t\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/;
const BLOCKQUOTE_PREFIX_RE = /^(?: {0,3}>[ ]?)+/;
const OPEN_FENCE_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const INDENTED_CODE_LINE_RE = /^(?: {4}|\t)/;
const LIST_ITEM_PREFIX_RE = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)/;
const ATX_HEADING_PREFIX_RE = /^( {0,3}#{1,6}(?:[ \t]+|$))/;
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const LINK_REF_DEF_RE = /^ {0,3}\[[^\]]+\]:[ \t]*/;
const DISPLAY_MATH_FENCE_RE = /^ {0,3}\$\$[ \t]*$/;
const TABLE_DELIM_ROW_RE = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)+\|?[ \t]*$/;

type DelimiterRun = {
  start: number;
  end: number;
  len: number;
  prevIsBoundary: boolean;
  nextIsBoundary: boolean;
  prevIsHorizSpace: boolean;
  nextIsHorizSpace: boolean;
  cmLeft: boolean;
  cmRight: boolean;
  relaxedCanOpen: boolean;
  relaxedCanClose: boolean;
  openWsEnd: number;
  closeWsStart: number;
};

type TextEdit = {
  start: number;
  end: number;
  replacement: string;
};

export type NormalizedMarkdownBold = {
  text: string;
  sentinel: string | null;
};

function pickUnusedSentinel(source: string): string | null {
  if (source.indexOf(DEFAULT_BOLD_SENTINEL) === -1) return DEFAULT_BOLD_SENTINEL;
  for (let cp = 0xe801; cp <= 0xf8ff; cp += 1) {
    const ch = String.fromCharCode(cp);
    if (source.indexOf(ch) === -1) return ch;
  }
  for (let cp = 0xe000; cp < 0xe800; cp += 1) {
    const ch = String.fromCharCode(cp);
    if (source.indexOf(ch) === -1) return ch;
  }
  return null;
}

function stripBlockquotePrefix(line: string): { depth: number; prefixLen: number; inner: string } {
  const m = BLOCKQUOTE_PREFIX_RE.exec(line);
  if (!m) return { depth: 0, prefixLen: 0, inner: line };
  let depth = 0;
  for (let i = 0; i < m[0].length; i += 1) {
    if (m[0][i] === '>') depth += 1;
  }
  return { depth, prefixLen: m[0].length, inner: line.slice(m[0].length) };
}

function isEscapedAt(str: string, pos: number): boolean {
  let bs = 0;
  let k = pos - 1;
  while (k >= 0 && str[k] === '\\') {
    bs += 1;
    k -= 1;
  }
  return bs % 2 === 1;
}

function prevCodePointChar(str: string, idx: number): string | null {
  if (idx <= 0) return null;
  const lo = str.charCodeAt(idx - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && idx >= 2) {
    const hi = str.charCodeAt(idx - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) {
      return str.slice(idx - 2, idx);
    }
  }
  return str[idx - 1];
}

function nextCodePointChar(str: string, idx: number): string | null {
  if (idx >= str.length) return null;
  const hi = str.charCodeAt(idx);
  if (hi >= 0xd800 && hi <= 0xdbff && idx + 1 < str.length) {
    const lo = str.charCodeAt(idx + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) {
      return str.slice(idx, idx + 2);
    }
  }
  return str[idx];
}

function skipLinkDestination(str: string, openParenIdx: number): number {
  const n = str.length;
  let i = openParenIdx + 1;
  while (i < n && (str[i] === ' ' || str[i] === '\t' || str[i] === '\n')) i += 1;
  if (i >= n) return -1;
  if (str[i] === '<') {
    i += 1;
    while (i < n) {
      if (str[i] === '\\') {
        i += 2;
        continue;
      }
      if (str[i] === '\n') return -1;
      if (str[i] === '>') {
        i += 1;
        break;
      }
      i += 1;
    }
  }
  let depth = 1;
  let quote: string | null = null;
  while (i < n) {
    const ch = str[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

function skipAngleConstruct(str: string, start: number): number {
  const n = str.length;
  if (str.startsWith('<!--', start)) {
    const end = str.indexOf('-->', start + 4);
    return end !== -1 ? end + 3 : -1;
  }
  if (str.startsWith('<flops_ref', start)) {
    const after = str[start + 10];
    if (after === undefined || /[\s/>]/.test(after)) {
      const gt = str.indexOf('>', start + 10);
      if (gt === -1) return n;
      if (str[gt - 1] === '/') return gt + 1;
      const closeTag = str.indexOf('</flops_ref>', gt + 1);
      return closeTag !== -1 ? closeTag + 12 : n;
    }
  }
  const next = str[start + 1];
  if (next && (next === '/' || (next >= 'A' && next <= 'Z') || (next >= 'a' && next <= 'z'))) {
    let i = start + 2;
    let quote: string | null = null;
    while (i < n) {
      const ch = str[i];
      if (quote) {
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        return i + 1;
      } else if (ch === '<') {
        return -1;
      }
      i += 1;
    }
  }
  return -1;
}

function classifyRun(container: string, start: number, end: number): DelimiterRun | null {
  const n = container.length;
  const len = end - start;
  const prevChar = start > 0 ? prevCodePointChar(container, start) : null;
  const nextChar = end < n ? nextCodePointChar(container, end) : null;

  let prevIsBoundary = prevChar === null || prevChar === '\n';
  if (!prevIsBoundary) {
    let ls = start;
    while (ls > 0 && container[ls - 1] !== '\n') ls -= 1;
    if (/^[ \t]+$/.test(container.slice(ls, start))) {
      prevIsBoundary = true;
    }
  }
  const nextIsBoundary = nextChar === null || nextChar === '\n';
  const prevIsHorizSpace = !prevIsBoundary && prevChar !== null && HORIZ_SPACE_RE.test(prevChar);
  const nextIsHorizSpace = !nextIsBoundary && nextChar !== null && HORIZ_SPACE_RE.test(nextChar);

  if ((prevIsHorizSpace && nextIsHorizSpace) || (prevIsBoundary && nextIsBoundary)) {
    return null;
  }

  const prevIsWs = prevIsBoundary || prevIsHorizSpace;
  const nextIsWs = nextIsBoundary || nextIsHorizSpace;
  const prevIsPunct = !prevIsWs && prevChar !== null && CM_PUNCT_RE.test(prevChar);
  const nextIsPunct = !nextIsWs && nextChar !== null && CM_PUNCT_RE.test(nextChar);

  const cmLeft = !nextIsWs && (!nextIsPunct || prevIsWs || prevIsPunct);
  const cmRight = !prevIsWs && (!prevIsPunct || nextIsWs || nextIsPunct);

  let openWsEnd = end;
  let openHasSameLineTextAfterSpace = false;
  if (nextIsHorizSpace) {
    while (openWsEnd < n && HORIZ_SPACE_RE.test(container[openWsEnd])) openWsEnd += 1;
    openHasSameLineTextAfterSpace = openWsEnd < n && container[openWsEnd] !== '\n';
  }

  let closeWsStart = start;
  let closeHasSameLineTextBeforeSpace = false;
  if (prevIsHorizSpace) {
    while (closeWsStart > 0 && HORIZ_SPACE_RE.test(container[closeWsStart - 1])) closeWsStart -= 1;
    closeHasSameLineTextBeforeSpace = closeWsStart > 0 && container[closeWsStart - 1] !== '\n';
  }

  const relaxedCanOpen =
    cmLeft ||
    !nextIsWs ||
    (nextIsHorizSpace && !prevIsHorizSpace && openHasSameLineTextAfterSpace);

  const relaxedCanClose =
    cmRight ||
    !prevIsWs ||
    (prevIsHorizSpace && !nextIsHorizSpace && closeHasSameLineTextBeforeSpace);

  return {
    start,
    end,
    len,
    prevIsBoundary,
    nextIsBoundary,
    prevIsHorizSpace,
    nextIsHorizSpace,
    cmLeft,
    cmRight,
    relaxedCanOpen,
    relaxedCanClose,
    openWsEnd,
    closeWsStart,
  };
}

function scanAsteriskRuns(container: string): DelimiterRun[] {
  const n = container.length;
  const runs: DelimiterRun[] = [];
  let i = 0;
  while (i < n) {
    const ch = container[i];
    if (ch === '\\') {
      const nxt = container[i + 1];
      if (nxt === '(' || nxt === '[') {
        const closeSeq = nxt === '(' ? '\\)' : '\\]';
        let k = i + 2;
        let found = -1;
        while (k < n) {
          const pos = container.indexOf(closeSeq, k);
          if (pos === -1) break;
          if (!isEscapedAt(container, pos)) {
            found = pos + 2;
            break;
          }
          k = pos + 2;
        }
        if (found !== -1) {
          i = found;
          continue;
        }
      }
      i += 2;
      continue;
    }
    if (ch === '`') {
      let j = i;
      while (j < n && container[j] === '`') j += 1;
      const tickLen = j - i;
      let k = j;
      let closeEnd = -1;
      while (k < n) {
        const nxt = container.indexOf('`', k);
        if (nxt === -1) break;
        let k2 = nxt;
        while (k2 < n && container[k2] === '`') k2 += 1;
        if (k2 - nxt === tickLen) {
          closeEnd = k2;
          break;
        }
        k = k2;
      }
      i = closeEnd !== -1 ? closeEnd : j;
      continue;
    }
    if (ch === '$') {
      let j = i;
      while (j < n && container[j] === '$') j += 1;
      const dollarLen = j - i;
      if (dollarLen === 1 || dollarLen === 2) {
        let k = j;
        let closeEnd = -1;
        while (k < n) {
          const nxt = container.indexOf('$', k);
          if (nxt === -1) break;
          if (isEscapedAt(container, nxt)) {
            k = nxt + 1;
            continue;
          }
          let k2 = nxt;
          while (k2 < n && container[k2] === '$') k2 += 1;
          if (k2 - nxt === dollarLen) {
            closeEnd = k2;
            break;
          }
          k = k2;
        }
        if (closeEnd !== -1) {
          i = closeEnd;
          continue;
        }
      }
      i = j;
      continue;
    }
    if (ch === '<') {
      const end = skipAngleConstruct(container, i);
      if (end !== -1) {
        i = end;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === ']' && i + 1 < n && container[i + 1] === '(') {
      const end = skipLinkDestination(container, i + 1);
      if (end !== -1) {
        i = end;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '*') {
      let j = i;
      while (j < n && container[j] === '*') j += 1;
      const len = j - i;
      if (len === 2 || len === 3) {
        const run = classifyRun(container, i, j);
        if (run) runs.push(run);
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return runs;
}

function hasNonWhitespaceInner(container: string, openRun: DelimiterRun, closeRun: DelimiterRun): boolean {
  return container.slice(openRun.end, closeRun.start).trim().length > 0;
}

function matchCommonMarkBaseline(container: string, runs: DelimiterRun[]): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  const openStack: number[] = [];
  for (let i = 0; i < runs.length; i += 1) {
    const r = runs[i];
    let matched = false;
    if (r.cmRight) {
      for (let s = openStack.length - 1; s >= 0; s -= 1) {
        const oi = openStack[s];
        const o = runs[oi];
        if (o.len !== r.len) continue;
        if ((o.cmRight || r.cmLeft) && r.len % 3 !== 0 && (o.len + r.len) % 3 === 0) {
          continue;
        }
        if (!hasNonWhitespaceInner(container, o, r)) continue;
        pairs.push([oi, i]);
        openStack.length = s;
        matched = true;
        break;
      }
    }
    if (!matched && r.cmLeft) {
      openStack.push(i);
    }
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return pairs;
}

function matchRelaxedSlice(
  container: string,
  runs: DelimiterRun[],
  from: number,
  to: number,
): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  let openIdx = -1;
  for (let i = from; i < to; i += 1) {
    const r = runs[i];
    if (openIdx !== -1) {
      const o = runs[openIdx];
      if (o.len === r.len && r.relaxedCanClose && hasNonWhitespaceInner(container, o, r)) {
        pairs.push([openIdx, i]);
        openIdx = -1;
        continue;
      }
    }
    if (openIdx === -1 && r.relaxedCanOpen) {
      openIdx = i;
    }
  }
  return pairs;
}

function hasNestedPairs(pairs: Array<[number, number]>): boolean {
  for (let i = 0; i < pairs.length; i += 1) {
    const [o1, c1] = pairs[i];
    for (let j = i + 1; j < pairs.length; j += 1) {
      const [o2, c2] = pairs[j];
      if (o2 > o1 && c2 < c1) return true;
    }
  }
  return false;
}

function computeContainerEdits(
  container: string,
  idxMap: number[],
  source: string,
  getSentinel: () => string | null,
): TextEdit[] {
  const runs = scanAsteriskRuns(container);
  if (runs.length < 2) return [];

  const cmPairs = matchCommonMarkBaseline(container, runs);
  const cmHasNesting = hasNestedPairs(cmPairs);

  const pairsA: Array<[number, number]> = [];
  let cursor = 0;
  for (const [oi, ci] of cmPairs) {
    if (oi > cursor) {
      pairsA.push(...matchRelaxedSlice(container, runs, cursor, oi));
    }
    pairsA.push([oi, ci]);
    cursor = ci + 1;
  }
  if (cursor < runs.length) {
    pairsA.push(...matchRelaxedSlice(container, runs, cursor, runs.length));
  }

  const pairsB = matchRelaxedSlice(container, runs, 0, runs.length);

  let chosen: Array<[number, number]> | null = null;
  if (pairsB.length > pairsA.length || (cmHasNesting && pairsB.length >= pairsA.length)) {
    chosen = pairsB;
  } else if (pairsA.length > cmPairs.length) {
    chosen = pairsA;
  } else {
    return [];
  }

  const edits: TextEdit[] = [];
  for (const [oi, ci] of chosen) {
    const open = runs[oi];
    const close = runs[ci];
    if (open.cmLeft && close.cmRight) continue;

    if (open.nextIsHorizSpace) {
      const wsStartSrc = idxMap[open.end];
      const wsEndSrc = idxMap[open.openWsEnd - 1] + 1;
      if (open.prevIsBoundary) {
        edits.push({ start: wsStartSrc, end: wsEndSrc, replacement: '' });
      } else {
        const openStartSrc = idxMap[open.start];
        const marker = source.slice(openStartSrc, wsStartSrc);
        const spaces = source.slice(wsStartSrc, wsEndSrc);
        edits.push({ start: openStartSrc, end: wsEndSrc, replacement: spaces + marker });
      }
    } else if (!open.cmLeft) {
      const sentinel = getSentinel();
      if (sentinel) {
        const insertPos = idxMap[open.end - 1] + 1;
        edits.push({ start: insertPos, end: insertPos, replacement: sentinel });
      }
    }

    if (close.prevIsHorizSpace) {
      const wsStartSrc = idxMap[close.closeWsStart];
      const closeStartSrc = idxMap[close.start];
      const closeEndSrc = idxMap[close.end - 1] + 1;
      if (close.nextIsBoundary) {
        edits.push({ start: wsStartSrc, end: closeStartSrc, replacement: '' });
      } else {
        const spaces = source.slice(wsStartSrc, closeStartSrc);
        const marker = source.slice(closeStartSrc, closeEndSrc);
        edits.push({ start: wsStartSrc, end: closeEndSrc, replacement: marker + spaces });
      }
    } else if (!close.cmRight) {
      const sentinel = getSentinel();
      if (sentinel) {
        const insertPos = idxMap[close.start];
        edits.push({ start: insertPos, end: insertPos, replacement: sentinel });
      }
    }
  }
  return edits;
}

function splitTableRowCells(line: string, baseOffset: number): Array<[number, number]> {
  const n = line.length;
  const cells: Array<[number, number]> = [];
  let segStart = 0;
  let i = 0;
  while (i < n) {
    const ch = line[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let j = i;
      while (j < n && line[j] === '`') j += 1;
      const tickLen = j - i;
      let k = j;
      let closeEnd = -1;
      while (k < n) {
        const nxt = line.indexOf('`', k);
        if (nxt === -1) break;
        let k2 = nxt;
        while (k2 < n && line[k2] === '`') k2 += 1;
        if (k2 - nxt === tickLen) {
          closeEnd = k2;
          break;
        }
        k = k2;
      }
      i = closeEnd !== -1 ? closeEnd : j;
      continue;
    }
    if (ch === '|') {
      if (i > segStart) {
        cells.push([baseOffset + segStart, baseOffset + i]);
      }
      segStart = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  if (segStart < n) {
    cells.push([baseOffset + segStart, baseOffset + n]);
  }
  return cells;
}

export function normalizeMarkdownBold(source: string): NormalizedMarkdownBold {
  if (typeof source !== 'string' || source.indexOf('**') === -1) {
    return { text: source, sentinel: null };
  }

  const lines: Array<{ start: number; end: number; text: string }> = [];
  const n = source.length;
  let idx = 0;
  while (idx < n) {
    const nl = source.indexOf('\n', idx);
    const contentEnd = nl === -1 ? n : nl;
    const rawLine = source.slice(idx, contentEnd);
    const trimmedCrEnd = rawLine.endsWith('\r') ? contentEnd - 1 : contentEnd;
    lines.push({
      start: idx,
      end: trimmedCrEnd,
      text: source.slice(idx, trimmedCrEnd),
    });
    idx = nl === -1 ? n : nl + 1;
  }

  let usedSentinel: string | null = null;
  let sentinelResolved = false;
  let cachedSentinel: string | null = null;
  const getSentinel = (): string | null => {
    if (!sentinelResolved) {
      cachedSentinel = pickUnusedSentinel(source);
      sentinelResolved = true;
    }
    if (cachedSentinel) usedSentinel = cachedSentinel;
    return cachedSentinel;
  };

  const allEdits: TextEdit[] = [];
  let paraSegments: Array<[number, number]> = [];
  let paraBqDepth = -1;

  const flushParagraph = () => {
    if (paraSegments.length === 0) return;
    let container = '';
    const idxMap: number[] = [];
    for (let s = 0; s < paraSegments.length; s += 1) {
      const [segStart, segEnd] = paraSegments[s];
      if (s > 0) {
        container += '\n';
        idxMap.push(-1);
      }
      for (let p = segStart; p < segEnd; p += 1) {
        container += source[p];
        idxMap.push(p);
      }
    }
    if (container.indexOf('**') !== -1) {
      const edits = computeContainerEdits(container, idxMap, source, getSentinel);
      if (edits.length > 0) allEdits.push(...edits);
    }
    paraSegments = [];
    paraBqDepth = -1;
  };

  const processSingleSegment = (segStart: number, segEnd: number) => {
    if (segEnd <= segStart) return;
    const container = source.slice(segStart, segEnd);
    if (container.indexOf('**') === -1) return;
    const idxMap = new Array<number>(container.length);
    for (let k = 0; k < container.length; k += 1) idxMap[k] = segStart + k;
    const edits = computeContainerEdits(container, idxMap, source, getSentinel);
    if (edits.length > 0) allEdits.push(...edits);
  };

  let fenceChar: string | null = null;
  let fenceLen = 0;
  let fenceBqDepth = 0;
  let inIndentedCode = false;
  let inDisplayMath = false;
  let inTable = false;
  let prevWasBlank = true;
  let prevWasList = false;

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    const { depth: bqDepth, prefixLen, inner } = stripBlockquotePrefix(line.text);
    const innerStart = line.start + prefixLen;
    const isBlank = !inner.trim();

    if (fenceChar !== null) {
      if (fenceBqDepth > 0 && bqDepth < fenceBqDepth) {
        fenceChar = null;
        fenceLen = 0;
        fenceBqDepth = 0;
      } else {
        const mClose = CLOSE_FENCE_RE.exec(inner);
        if (mClose && mClose[1][0] === fenceChar && mClose[1].length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
          fenceBqDepth = 0;
        }
        prevWasBlank = false;
        prevWasList = false;
        continue;
      }
    }

    if (inDisplayMath) {
      if (DISPLAY_MATH_FENCE_RE.test(inner)) {
        inDisplayMath = false;
      }
      prevWasBlank = false;
      prevWasList = false;
      continue;
    }

    const isIndented = INDENTED_CODE_LINE_RE.test(inner) && !isBlank;
    if (inIndentedCode) {
      if (isIndented || isBlank) {
        if (isBlank) prevWasBlank = true;
        continue;
      }
      inIndentedCode = false;
    } else if (isIndented && prevWasBlank && !prevWasList) {
      flushParagraph();
      inIndentedCode = true;
      inTable = false;
      prevWasBlank = false;
      continue;
    }

    const mOpen = OPEN_FENCE_RE.exec(inner);
    if (mOpen) {
      const indent = mOpen[1];
      const marker = mOpen[2];
      const info = mOpen[3];
      const allowedIndent = indent.length <= 3 || prevWasList;
      if (allowedIndent && (marker[0] === '~' || info.indexOf('`') === -1)) {
        flushParagraph();
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceBqDepth = bqDepth;
        inIndentedCode = false;
        inTable = false;
        prevWasBlank = false;
        prevWasList = false;
        continue;
      }
    }

    if (DISPLAY_MATH_FENCE_RE.test(inner)) {
      flushParagraph();
      inDisplayMath = true;
      inIndentedCode = false;
      inTable = false;
      prevWasBlank = false;
      prevWasList = false;
      continue;
    }

    if (isBlank) {
      flushParagraph();
      inTable = false;
      prevWasBlank = true;
      prevWasList = false;
      continue;
    }

    if (THEMATIC_BREAK_RE.test(inner) || (paraSegments.length > 0 && SETEXT_UNDERLINE_RE.test(inner))) {
      flushParagraph();
      inTable = false;
      prevWasBlank = false;
      prevWasList = false;
      continue;
    }

    if (LINK_REF_DEF_RE.test(inner) && paraSegments.length === 0) {
      inTable = false;
      prevWasBlank = false;
      prevWasList = false;
      continue;
    }

    const mHeading = ATX_HEADING_PREFIX_RE.exec(inner);
    if (mHeading) {
      flushParagraph();
      inTable = false;
      processSingleSegment(innerStart + mHeading[1].length, line.end);
      prevWasBlank = false;
      prevWasList = false;
      continue;
    }

    if (inner.indexOf('|') !== -1) {
      const nextInner = li + 1 < lines.length ? stripBlockquotePrefix(lines[li + 1].text).inner : '';
      const isDelimRow = TABLE_DELIM_ROW_RE.test(inner);
      const isTableRow =
        inTable ||
        /^ {0,3}\|/.test(inner) ||
        isDelimRow ||
        TABLE_DELIM_ROW_RE.test(nextInner);
      if (isTableRow) {
        flushParagraph();
        if (isDelimRow) inTable = true;
        else {
          for (const [cs, ce] of splitTableRowCells(inner, innerStart)) {
            processSingleSegment(cs, ce);
          }
        }
        prevWasBlank = false;
        prevWasList = false;
        continue;
      }
    }
    inTable = false;

    const mList = LIST_ITEM_PREFIX_RE.exec(inner);
    if (mList) {
      flushParagraph();
      paraBqDepth = bqDepth;
      paraSegments.push([innerStart + mList[1].length, line.end]);
      prevWasBlank = false;
      prevWasList = true;
      continue;
    }

    if (paraSegments.length > 0 && bqDepth !== paraBqDepth) {
      flushParagraph();
    }
    paraBqDepth = bqDepth;
    paraSegments.push([innerStart, line.end]);
    prevWasBlank = false;
    if (!isIndented) prevWasList = false;
  }

  flushParagraph();

  if (allEdits.length === 0) {
    return { text: source, sentinel: null };
  }

  allEdits.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '';
  let pos = 0;
  for (const edit of allEdits) {
    if (edit.start < pos) continue;
    if (edit.start > pos) out += source.slice(pos, edit.start);
    out += edit.replacement;
    pos = edit.end;
  }
  if (pos < source.length) out += source.slice(pos);

  return { text: out, sentinel: usedSentinel };
}

type MdTokenLike = {
  type?: string;
  content?: string;
  children?: MdTokenLike[] | null;
};

function stripSentinelFromTokens(tokens: MdTokenLike[], sentinel: string): void {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (
      (tok.type === 'text' || tok.type === 'flops_raw_text') &&
      typeof tok.content === 'string' &&
      tok.content.indexOf(sentinel) !== -1
    ) {
      tok.content = tok.content.split(sentinel).join('');
    }
    if (Array.isArray(tok.children) && tok.children.length > 0) {
      stripSentinelFromTokens(tok.children, sentinel);
    }
  }
}

/**
 * Markdown-It 插件：在 `flops_ref_resolve` 之后、`replacements`/`smartquotes` 之前清除
 * `normalizeMarkdownBold` 插入的私有区哨兵字符，不污染最终渲染节点与 `typographer`。
 */
export function flopsBoldSentinelPlugin(md: {
  core: {
    ruler: {
      after: (
        afterName: string,
        ruleName: string,
        fn: (state: { tokens: MdTokenLike[]; env?: Record<string, unknown> }) => void,
      ) => void;
    };
  };
}): void {
  md.core.ruler.after('flops_ref_resolve', 'flops_strip_bold_sentinel', (state) => {
    const sentinel = state.env?.__flopsBoldSentinel;
    if (typeof sentinel !== 'string' || !sentinel) return;
    stripSentinelFromTokens(state.tokens, sentinel);
  });
}
