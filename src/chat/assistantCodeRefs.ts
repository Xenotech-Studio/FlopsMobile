/**
 * Assistant Markdown 本地代码行引用解析、校验、Markdown-It 插件与轻量高亮工具。
 *
 * 与服务端（backend/agent/conversation_system/message_normalize.py）、
 * 执行端（FlopsDesktop/python_core/shared/service/runtime_service.py）及
 * Web/Desktop（flops-chat-ui/AssistantMarkdownWithRefs.jsx + cocoderFileKind.js）保持同一协议语义：
 *  - 通过原生 Markdown-It block + inline 插件接入解析，CRLF 归一、嵌套列表 ```/~~~ 围栏、
 *    blockquote 隐式闭合、缩进代码块、行内代码与反斜杠转义全部沿用 Markdown-It 原生语法，绝不误解析代码字面；
 *  - 未闭合标签不吞后续普通正文或合法卡片；流式未闭合尾片安全降级为不可点占位；
 *  - 兼容 Web 旧成对无 display（含 begin）标签与 display="card" 多行/空行摘录卡片；
 *  - 裸 `[[ref:...]]` 语法严格对齐服务端 `_parse_ref_marker_body`（必须为 `start-end` 区间）；
 *  - 提供与 Web `cocoderFileKind.js` 同口径的二进制/媒体文件判定及长行/大文件渲染限幅。
 */

export type CodeRefDisplayMode = 'inline' | 'card';

export type LocalFileLinesRef = {
  kind: 'local_file_lines';
  deviceId: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  title: string;
  display: CodeRefDisplayMode;
  /** 仅 display === 'card' 且带非空回读正文时有值；inline / 历史成对块为 null。 */
  excerpt: string | null;
};

export type DegradedCodeRefReason = 'unknown_kind' | 'invalid_ref' | 'incomplete_tag';

export type InlineCodeRefPayload =
  | { status: 'valid'; ref: LocalFileLinesRef }
  | { status: 'degraded'; label: string; reason: DegradedCodeRefReason; kind?: string };

export type CodeRefErrorReason =
  | 'executor-offline'
  | 'not-accessible'
  | 'not-found'
  | 'unsupported-kind'
  | 'unsupported-kind-heuristic'
  | 'file-too-large-unreachable'
  | 'out-of-range'
  | 'unauthenticated'
  | 'open-failed';

export type LocalFileKind = 'text' | 'image' | 'video' | 'pdf' | 'binary';

export type HighlightTokenKind = 'plain' | 'com' | 'str' | 'num' | 'kw';

export type HighlightToken = {
  kind: HighlightTokenKind;
  text: string;
};

export const MAX_VIEWER_LINES = 200;
export const MAX_CARD_LINES = 12;
export const MAX_DISPLAY_LINE_CHARS = 1000;
export const MAX_CARD_LINE_CHARS = 400;
export const MAX_HIGHLIGHT_LINE_CHARS = 500;
export const MAX_VIEWER_TOTAL_CHARS = 60_000;

/** 块级与行内成对标签有界扫描上限（防 O(N^2) 与巨段吞并，超限时保守保留原文）。 */
const MAX_OPEN_TAG_LINES = 8;
const MAX_OPEN_TAG_CHARS = 8_192;
const MAX_PAIRED_BLOCK_LINES = 64;
const MAX_PAIRED_EXCERPT_CHARS = 32_768;

const MAX_PATH_LENGTH = 4096;
const MAX_DEVICE_ID_LENGTH = 128;
const MAX_LINE_NUMBER = 10_000_000;
const DEVICE_ID_RE = /^[A-Za-z0-9._:@-]+$/;
const MARKER_DEVICE_ID_RE = /^[A-Za-z0-9._@-]+$/;
const POSITIVE_INT_RE = /^\d+$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const UNC_ABS_RE = /^\\\\[^\\/\s]+\\[^\\/\s]+/;

/**
 * 真实执行端 `runtime_service.py::read_workspace_text` 在 `end < len(lines)` 时追加的续读尾注（精确单行格式）：
 *   `\n\n[本次到第 {start + returned_lines} 行；全文共 {total_lines} 行，用 offset={end + 1} 继续读。]`
 * 绝不按宽松前缀 `[本次到第 ` 剥离，避免把文件正文里以 `[本次到第 ` 开头的普通行误删。
 */
const STRICT_EXECUTOR_NAV_TAIL_RE =
  /\n\n\[本次到第 (\d+) 行；全文共 (\d+) 行，用 offset=(\d+) 继续读。\]$/;

function hasControlChar(s: string): boolean {
  for (let idx = 0; idx < s.length; idx += 1) {
    const code = s.charCodeAt(idx);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 仅按精确单行执行端续读尾注格式剥离（供无行数元信息调用方使用；生产查看器一律走 `parseLocalReadResult`，元信息不可信时不剥离）。 */
export function stripLocalReadNavTail(content: string): string {
  const s = String(content ?? '');
  const m = STRICT_EXECUTOR_NAV_TAIL_RE.exec(s);
  if (!m) return s;
  const navEnd = Number(m[1]);
  const navTotal = Number(m[2]);
  const navNextOffset = Number(m[3]);
  if (navNextOffset !== navEnd + 1 || navTotal <= navEnd) return s;
  return s.slice(0, m.index);
}

export function hasLocalReadNavTail(content: string): boolean {
  const s = String(content ?? '');
  const m = STRICT_EXECUTOR_NAV_TAIL_RE.exec(s);
  if (!m) return false;
  const navEnd = Number(m[1]);
  const navTotal = Number(m[2]);
  const navNextOffset = Number(m[3]);
  return navNextOffset === navEnd + 1 && navTotal > navEnd;
}

export type ParsedLocalReadPayload = {
  strippedContent: string;
  hasNavTail: boolean;
  lines: string[];
  actualStartLine: number;
  returnedLinesKnown: boolean;
  /**
   * 为 true 表示 `returned_lines`（以及可选的 `start_line` / `total_lines`）齐全且与返回正文行数完全自洽；
   * 任一元信息缺失、负数、非整数、为 0 却正文非空或与正文行数矛盾时均为 false，此时一律保留原始正文与空行、不剥离疑似尾注。
   */
  metadataTrusted: boolean;
  /** 元信息缺失或不可信时为 true，表示无法可靠判断续读尾注或字节截断边界。 */
  boundaryUnknown: boolean;
  /**
   * 为 true 表示元信息可信、`truncated === true` 且未带执行端续读尾注（即 `end >= len(head_lines)`）：
   * 此时返回的最后一行处于 `max_bytes` 原始字节截断边界，不能假定其为完整行。
   */
  hitByteCutBoundary: boolean;
  /** 若处于可确认的字节截断边界且至少返回了 1 行，则该行号为可能不完整的半行。 */
  truncatedBoundaryLineNo: number | null;
};

/**
 * 严格按执行端 `runtime_service.py::read_workspace_text` 真实语义 + 请求 `(offset, limit)` 约束还原行数组与截断边界：
 *  - 执行端始终返回 `start_line`、`returned_lines`、`total_lines` 三个整数元信息；
 *  - 绝不对缺失或无效的 `start_line` 用 `requestedOffset` 补值来假装元信息可信！
 *    仅当 `start_line` 显式存在且等于 `requestedOffset`、`returned_lines` 与 `total_lines` 均为合法整数且与正文自洽时，
 *    `metadataTrusted` 才为 `true`；
 *  - **仅当 `end < len(lines)` 时**执行端才会追加续读尾注，此时数学上必然同时满足：
 *      1) `requestedLimit` 为正整数且 `returned_lines === requestedLimit`；
 *      2) `start_line` 显式存在且 `start_line === requestedOffset`；
 *      3) `total_lines` 显式存在且 `total_lines > start_line + returned_lines - 1`；
 *      4) 末尾精确匹配 `\n\n[本次到第 {end} 行；全文共 {total_lines} 行，用 offset={end + 1} 继续读。]`，
 *         且 `end === start_line + returned_lines - 1`、`total === total_lines`、`offset === end + 1`；
 *      5) `normalizedRaw.split('\n').length === returned_lines + 2`。
 *  - 保守原则（核心不丢正文）：凡 `start_line` / `returned_lines` / `total_lines` 任一缺失、类型无效、负数、
 *    为 0 却正文非空、或与请求 `(offset, limit)` / 正文行数矛盾时，一律标记 `metadataTrusted = false`、
 *    `boundaryUnknown = true`、`hasNavTail = false`，原样保留全部原始正文与所有空行，绝不剥离疑似尾注。
 */
export function parseLocalReadResult(
  res: {
    content: string;
    truncated: boolean;
    startLine?: number | null;
    returnedLines?: number | null;
    totalLines?: number | null;
  },
  requestedOffset: number,
  requestedLimit?: number | null,
): ParsedLocalReadPayload {
  const rawContent = String(res.content ?? '');
  const normalizedRaw = rawContent.replace(/\r\n/g, '\n');

  const safeReqOffset =
    typeof requestedOffset === 'number' && Number.isSafeInteger(requestedOffset) && requestedOffset >= 1
      ? requestedOffset
      : 1;
  const reqLimitKnown =
    typeof requestedLimit === 'number' &&
    Number.isSafeInteger(requestedLimit) &&
    requestedLimit >= 1;

  // start_line 必须显式存在、为合法正整数且与请求 offset 一致；缺失或无效绝不靠 offset 补值放行尾注剥离
  const startLineValid =
    typeof res.startLine === 'number' &&
    Number.isSafeInteger(res.startLine) &&
    res.startLine >= 1;
  const startLineTrusted = startLineValid && res.startLine === safeReqOffset;
  const actualStartLine = startLineValid ? res.startLine! : safeReqOffset;

  const totalLinesValid =
    typeof res.totalLines === 'number' &&
    Number.isSafeInteger(res.totalLines) &&
    res.totalLines >= 0;
  const totalLinesKnown = totalLinesValid ? res.totalLines! : null;

  const returnedLinesKnown =
    typeof res.returnedLines === 'number' &&
    Number.isSafeInteger(res.returnedLines) &&
    res.returnedLines >= 0;

  let metadataTrusted = false;
  let hasNavTail = false;
  let strippedContent = normalizedRaw;
  let lines: string[];

  if (startLineTrusted && returnedLinesKnown && totalLinesValid) {
    const expectedLines = res.returnedLines!;
    const totalLines = totalLinesKnown!;
    const exceedsReqLimit = reqLimitKnown && expectedLines > requestedLimit!;

    if (exceedsReqLimit) {
      metadataTrusted = false;
      lines = normalizedRaw.length > 0 ? normalizedRaw.split('\n') : [];
    } else if (expectedLines === 0) {
      if (normalizedRaw.length === 0) {
        metadataTrusted = true;
        lines = [];
      } else {
        metadataTrusted = false;
        lines = normalizedRaw.split('\n');
      }
    } else {
      const rawSplit = normalizedRaw.split('\n');
      const rawLineCount = rawSplit.length;
      const expectedEnd = actualStartLine + expectedLines - 1;
      const totalLinesConsistent = expectedEnd <= totalLines;
      const navMatch = STRICT_EXECUTOR_NAV_TAIL_RE.exec(normalizedRaw);

      // 仅当 start_line/returned_lines/total_lines 齐全自洽、读满请求 limit、且行数与尾注三数全匹配时才剥离真实尾注
      const canProveNavTail =
        Boolean(navMatch) &&
        reqLimitKnown &&
        expectedLines === requestedLimit! &&
        totalLines > expectedEnd &&
        rawLineCount === expectedLines + 2;

      if (canProveNavTail && navMatch) {
        const navEnd = Number(navMatch[1]);
        const navTotal = Number(navMatch[2]);
        const navNextOffset = Number(navMatch[3]);
        if (
          navNextOffset === navEnd + 1 &&
          navEnd === expectedEnd &&
          navTotal === totalLines
        ) {
          metadataTrusted = true;
          hasNavTail = true;
          strippedContent = normalizedRaw.slice(0, navMatch.index);
          lines = strippedContent.split('\n');
        } else {
          metadataTrusted = false;
          lines = rawSplit;
        }
      } else if (totalLinesConsistent && rawLineCount === expectedLines) {
        const shortReadWithoutEof =
          !res.truncated &&
          reqLimitKnown &&
          expectedLines < requestedLimit! &&
          expectedEnd < totalLines;
        if (shortReadWithoutEof) {
          metadataTrusted = false;
          hasNavTail = false;
          lines = rawSplit;
        } else {
          metadataTrusted = true;
          hasNavTail = false;
          lines = rawSplit;
        }
      } else {
        metadataTrusted = false;
        hasNavTail = false;
        lines = normalizedRaw.length > 0 ? rawSplit : [];
      }
    }
  } else {
    // start_line / returned_lines / total_lines 任一缺失、无效或与 offset 矛盾 → 保守保留全部原文与空行，不剥离疑似尾注
    metadataTrusted = false;
    hasNavTail = false;
    lines = normalizedRaw.length > 0 ? normalizedRaw.split('\n') : [];
  }

  const boundaryUnknown = !metadataTrusted;
  const hitByteCutBoundary = Boolean(metadataTrusted && res.truncated && !hasNavTail);
  const truncatedBoundaryLineNo =
    hitByteCutBoundary && lines.length > 0 ? actualStartLine + lines.length - 1 : null;

  return {
    strippedContent,
    hasNavTail,
    lines,
    actualStartLine,
    returnedLinesKnown,
    metadataTrusted,
    boundaryUnknown,
    hitByteCutBoundary,
    truncatedBoundaryLineNo,
  };
}

/** 从绝对路径取文件名（POSIX `/` 与 Windows `\` 均支持）。 */
export function codeRefBasename(filePath: string): string {
  const s = String(filePath || '').replace(/[/\\]+$/, '');
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return idx >= 0 ? s.slice(idx + 1) : s;
}

/** 格式化行号区间：单行 `40`，多行 `40-52`。 */
export function formatCodeRefRange(lineStart: number, lineEnd: number): string {
  return Number.isFinite(lineEnd) && lineEnd > lineStart
    ? `${lineStart}-${lineEnd}`
    : `${lineStart}`;
}

/** pill / card 标题文案：`文件名:行号`，与 Web/Desktop CodeRefPill 一致。 */
export function formatCodeRefLabel(
  ref: Pick<LocalFileLinesRef, 'path' | 'lineStart' | 'lineEnd' | 'title'>,
): string {
  const name = codeRefBasename(ref.path) || ref.path;
  const range = formatCodeRefRange(ref.lineStart, ref.lineEnd);
  return name ? `${name}:${range}` : ref.title || 'code';
}

export function formatByteSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** XML 属性值反转义（与 server `_flops_ref_attr_escape` 对偶；`&amp;` 最后还原防二次解码）。 */
export function decodeXmlAttrValue(v: string): string {
  if (typeof v !== 'string' || v.indexOf('&') === -1) return v;
  return v
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 校验绝对本地文件路径（POSIX / Windows / UNC），拒绝相对路径、URL、控制字符和 `..` 越级段。 */
export function isValidLocalAbsPath(rawPath: unknown): rawPath is string {
  if (typeof rawPath !== 'string') return false;
  const p = rawPath.trim();
  if (!p || p.length > MAX_PATH_LENGTH) return false;
  if (hasControlChar(p)) return false;
  if (URL_SCHEME_RE.test(p)) return false;

  const isPosixAbs = p.startsWith('/') && !p.startsWith('//');
  const isWinAbs = WINDOWS_ABS_RE.test(p);
  const isUncAbs = UNC_ABS_RE.test(p);
  if (!isPosixAbs && !isWinAbs && !isUncAbs) return false;

  if (!codeRefBasename(p)) return false;
  if (isWinAbs && /^[A-Za-z]:[\\/]+$/.test(p)) return false;

  const segments = p.split(/[/\\]+/).filter(Boolean);
  if (segments.some((seg) => seg === '..')) return false;
  return true;
}

/** 校验执行端设备 ID（兼容 `dev_xxx` 与共享设备 `dev_shared@shared:owner_9`）。 */
export function isValidDeviceId(rawDeviceId: unknown): rawDeviceId is string {
  if (typeof rawDeviceId !== 'string') return false;
  const d = rawDeviceId.trim();
  if (!d || d.length > MAX_DEVICE_ID_LENGTH) return false;
  if (hasControlChar(d)) return false;
  if (d.includes('://')) return false;
  return DEVICE_ID_RE.test(d);
}

/** 严格解析 1-based 正整数行号（拒绝 `12abc`、负数、0、浮点、超大数）。 */
export function parseStrictLineNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1 || raw > MAX_LINE_NUMBER) return null;
    return raw;
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || !POSITIVE_INT_RE.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_LINE_NUMBER) return null;
  return n;
}

/**
 * 校验并规范化一条 `local_file_lines` 引用。
 * 任一关键字段（deviceId / path / lineStart / lineEnd）非法即返回 null，绝不宽松放行。
 */
export function validateLocalFileLinesRef(input: {
  kind?: unknown;
  deviceId?: unknown;
  path?: unknown;
  lineStart?: unknown;
  lineEnd?: unknown;
  title?: unknown;
  display?: unknown;
  excerpt?: unknown;
}): LocalFileLinesRef | null {
  if (input.kind !== undefined && input.kind !== 'local_file_lines') return null;
  if (!isValidDeviceId(input.deviceId)) return null;
  if (!isValidLocalAbsPath(input.path)) return null;

  const lineStart = parseStrictLineNumber(input.lineStart);
  if (lineStart === null) return null;

  let lineEnd: number;
  if (input.lineEnd === undefined || input.lineEnd === null || String(input.lineEnd).trim() === '') {
    lineEnd = lineStart;
  } else {
    const parsedEnd = parseStrictLineNumber(input.lineEnd);
    if (parsedEnd === null || parsedEnd < lineStart) return null;
    lineEnd = parsedEnd;
  }

  const deviceId = input.deviceId.trim();
  const path = input.path.trim();
  const rawTitle = typeof input.title === 'string' ? input.title.trim() : '';
  const fallbackTitle = `${codeRefBasename(path)}:${formatCodeRefRange(lineStart, lineEnd)}`;
  const title = rawTitle && !hasControlChar(rawTitle) ? rawTitle : fallbackTitle;

  const rawExcerpt =
    typeof input.excerpt === 'string' && input.excerpt.length > 0 ? input.excerpt : null;
  const display: CodeRefDisplayMode =
    input.display === 'card' && rawExcerpt !== null ? 'card' : 'inline';

  return {
    kind: 'local_file_lines',
    deviceId,
    path,
    lineStart,
    lineEnd,
    title,
    display,
    excerpt: display === 'card' ? rawExcerpt : null,
  };
}

/** 严格解析 `<flops_ref ...>` 属性串：仅允许标准 `name="val"` / `name='val'` 与历史 bareword `begin`。 */
export function parseFlopsRefAttributes(attrStr: string): Record<string, string> | null {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = attrStr.length;
  while (i < len) {
    while (i < len && /\s/.test(attrStr[i])) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && /[A-Za-z0-9_-]/.test(attrStr[i])) i += 1;
    const name = attrStr.slice(nameStart, i);
    if (!name || !/^[A-Za-z_][\w-]*$/.test(name)) return null;

    let j = i;
    while (j < len && /\s/.test(attrStr[j])) j += 1;

    // 历史成对块尾部的 bareword `begin`
    if (j >= len || attrStr[j] !== '=') {
      if (name === 'begin') {
        i = j;
        continue;
      }
      return null;
    }

    j += 1; // skip '='
    while (j < len && /\s/.test(attrStr[j])) j += 1;
    if (j >= len) return null;

    const quote = attrStr[j];
    if (quote !== '"' && quote !== "'") return null;
    const valStart = j + 1;
    const closeIdx = attrStr.indexOf(quote, valStart);
    if (closeIdx === -1) return null;

    const rawVal = attrStr.slice(valStart, closeIdx);
    if (rawVal.includes('\n') || rawVal.includes('\r')) return null;

    attrs[name] = decodeXmlAttrValue(rawVal);
    i = closeIdx + 1;
    if (i < len && !/\s/.test(attrStr[i])) return null;
  }
  return attrs;
}

/**
 * 解析流式未展开 `[[ref:...]]` 内文，严格对齐服务端 `message_normalize._parse_ref_marker_body`：
 *  - 路径允许含冒号（Windows 盘符），故从右向左切；
 *  - 可选末段 mode 仅限 `card` / `inline`（大小写不敏感）；
 *  - 行号段严格要求 `^(\d+)\s*-\s*(\d+)$`（1-based，`end >= start`；单行须写 `40-40`，与服务端一致，不接受无 `-end` 的单数字）；
 *  - device_id 不含冒号/方括号/空白且通过设备 ID 校验。
 */
export function parseRefMarkerBody(body: string): LocalFileLinesRef | null {
  let s = String(body || '').trim();
  if (!s || hasControlChar(s)) return null;

  const iTail = s.lastIndexOf(':');
  if (iTail > 0) {
    const tail = s.slice(iTail + 1).trim().toLowerCase();
    if (tail === 'card' || tail === 'inline') {
      s = s.slice(0, iTail);
    }
  }

  const iDev = s.lastIndexOf(':');
  if (iDev <= 0) return null;
  const deviceId = s.slice(iDev + 1).trim();
  if (!deviceId || !MARKER_DEVICE_ID_RE.test(deviceId)) return null;

  const rest = s.slice(0, iDev);
  const iRng = rest.lastIndexOf(':');
  if (iRng <= 0) return null;
  const rng = rest.slice(iRng + 1).trim();
  const path = rest.slice(0, iRng).trim();

  const mm = /^(\d+)\s*-\s*(\d+)$/.exec(rng);
  if (!path || !mm) return null;

  return validateLocalFileLinesRef({
    kind: 'local_file_lines',
    deviceId,
    path,
    lineStart: mm[1],
    lineEnd: mm[2],
    display: 'inline',
  });
}

function makeDegradedLabel(attrs: Record<string, string>, reason: DegradedCodeRefReason): string {
  const rawTitle = (attrs.title || String(attrs.mention || '').replace(/^@/, '')).trim();
  const safeTitle = rawTitle && !hasControlChar(rawTitle) ? rawTitle : '';
  const rawPath = (attrs.path || '').trim();
  const safeName = rawPath && !hasControlChar(rawPath) ? codeRefBasename(rawPath) : '';
  const base = safeTitle || safeName;
  if (reason === 'unknown_kind') {
    return base ? `${base}（暂不支持）` : '暂不支持的引用';
  }
  if (reason === 'incomplete_tag') {
    return base ? `${base}（引用未完成）` : '代码引用（未完成）';
  }
  return base ? `${base}（引用无效）` : '无效代码引用';
}

type StrictOpenTagScan = {
  openEnd: number; // index of '>'
  isSelfClosing: boolean;
  attrStr: string;
  attrs: Record<string, string>;
};

function hasFlopsRefNameBoundary(src: string, pos: number, posMax: number): boolean {
  const after = pos + '<flops_ref'.length;
  if (after >= posMax) return true;
  const ch = src[after];
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/' || ch === '>';
}

/**
 * 对未闭合/残缺的 `<flops_ref ...` 标签，计算可作为纯文本 `flops_raw_text` 原样输出的安全前缀止点：
 * 仅覆盖已规范闭合的 `name="val"` 属性对与紧随其后的 `name="` 起始引号（所有字符 100% 原样展示，绝不吞删任何字），
 * 避免标签内大量 `"` / `_` 落入 Markdown-It 的 `smartquotes` / `emphasis` 触发 O(N^2) 回扫或弯引号篡改。
 */
function scanRawFlopsRefPrefixEnd(src: string, start: number, posMax: number): number {
  const tagNameEnd = start + '<flops_ref'.length;
  const limit = Math.min(posMax, start + MAX_OPEN_TAG_CHARS);
  let i = tagNameEnd;

  while (i < limit) {
    const wsStart = i;
    while (i < limit && (src[i] === ' ' || src[i] === '\t')) i += 1;
    if (i >= limit) return wsStart;

    const nameStart = i;
    while (i < limit && /[A-Za-z0-9_-]/.test(src[i])) i += 1;
    const name = src.slice(nameStart, i);
    if (!name || !/^[A-Za-z_][\w-]*$/.test(name)) return wsStart;

    let j = i;
    while (j < limit && (src[j] === ' ' || src[j] === '\t')) j += 1;
    if (j >= limit || src[j] !== '=') {
      if (name === 'begin') {
        i = j;
        continue;
      }
      return wsStart;
    }

    j += 1; // skip '='
    while (j < limit && (src[j] === ' ' || src[j] === '\t')) j += 1;
    if (j >= limit) return wsStart;

    const quote = src[j];
    if (quote !== '"' && quote !== "'") return wsStart;

    let k = j + 1;
    let foundClose = -1;
    while (k < limit) {
      const ch = src[k];
      if (ch === quote) {
        foundClose = k;
        break;
      }
      if (ch === '<' || ch === '\n' || ch === '\r') break;
      k += 1;
    }

    if (foundClose === -1) {
      // 未闭合属性引号：消费到起始引号为止（含 `name="`），原样输出并把属性值及后续正文交回普通文本流
      return j + 1;
    }

    const afterClose = foundClose + 1;
    if (
      afterClose < limit &&
      src[afterClose] !== ' ' &&
      src[afterClose] !== '\t' &&
      src[afterClose] !== '/' &&
      src[afterClose] !== '>' &&
      src[afterClose] !== '\n' &&
      src[afterClose] !== '\r'
    ) {
      return j + 1;
    }

    i = afterClose;
  }

  return Math.max(tagNameEnd, i);
}

/**
 * 严格扫描合法完整的 `<flops_ref ...>` / `<flops_ref .../>` 开始标签：
 *  - 遵循服务端 `_flops_ref_attr_escape` 协议：引号内允许字面 `[[ref:`，禁止未转义 `<`、`\n`、`\r`；
 *  - 必须规范闭合到 `>` 且 `parseFlopsRefAttributes(attrStr)` 全部合法，且总长度不超过 `MAX_OPEN_TAG_CHARS`；
 *  - 任何未闭合引号、无引号非法属性（如 `<flops_ref title=unfinished keep this text > after`）或残缺标签
 *    一律返回 `null`，由调用方原样展示完整原文（安全不可点击、绝不做部分吞删）。
 */
function scanStrictOpeningFlopsRefTag(
  src: string,
  start: number,
  posMax: number,
): StrictOpenTagScan | null {
  const tagNameEnd = start + '<flops_ref'.length;
  const limit = Math.min(posMax, start + MAX_OPEN_TAG_CHARS);
  let i = tagNameEnd;
  let inQuote: '"' | "'" | null = null;

  while (i < limit) {
    const ch = src[i];
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      } else if (ch === '\n' || ch === '\r' || ch === '<') {
        return null;
      }
    } else {
      if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '<') {
        return null;
      } else if (ch === '>') {
        const isSelfClosing = i > tagNameEnd && src[i - 1] === '/';
        const attrEnd = isSelfClosing ? i - 1 : i;
        const attrStr = src.slice(tagNameEnd, attrEnd);
        const attrs = parseFlopsRefAttributes(attrStr);
        if (attrs === null) return null;
        return {
          openEnd: i,
          isSelfClosing,
          attrStr,
          attrs,
        };
      }
    }
    i += 1;
  }

  return null;
}

type EvaluatedFlopsRef =
  | { type: 'card'; ref: LocalFileLinesRef }
  | { type: 'inline'; payload: InlineCodeRefPayload };

function evaluateFlopsRefTag(attrs: Record<string, string> | null, excerpt: string | null): EvaluatedFlopsRef {
  if (attrs === null) {
    return {
      type: 'inline',
      payload: {
        status: 'degraded',
        reason: 'invalid_ref',
        label: '无效代码引用',
      },
    };
  }
  const kind = (attrs.kind || '').trim();
  if (kind !== 'local_file_lines') {
    return {
      type: 'inline',
      payload: {
        status: 'degraded',
        reason: 'unknown_kind',
        kind: kind || undefined,
        label: makeDegradedLabel(attrs, 'unknown_kind'),
      },
    };
  }
  const validated = validateLocalFileLinesRef({
    kind: 'local_file_lines',
    deviceId: attrs.device_id || attrs.executor_id,
    path: attrs.path,
    lineStart: attrs.line_start,
    lineEnd: attrs.line_end,
    title: attrs.title || String(attrs.mention || '').replace(/^@/, ''),
    display: attrs.display === 'card' ? 'card' : 'inline',
    excerpt,
  });
  if (!validated) {
    return {
      type: 'inline',
      payload: {
        status: 'degraded',
        reason: 'invalid_ref',
        kind: 'local_file_lines',
        label: makeDegradedLabel(attrs, 'invalid_ref'),
      },
    };
  }
  if (validated.display === 'card' && validated.excerpt) {
    return { type: 'card', ref: validated };
  }
  return {
    type: 'inline',
    payload: {
      status: 'valid',
      ref: { ...validated, display: 'inline', excerpt: null },
    },
  };
}

/** Markdown-It 最小类型面，避免耦合特定版本内部声明。 */
type MdToken = {
  block: boolean;
  content: string;
  meta: unknown;
  map?: [number, number] | null;
};

type MdBlockState = {
  src: string;
  bMarks: number[];
  eMarks: number[];
  tShift: number[];
  sCount: number[];
  blkIndent: number;
  line: number;
  push: (type: string, tag: string, nesting: number) => MdToken;
};

type InlineScanCursorCache = {
  closeSearchedFrom: number;
  closeIdx: number;
  markerCloseSearchedFrom: number;
  markerCloseIdx: number;
  nlSearchedFrom: number;
  nlIdx: number;
};

type MdInlineState = {
  src: string;
  pos: number;
  posMax: number;
  push: (type: string, tag: string, nesting: number) => MdToken;
  __flopsRefCursor?: InlineScanCursorCache;
};

function getInlineCursor(state: MdInlineState): InlineScanCursorCache {
  if (!state.__flopsRefCursor) {
    state.__flopsRefCursor = {
      closeSearchedFrom: Number.POSITIVE_INFINITY,
      closeIdx: -1,
      markerCloseSearchedFrom: Number.POSITIVE_INFINITY,
      markerCloseIdx: -1,
      nlSearchedFrom: Number.POSITIVE_INFINITY,
      nlIdx: -1,
    };
  }
  return state.__flopsRefCursor;
}

function findCachedMarkerClose(state: MdInlineState, from: number): number {
  const cache = getInlineCursor(state);
  if (
    from >= cache.markerCloseSearchedFrom &&
    (cache.markerCloseIdx === -1 || from <= cache.markerCloseIdx)
  ) {
    return cache.markerCloseIdx;
  }
  cache.markerCloseSearchedFrom = from;
  cache.markerCloseIdx = state.src.indexOf(']]', from);
  return cache.markerCloseIdx;
}

function findCachedNewline(state: MdInlineState, from: number): number {
  const cache = getInlineCursor(state);
  if (from >= cache.nlSearchedFrom && (cache.nlIdx === -1 || from <= cache.nlIdx)) {
    return cache.nlIdx;
  }
  cache.nlSearchedFrom = from;
  cache.nlIdx = state.src.indexOf('\n', from);
  return cache.nlIdx;
}

/** 单调游标查找下一个未转义 `</flops_ref>`：同段多枚未闭合标签 + 段尾闭标签时总扫描严格 O(N)。 */
function findCachedCloseTag(state: MdInlineState, from: number): number {
  const cache = getInlineCursor(state);
  if (from >= cache.closeSearchedFrom && (cache.closeIdx === -1 || from <= cache.closeIdx)) {
    return cache.closeIdx;
  }
  cache.closeSearchedFrom = from;
  cache.closeIdx = state.src.indexOf('</flops_ref>', from);
  return cache.closeIdx;
}

type MdLike = {
  block: {
    ruler: {
      before: (
        beforeName: string,
        ruleName: string,
        fn: (state: MdBlockState, startLine: number, endLine: number, silent: boolean) => boolean,
        options?: { alt?: string[] },
      ) => void;
    };
  };
  inline: {
    ruler: {
      after: (
        afterName: string,
        ruleName: string,
        fn: (state: MdInlineState, silent: boolean) => boolean,
      ) => void;
    };
  };
};

/** Markdown 围栏起止行（含可选 blockquote 前缀）：未闭合 `<flops_ref>` 绝不可跨越围栏借用代码块内的 `</flops_ref>`。 */
const MARKDOWN_FENCE_LINE_RE = /^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}(?:`{3,}|~{3,})/;

function isMarkdownFenceLine(line: string): boolean {
  return MARKDOWN_FENCE_LINE_RE.test(line);
}

/** 按 CommonMark 反引号游程规则判断 `end` 处是否位于未闭合行内反引号代码跨度内（防止借用 `` `</flops_ref>` ``）。 */
function hasUnclosedBacktickBefore(src: string, from: number, end: number): boolean {
  let openRunLen = 0;
  let i = from;
  while (i < end) {
    if (src.charCodeAt(i) === 0x60 /* '`' */) {
      let runEnd = i + 1;
      while (runEnd < end && src.charCodeAt(runEnd) === 0x60) runEnd += 1;
      const runLen = runEnd - i;
      if (openRunLen === 0) {
        openRunLen = runLen;
      } else if (openRunLen === runLen) {
        openRunLen = 0;
      }
      i = runEnd;
    } else {
      i += 1;
    }
  }
  return openRunLen !== 0;
}

/**
 * 保守不变量：把跨行歧义块（例如外层未闭合与后续卡片冲突，或摘录中含字面 `<flops_ref` 无法可靠区分归属）
 * 整段退化为不可点击纯文本段落，绝不吞正文、绝不建立可能指错文件的链接。
 */
function emitDegradedRawBlockParagraphs(
  state: MdBlockState,
  rawLines: string[],
  startLine: number,
  closeLine: number,
): void {
  let buf: string[] = [];
  const flush = () => {
    if (buf.length === 0) return;
    const pOpen = state.push('paragraph_open', 'p', 1);
    pOpen.map = [startLine, closeLine + 1];
    const tok = state.push('flops_raw_text', '', 0);
    tok.block = false;
    tok.content = buf.join('\n');
    state.push('paragraph_close', 'p', -1);
    buf = [];
  };
  for (const ln of rawLines) {
    if (ln.trim().length === 0) {
      flush();
    } else {
      buf.push(ln);
    }
  }
  flush();
}

/**
 * 原生 Markdown-It 插件（保守、易审计不变量）：
 *  1. 自闭合 `<flops_ref .../>` 与严格服务端口径 `[[ref:path:start-end:device]]` 语义无歧义，校验通过即渲染可点击 pill；
 *     非法/未闭合形态一律以 `flops_raw_text` 原样展示完整原文（不可点击、绝不吞字）。
 *  2. 成对 `<flops_ref ...>excerpt</flops_ref>` 仅在同时满足以下 4 条保守不变量时才解析为卡片/引用：
 *     (a) 开始标签通过严格 XML 属性校验；
 *     (b) 首个 `</flops_ref>` 在有界行数（64）与字符数（32KB）内；
 *     (c) `excerpt` 不跨越 Markdown 围栏（```` ``` ````/`~~~`）且 `</flops_ref>` 不处于未闭合行内反引号内；
 *     (d) `excerpt` 内不含任何 `<flops_ref`（客户端无法在不改服务端协议前提下可靠区分“未闭合外层借用后续闭标签”与
 *         “合法摘录含字面 `<flops_ref`”，遇此歧义一律将整段退化为不可点击原文，绝不建立可能指错文件的链接）。
 */
export function flopsCodeRefMarkdownPlugin(md: unknown): void {
  const m = md as MdLike;

  // 1. Block rule: 有界/线性扫描行首成对 `<flops_ref ...>...</flops_ref>`（O(matched_lines)，严禁拼接剩余全文导致 O(N^2)）
  m.block.ruler.before(
    'html_block',
    'flops_ref_block',
    (state, startLine, endLine, silent) => {
      if (state.sCount[startLine] - state.blkIndent >= 4) return false;

      const lineStartPos = state.bMarks[startLine] + state.tShift[startLine];
      const lineEndPos = state.eMarks[startLine];
      if (!state.src.startsWith('<flops_ref', lineStartPos)) return false;
      if (!hasFlopsRefNameBoundary(state.src, lineStartPos, lineEndPos)) return false;

      const getLineSlice = (ln: number): string => {
        const contentStart =
          ln === startLine
            ? lineStartPos
            : state.bMarks[ln] + Math.min(state.tShift[ln], state.blkIndent);
        return state.src.slice(contentStart, state.eMarks[ln]);
      };

      // 第一步：仅扫描严格合法的开始标签（最多跨 MAX_OPEN_TAG_LINES 行），自闭合 `<flops_ref .../>` O(1) 退回 inline rule
      const openLimitLine = Math.min(endLine, startLine + MAX_OPEN_TAG_LINES);
      let openBuf = '';
      let openScan: StrictOpenTagScan | null = null;
      let openEndLine = startLine;

      for (let ln = startLine; ln < openLimitLine; ln += 1) {
        const text = getLineSlice(ln);
        if (ln > startLine) {
          if (text.trim().length === 0) return false;
          openBuf += '\n';
        }
        openBuf += text;
        if (openBuf.length > MAX_OPEN_TAG_CHARS) return false;
        const candidate = scanStrictOpeningFlopsRefTag(openBuf, 0, openBuf.length);
        if (candidate !== null) {
          openScan = candidate;
          openEndLine = ln;
          break;
        }
        // 已出现 `>` 或后续 `<` 仍未能通过严格属性校验 → 非法开始标签，立刻退回原文展示
        if (
          text.includes('>') ||
          text.indexOf('<', ln === startLine ? '<flops_ref'.length : 0) !== -1
        ) {
          return false;
        }
      }

      if (!openScan || openScan.isSelfClosing) {
        return false;
      }

      // 第二步：在有界行数（MAX_PAIRED_BLOCK_LINES）与字符预算（MAX_PAIRED_EXCERPT_CHARS）内寻找首个 `</flops_ref>`；
      // 途中若遇 Markdown 围栏行（``` / ~~~），立刻放弃匹配交回原生 fence 规则，绝不借用代码块内的闭标签。
      const closeToken = '</flops_ref>';
      const scanEndLimit = Math.min(endLine, openEndLine + MAX_PAIRED_BLOCK_LINES);
      const openLineAfterTag = openBuf.slice(openScan.openEnd + 1);
      const excerptParts: string[] = [];
      let excerptChars = 0;
      let closeLine = -1;
      let trailingText = '';

      const sameLineCloseIdx = openLineAfterTag.indexOf(closeToken);
      if (sameLineCloseIdx !== -1) {
        if (sameLineCloseIdx > MAX_PAIRED_EXCERPT_CHARS) return false;
        const candidateExcerpt = openLineAfterTag.slice(0, sameLineCloseIdx);
        if (hasUnclosedBacktickBefore(candidateExcerpt, 0, candidateExcerpt.length)) {
          return false;
        }
        excerptParts.push(candidateExcerpt);
        closeLine = openEndLine;
        trailingText = openLineAfterTag.slice(sameLineCloseIdx + closeToken.length);
      } else {
        excerptChars += openLineAfterTag.length;
        if (excerptChars > MAX_PAIRED_EXCERPT_CHARS) return false;
        excerptParts.push(openLineAfterTag);

        for (let ln = openEndLine + 1; ln < scanEndLimit; ln += 1) {
          const lineText = getLineSlice(ln);
          if (isMarkdownFenceLine(lineText)) {
            // 遇到 Markdown 围栏行：绝不跨越围栏去借用代码块中的 `</flops_ref>`
            return false;
          }
          const idx = lineText.indexOf(closeToken);
          if (idx !== -1) {
            if (excerptChars + 1 + idx > MAX_PAIRED_EXCERPT_CHARS) return false;
            const beforeClose = lineText.slice(0, idx);
            if (hasUnclosedBacktickBefore(beforeClose, 0, beforeClose.length)) {
              return false;
            }
            excerptParts.push(beforeClose);
            closeLine = ln;
            trailingText = lineText.slice(idx + closeToken.length);
            break;
          }
          excerptChars += 1 + lineText.length;
          if (excerptChars > MAX_PAIRED_EXCERPT_CHARS) return false;
          excerptParts.push(lineText);
        }
      }

      if (closeLine === -1) return false;

      const excerpt = excerptParts.join('\n');
      if (hasUnclosedBacktickBefore(excerpt, 0, excerpt.length)) {
        return false;
      }

      // 单行成对且同行后有正文 → 交给 inline rule 保持句内自然混排（含歧义整段安全退化）
      if (closeLine === startLine && trailingText.trim().length > 0) {
        return false;
      }

      if (silent) return true;

      // 保守不变量 (d)：摘录内出现任何 `<flops_ref` 时客户端无法可靠区分“未闭合外层借用后续闭标签”与
      // “合法摘录含字面 `<flops_ref`”，整段退化为不可点击纯文本原文，绝不建立可能指错文件的链接。
      if (excerpt.includes('<flops_ref')) {
        const rawSpan = `${openBuf.slice(0, openScan.openEnd + 1)}${excerpt}${closeToken}`;
        emitDegradedRawBlockParagraphs(state, rawSpan.split('\n'), startLine, closeLine);
        if (trailingText.trim().length > 0) {
          const pOpen = state.push('paragraph_open', 'p', 1);
          pOpen.map = [closeLine, closeLine + 1];
          const inlineTok = state.push('inline', '', 0);
          inlineTok.content = trailingText.trim();
          inlineTok.map = [closeLine, closeLine + 1];
          state.push('paragraph_close', 'p', -1);
        }
        state.line = closeLine + 1;
        return true;
      }

      const evaluated = evaluateFlopsRefTag(openScan.attrs, excerpt);

      if (evaluated.type === 'card') {
        const tok = state.push('flops_code_card', '', 0);
        tok.block = true;
        tok.map = [startLine, closeLine + 1];
        tok.meta = { ref: evaluated.ref };
      } else {
        const pOpen = state.push('paragraph_open', 'p', 1);
        pOpen.map = [startLine, closeLine + 1];
        const refTok = state.push('flops_code_ref', '', 0);
        refTok.block = false;
        refTok.meta = { payload: evaluated.payload };
        state.push('paragraph_close', 'p', -1);
      }

      if (trailingText.trim().length > 0) {
        const pOpen = state.push('paragraph_open', 'p', 1);
        pOpen.map = [closeLine, closeLine + 1];
        const inlineTok = state.push('inline', '', 0);
        inlineTok.content = trailingText.trim();
        inlineTok.map = [closeLine, closeLine + 1];
        state.push('paragraph_close', 'p', -1);
      }

      state.line = closeLine + 1;
      return true;
    },
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  );

  // 2. Inline rule: 严格合法的 `<flops_ref .../>`、单段成对 `<flops_ref ...>...</flops_ref>` 与 `[[ref:...]]`；
  //    任何非法或未闭合标签一律原样保留完整原文（安全不可点击，绝不做部分吞删）。
  m.inline.ruler.after('backticks', 'flops_ref_inline', (state, silent) => {
    const pos = state.pos;
    const posMax = state.posMax;
    const ch = state.src.charCodeAt(pos);

    const emitLiteralRaw = (rawText: string): boolean => {
      if (!silent) {
        const tok = state.push('flops_raw_text', '', 0);
        tok.block = false;
        tok.content = rawText;
      }
      state.pos = pos + rawText.length;
      return true;
    };

    // Branch A: `<flops_ref...`
    if (ch === 0x3c /* '<' */ && state.src.startsWith('<flops_ref', pos)) {
      if (!hasFlopsRefNameBoundary(state.src, pos, posMax)) return false;

      const openScan = scanStrictOpeningFlopsRefTag(state.src, pos, posMax);
      if (openScan === null) {
        // 非法或未闭合开始标签：原样以纯文本输出标签前缀（含已闭合属性与未闭合起始引号），
        // 后续全部正文零吞删保留，同时避免标签内引号/下划线触发 Markdown-It smartquotes O(N^2) 回扫
        const rawEnd = scanRawFlopsRefPrefixEnd(state.src, pos, posMax);
        return emitLiteralRaw(state.src.slice(pos, rawEnd));
      }

      if (openScan.isSelfClosing) {
        if (!silent) {
          const evaluated = evaluateFlopsRefTag(openScan.attrs, null);
          const tok = state.push('flops_code_ref', '', 0);
          tok.block = false;
          tok.meta = {
            payload:
              evaluated.type === 'inline'
                ? evaluated.payload
                : ({ status: 'valid', ref: evaluated.ref } satisfies InlineCodeRefPayload),
          };
        }
        state.pos = openScan.openEnd + 1;
        return true;
      }

      // 成对开始标签 `<flops_ref ...>`：应用与 block rule 一致的保守不变量：
      //  - 缺闭标签、超过行数/字符上限、跨越围栏行或 `</flops_ref>` 位于未闭合反引号代码内 → 仅保留开始标签原文；
      //  - 摘录内出现 `<flops_ref`（无法可靠区分未闭合借用与合法字面摘录）→ 整段 `[pos, closeEnd]` 安全退化为不可点击原文。
      const closeToken = '</flops_ref>';
      const excerptStart = openScan.openEnd + 1;
      const closeIdx = findCachedCloseTag(state, excerptStart);
      let hasBoundedClose =
        closeIdx !== -1 &&
        closeIdx + closeToken.length <= posMax &&
        closeIdx - excerptStart <= MAX_PAIRED_EXCERPT_CHARS;

      if (hasBoundedClose) {
        let nlCount = 0;
        for (let k = excerptStart; k < closeIdx; k += 1) {
          if (state.src.charCodeAt(k) === 0x0a /* '\n' */) {
            nlCount += 1;
            if (nlCount > MAX_PAIRED_BLOCK_LINES) {
              hasBoundedClose = false;
              break;
            }
          }
        }
      }

      if (hasBoundedClose) {
        if (hasUnclosedBacktickBefore(state.src, excerptStart, closeIdx)) {
          hasBoundedClose = false;
        }
      }

      if (!hasBoundedClose) {
        // 无合法闭标签/超限/闭标签在行内代码内：保留开始标签原文，绝不吞后续正文或反引号代码
        return emitLiteralRaw(state.src.slice(pos, openScan.openEnd + 1));
      }

      const excerpt = state.src.slice(excerptStart, closeIdx);
      if (
        excerpt.includes('<flops_ref') ||
        excerpt.split('\n').some((ln) => isMarkdownFenceLine(ln))
      ) {
        // 歧义跨度：整段退化为不可点击纯文本，绝不吞正文，也绝不建立可能指错文件的链接
        return emitLiteralRaw(state.src.slice(pos, closeIdx + closeToken.length));
      }

      const evaluated = evaluateFlopsRefTag(openScan.attrs, excerpt);

      if (!silent) {
        if (evaluated.type === 'card') {
          const tok = state.push('flops_code_card', '', 0);
          tok.block = true;
          tok.meta = { ref: evaluated.ref };
        } else {
          const tok = state.push('flops_code_ref', '', 0);
          tok.block = false;
          tok.meta = { payload: evaluated.payload };
        }
      }
      state.pos = closeIdx + closeToken.length;
      return true;
    }

    // Branch B: `[[ref:...`
    if (ch === 0x5b /* '[' */ && state.src.startsWith('[[ref:', pos)) {
      const bodyStart = pos + '[[ref:'.length;
      const closeIdx = findCachedMarkerClose(state, bodyStart);
      const nextNl = findCachedNewline(state, bodyStart);
      const nextMarker = state.src.indexOf('[[ref:', bodyStart);

      if (
        closeIdx !== -1 &&
        closeIdx + 2 <= posMax &&
        (nextNl === -1 || closeIdx < nextNl) &&
        (nextMarker === -1 || closeIdx < nextMarker)
      ) {
        const body = state.src.slice(bodyStart, closeIdx);
        const validated = parseRefMarkerBody(body);
        if (!validated) {
          // 裸 marker 语法非法：按服务端口径原样保留
          return emitLiteralRaw('[[ref:');
        }
        if (!silent) {
          const tok = state.push('flops_code_ref', '', 0);
          tok.block = false;
          tok.meta = {
            payload: {
              status: 'valid',
              ref: { ...validated, display: 'inline', excerpt: null },
            } satisfies InlineCodeRefPayload,
          };
        }
        state.pos = closeIdx + 2;
        return true;
      }

      // 未闭合 `[[ref:...`（含流式尾片与同行后续正文）：原样展示完整原文，绝不部分吞删
      return emitLiteralRaw('[[ref:');
    }

    return false;
  });
}

/** 文件类型判定（与 Web `cocoderFileKind.js` 同口径，在读远端文件前先拦截明确二进制/媒体）。 */
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const PDF_EXTS = new Set(['pdf']);
const BINARY_EXTS = new Set([
  'zip', '7z', 'rar', 'gz', 'tgz', 'bz2', 'xz', 'tar', 'zst',
  'exe', 'dll', 'so', 'dylib', 'o', 'a', 'obj', 'lib', 'class', 'jar', 'wasm', 'pyc', 'pyo',
  'dmg', 'iso', 'msi', 'pkg', 'deb', 'rpm', 'apk', 'aab', 'appimage',
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  'db', 'sqlite', 'sqlite3', 'mdb', 'realm',
  'mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'aac', 'wma', 'aiff',
  'ico', 'icns', 'psd', 'ai', 'sketch', 'fig', 'blend', 'fbx', 'glb', 'gltf',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pages', 'numbers', 'key',
  'bin', 'dat', 'pdb', 'pack', 'idx', 'npy', 'npz', 'pt', 'pth', 'onnx', 'safetensors',
]);

export function classifyLocalFileKind(filePath: string): LocalFileKind {
  const base = codeRefBasename(filePath);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'text';
  const ext = base.slice(dot + 1).toLowerCase();
  if (ext === 'svg') return 'text';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (BINARY_EXTS.has(ext)) return 'binary';
  return 'text';
}

/**
 * 对无扩展名/冷门扩展名文件在执行端 `safe_read_text(..., errors="ignore")` 响应上做尽力而为的启发式二进制识别。
 * 协议限制：执行端读文本时使用 `utf-8 errors="ignore"` 会静默丢弃非法 UTF-8 字节且不返回原始字节/MIME，
 * 因此**客户端无法对所有无扩展名二进制保证 100% 识别**；此处仅拦截明确魔数与高密度控制字符，不假称完全识别。
 */
export function isLikelyBinaryContent(content: string): boolean {
  if (!content) return false;
  if (
    content.startsWith('\x7fELF') ||
    content.startsWith('PNG\r\n\x1a\n') ||
    content.startsWith('PNG\n\x1a\n') ||
    content.startsWith('%PDF-') ||
    content.startsWith('PK\x03\x04') ||
    content.startsWith('SQLite format 3\x00') ||
    content.startsWith('GIF87a') ||
    content.startsWith('GIF89a')
  ) {
    return true;
  }
  const sampleLen = Math.min(content.length, 4096);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const code = content.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x08) ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      controlCount += 1;
    }
  }
  return controlCount >= 8 && controlCount / sampleLen > 0.02;
}

/** 截断超长单行，防止 50KB 压缩单行卡死 RN 布局与正则分词。 */
export function clipDisplayCodeLine(
  line: string,
  maxChars: number,
): { text: string; clipped: boolean; originalLength: number } {
  if (line.length <= maxChars) {
    return { text: line, clipped: false, originalLength: line.length };
  }
  return {
    text: line.slice(0, maxChars),
    clipped: true,
    originalLength: line.length,
  };
}

/** 扩展名 → 展示用语言短名（与 Web CodeClipCard.jsx 一致）。 */
const EXT_LANG: Record<string, string> = {
  js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js', ts: 'ts', tsx: 'tsx',
  py: 'py', rb: 'rb', sh: 'sh', bash: 'sh', zsh: 'sh',
  go: 'go', rs: 'rust', java: 'java', c: 'c', h: 'c', cpp: 'c++', cc: 'c++', hpp: 'c++', cs: 'c#',
  php: 'php', swift: 'swift', kt: 'kotlin', scala: 'scala',
  css: 'css', scss: 'scss', less: 'less',
  json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml',
  html: 'html', xml: 'xml', vue: 'vue', svelte: 'svelte',
  md: 'md', sql: 'sql', r: 'r', pl: 'perl', lua: 'lua',
};

export function codeRefLanguageFromPath(filePath: string): { ext: string; lang: string } {
  const name = codeRefBasename(filePath);
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return { ext, lang: EXT_LANG[ext] || '' };
}

const HASH_EXTS = new Set(['py', 'rb', 'sh', 'bash', 'zsh', 'yaml', 'yml', 'toml', 'r', 'pl', 'perl']);
const CLIKE_EXTS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'cc', 'hpp',
  'cs', 'php', 'swift', 'kt', 'scala', 'css', 'scss', 'less', 'sql', 'lua', 'json',
]);

const KEYWORDS = new Set([
  'abstract', 'and', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'def', 'default', 'del', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'final',
  'finally', 'float', 'fn', 'for', 'from', 'func', 'function', 'global', 'goto', 'if', 'impl',
  'import', 'in', 'int', 'interface', 'is', 'lambda', 'let', 'match', 'mod', 'mut', 'new', 'nil',
  'none', 'not', 'null', 'or', 'package', 'pass', 'private', 'protected', 'public', 'pub', 'raise',
  'return', 'self', 'static', 'struct', 'super', 'switch', 'this', 'throw', 'throws', 'trait', 'true',
  'try', 'type', 'typeof', 'undefined', 'use', 'using', 'var', 'void', 'while', 'with', 'yield',
]);

const CLIKE_RE = /(\/\*[\s\S]*?\*\/)|(\/\/[^\n]*)|(`(?:\\[\s\S]|[^`\\])*`|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')|(\b\d[\w.]*)|([A-Za-z_$][\w$]*)/g;
const HASH_RE = /(#[^\n]*)|("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')|(\b\d[\w.]*)|([A-Za-z_$][\w$]*)/g;
const PLAIN_RE = /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')|(\b\d[\w.]*)|([A-Za-z_$][\w$]*)/g;

/** 极简防御式单行高亮分词（超长行跳过正则直接返回纯文本防卡顿）。 */
export function tokenizeCodeLine(line: string, ext: string): HighlightToken[] {
  if (!line || line.length > MAX_HIGHLIGHT_LINE_CHARS) {
    return [{ kind: 'plain', text: line }];
  }
  try {
    let re: RegExp;
    let cls: Array<HighlightTokenKind | null>;
    if (HASH_EXTS.has(ext)) {
      re = HASH_RE;
      cls = [null, 'com', 'str', 'num', 'kw'];
    } else if (CLIKE_EXTS.has(ext)) {
      re = CLIKE_RE;
      cls = [null, 'com', 'com', 'str', 'num', 'kw'];
    } else {
      re = PLAIN_RE;
      cls = [null, 'str', 'num', 'kw'];
    }

    const out: HighlightToken[] = [];
    let last = 0;
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(line)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (m.index > last) {
        out.push({ kind: 'plain', text: line.slice(last, m.index) });
      }
      let kind: HighlightTokenKind = 'plain';
      for (let g = 1; g < m.length; g += 1) {
        if (m[g] != null) {
          const c = cls[g];
          if (c === 'kw') {
            kind = KEYWORDS.has(m[0]) ? 'kw' : 'plain';
          } else if (c) {
            kind = c;
          }
          break;
        }
      }
      out.push({ kind, text: m[0] });
      last = m.index + m[0].length;
    }
    if (last < line.length) {
      out.push({ kind: 'plain', text: line.slice(last) });
    }
    return out.length > 0 ? out : [{ kind: 'plain', text: line }];
  } catch {
    return [{ kind: 'plain', text: line }];
  }
}

/**
 * 将 `/api/cocoder/read_file` 错误分类为稳定原因码（与 Web cocoderRefWorkspacePick.js 一致）。
 */
export function classifyCodeRefReadError(err: unknown): CodeRefErrorReason {
  const status =
    err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : undefined;
  const rawMsg =
    err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message || '')
      : String(err || '');
  const m = rawMsg.toLowerCase();

  if (status === 401 || status === 403) return 'not-accessible';
  if (status === 404) return 'not-found';
  if (/does not exist|not exist|no such file|http 404/.test(m)) return 'not-found';
  if (/outside workspace|permission denied|http 403|http 401|forbidden|shared browser|not allowed|unauthorized/.test(m)) {
    return 'not-accessible';
  }
  if (/is offline|not registered|not online|ambiguous|missing capabilities/.test(m)) {
    return 'executor-offline';
  }
  if (/not a file|is a directory|binary|unsupported|image/.test(m)) {
    return 'unsupported-kind';
  }
  return 'open-failed';
}

/** 面向用户的安全错误文案（不泄露 token/敏感堆栈）。 */
export function formatCodeRefReadErrorMessage(filePath: string, reason: CodeRefErrorReason): string {
  const name = codeRefBasename(filePath) || '该文件';
  switch (reason) {
    case 'executor-offline':
      return `无法读取「${name}」：目标设备离线或不可用`;
    case 'not-accessible':
      return `无法读取「${name}」：无权访问该设备或文件路径`;
    case 'not-found':
      return `无法读取「${name}」：目标文件不存在`;
    case 'unsupported-kind':
      return `无法查看「${name}」：按文件扩展名判定为媒体或二进制格式，不支持按代码行查看`;
    case 'unsupported-kind-heuristic':
      return `无法查看「${name}」：在返回内容中检测到二进制特征，不支持按代码行查看（受远端文本解码协议限制，无扩展名二进制无法保证完全识别）`;
    case 'file-too-large-unreachable':
      return `无法定位「${name}」目标行：文件超出远端单次读取字节上限`;
    case 'out-of-range':
      return `无法定位「${name}」目标行：目标行号超出文件总行数`;
    case 'unauthenticated':
      return `无法读取「${name}」：当前未登录，请先登录后重试`;
    default:
      return `读取「${name}」失败，请稍后重试`;
  }
}
