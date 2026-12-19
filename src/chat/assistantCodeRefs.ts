/**
 * Assistant Markdown 本地代码行引用解析、校验、Markdown-It 插件与轻量高亮工具（方案 A）。
 *
 * 严格遵循既有服务端协议（backend/agent/conversation_system/message_normalize.py）、
 * 执行端协议（FlopsDesktop/python_core/shared/service/runtime_service.py）与
 * Web/Desktop 语义（AssistantMarkdownWithRefs.jsx + CodeClipCard.jsx + cocoderFileKind.js）：
 *  - 属性解析强制唯一键（拒绝重复 path / device_id / executor_id / begin 等）与严格 XML 实体校验
 *    （仅放行 `&amp;` / `&lt;` / `&gt;` / `&quot;` / `&apos;`，拒绝裸 `&` 或残缺实体）；
 *  - 通过 Markdown-It 两阶段单遍 AST 插件（Stage 1 `inline.ruler.after('backticks')` 中性分词 +
 *    Stage 2 `core.ruler.after('inline')` 整消息一次配对与重建，零二次搜索）：
 *    1) 原生 Markdown-It 优先保护全部围栏代码块（```` ``` ````/`~~~`/嵌套列表围栏/blockquote 围栏）、
 *       4 空格缩进代码块、反斜杠转义、行内反引号跨度及链接/图片目的地（`[文字](</flops_ref>)` 等）；
 *    2) 干净无歧义的合法 `display="card"`（含单行/多行/跨段空行，<= 16 行且 <= 16KB，摘录不含 `<flops_ref` 且不跨代码块）
 *       完整渲染可点击 `CodeClipCard`；合法历史 `begin` 与空卡片退化为可点击行内 pill；
 *    3) 任何开标签疑似前缀（不论超长 >8KB、属性换行、残缺引号、重复属性、非法实体还是流式截断）在未确定结束前，
 *       以及任何歧义/未知 `kind`/超限/未闭合成对作用域，一律将整个受影响范围作为不可点击原子纯文本 `flops_raw_text`
 *       原样保真（保留空行、行尾空格、`__init__` 与 `&amp;`），彻底禁止内层字面自闭合被误点；
 *    4) 空行后紧跟 4 空格缩进行结尾的 Python card 与 CommonMark 缩进代码块结构同构，属当前协议固有歧义，
 *       保守退化且明确记录边界，不引入脆弱启发式。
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

/** 单标签与合法成对卡片有界扫描上限（超过 8KB 的开标签不渲染为可点击卡片/pill；64KB 内仍做严格唯一属性校验以确认真实服务端闭合边界）。 */
const MAX_OPEN_TAG_CHARS = 8_192;
const MAX_OVERSIZED_OPEN_ATTR_VALIDATE_CHARS = 65_536;
const MAX_CARD_EXCERPT_LINES = 16;
const MAX_CARD_EXCERPT_CHARS = 16_384;
const SERVER_ESCAPED_CLOSE_LITERAL = '<\u200b/flops_ref>';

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

/** XML 属性值严格反转义：仅允许服务端 `_flops_ref_attr_escape` 产出的 5 种合法实体，拒绝裸 `&` 与残缺/未知实体。 */
export function decodeXmlAttrValueStrict(v: string): string | null {
  if (typeof v !== 'string') return null;
  if (v.indexOf('&') === -1) return v;
  let out = '';
  let i = 0;
  const len = v.length;
  while (i < len) {
    const amp = v.indexOf('&', i);
    if (amp === -1) {
      out += v.slice(i);
      break;
    }
    out += v.slice(i, amp);
    if (v.startsWith('&amp;', amp)) {
      out += '&';
      i = amp + 5;
    } else if (v.startsWith('&lt;', amp)) {
      out += '<';
      i = amp + 4;
    } else if (v.startsWith('&gt;', amp)) {
      out += '>';
      i = amp + 4;
    } else if (v.startsWith('&quot;', amp)) {
      out += '"';
      i = amp + 6;
    } else if (v.startsWith('&apos;', amp)) {
      out += "'";
      i = amp + 6;
    } else {
      // 裸 `&` 或残缺实体（如 `&amp`、`&lt`、`&foo;`）：严格拒绝
      return null;
    }
  }
  return out;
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

type ParsedAttrsMeta = {
  attrs: Record<string, string>;
  hasBegin: boolean;
};

function parseFlopsRefAttributesWithMeta(attrStr: string): ParsedAttrsMeta | null {
  const attrs: Record<string, string> = {};
  const seen = new Set<string>();
  let hasBegin = false;
  let i = 0;
  const len = attrStr.length;
  while (i < len) {
    while (i < len && /\s/.test(attrStr[i])) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && /[A-Za-z0-9_-]/.test(attrStr[i])) i += 1;
    const name = attrStr.slice(nameStart, i);
    if (!name || !/^[A-Za-z_][\w-]*$/.test(name)) return null;
    if (seen.has(name)) return null;

    let j = i;
    while (j < len && /\s/.test(attrStr[j])) j += 1;

    // 历史成对块尾部的 bareword `begin`（不允许重复出现，也不污染 attrs 键空间）
    if (j >= len || attrStr[j] !== '=') {
      if (name === 'begin') {
        seen.add('begin');
        hasBegin = true;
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

    const decoded = decodeXmlAttrValueStrict(rawVal);
    if (decoded === null) return null;

    seen.add(name);
    attrs[name] = decoded;
    i = closeIdx + 1;
    if (i < len && !/\s/.test(attrStr[i])) return null;
  }

  if (seen.has('device_id') && seen.has('executor_id')) return null;
  if (seen.has('display') && attrs.display !== 'inline' && attrs.display !== 'card') return null;
  return { attrs, hasBegin };
}

/**
 * 严格解析 `<flops_ref ...>` 属性串：
 *  - 仅允许标准 `name="val"` / `name='val'` 与历史 bareword `begin`；
 *  - 严格拒绝重复属性名（含重复 `path` / `device_id` / `begin` 以及 `device_id` 与 `executor_id` 并存）；
 *  - 严格校验属性值 XML 实体（拒绝裸 `&` 与残缺实体）；
 *  - 若出现 `display` 属性，仅允许 `'inline'` 或 `'card'`。
 */
export function parseFlopsRefAttributes(attrStr: string): Record<string, string> | null {
  return parseFlopsRefAttributesWithMeta(attrStr)?.attrs ?? null;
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

type OpenTagTrust = 'valid' | 'oversized_valid' | 'untrusted';

type FlopsRefTagScan =
  | {
      kind: 'self_closing';
      end: number; // index after '>'
      parsed: ParsedAttrsMeta | null;
    }
  | {
      kind: 'paired_open';
      end: number; // index after '>'
      parsed: ParsedAttrsMeta | null;
      trust: OpenTagTrust;
    }
  | {
      kind: 'suspected_open';
      end: number; // safe literal slice end before next `<` / `` ` `` / `\n` / link / `[[ref:`
    };

function hasFlopsRefNameBoundary(src: string, pos: number, posMax: number): boolean {
  const after = pos + '<flops_ref'.length;
  if (after >= posMax) return true;
  const ch = src[after];
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/' || ch === '>';
}

function isEscapedByBackslash(src: string, idx: number): boolean {
  let count = 0;
  let k = idx - 1;
  while (k >= 0 && src.charCodeAt(k) === 0x5c /* '\\' */) {
    count += 1;
    k -= 1;
  }
  return count % 2 === 1;
}

/**
 * 扫描残缺/未闭合 `<flops_ref...` 或 `[[ref:...` 的原文保真止点（无长度截断，每字符至多访问一次，总复杂度严格 O(N)）：
 *  - 在遇到下一个 `<`、行内反引号 `` ` ``、换行 `\n`/`\r`、下一个 `[[ref:`（以及同行存在 Markdown 链接语法 `](` 时的 `[` / `![`）
 *    前逐字符推进；
 *  - 若止点字符前紧贴奇数个反斜杠 `\`（CommonMark 转义，如 `\<flops_ref`、`\[[ref:`），
 *    止点回退到反斜杠之前，保证原生 `escape` 规则继续接管转义而不把转义字面误变为可点击引用。
 */
function scanMalformedLiteralEnd(
  src: string,
  start: number,
  posMax: number,
  prefixLen: number,
  stopForLinks: boolean,
): number {
  let i = start + prefixLen;
  let brokeOnEscapable = false;

  while (i < posMax) {
    const ch = src.charCodeAt(i);
    if (ch === 0x0a /* '\n' */ || ch === 0x0d /* '\r' */) {
      break;
    }
    if (ch === 0x3c /* '<' */ || ch === 0x60 /* '`' */) {
      brokeOnEscapable = true;
      break;
    }
    if (ch === 0x5b /* '[' */ && src.startsWith('[[ref:', i)) {
      brokeOnEscapable = true;
      break;
    }
    if (stopForLinks) {
      if (ch === 0x5b /* '[' */) {
        brokeOnEscapable = true;
        break;
      }
      if (ch === 0x21 /* '!' */ && i + 1 < posMax && src.charCodeAt(i + 1) === 0x5b /* '[' */) {
        brokeOnEscapable = true;
        break;
      }
    }
    i += 1;
  }

  if (brokeOnEscapable && i - 1 >= start + prefixLen && isEscapedByBackslash(src, i)) {
    return i - 1;
  }
  return i;
}

/**
 * 无长度截断、单遍 O(N) 结构化扫描 `<flops_ref...`（原则：未闭合引号内部永远不以 `/>` 作自闭合边界）：
 *  1. 引号外明确 `/>`（含单行正常/超长自闭合与同段引号闭合的跨行属性 `/>`）→ `self_closing`（仅单行且 `<= 8KB` 且严格校验通过时可点，其余自身降级原文且不误抑制后续独立引用）；
 *  2. 单行引号外明确非自闭合 `>`：
 *     - `<= 8KB` 且严格唯一属性校验通过 → `paired_open(trust: 'valid', parsed)`；
 *     - `8KB < len <= 64KB` 且严格唯一属性校验通过（如真实服务端 1876 字符转义路径 9407 字符卡片）→ `paired_open(trust: 'oversized_valid', parsed: null)`（自身降级原文且深度跟踪外层闭合后恢复后续独立引用）；
 *     - 重复属性/非法实体/超 64KB/跨行 `>` → `paired_open(trust: 'untrusted', parsed: null)`（保守压制至文末）；
 *  3. 未闭合引号（即便内含 `/>` 如 `title="XML example /> followed by code`）、遇 `<`/EOF 而未确定结束 → `suspected_open`（`trust: 'untrusted'`，保守压制至文末）。
 */
function scanFlopsRefTag(
  src: string,
  start: number,
  posMax: number,
  stopForLinks: boolean,
): FlopsRefTagScan {
  const tagNameEnd = start + '<flops_ref'.length;
  let i = tagNameEnd;
  let inQuote: '"' | "'" | null = null;
  let hasNewlineOutsideQuote = false;

  while (i < posMax) {
    const ch = src[i];
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      } else if (ch === '\n' || ch === '\r' || ch === '<') {
        break;
      }
    } else {
      if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '\n' || ch === '\r') {
        // 引号外换行允许继续检查跨行属性是否以明确 `/>` 或 `>` 结束；只要遇到 `<` 立即停止防止越界吞入内层标签
        hasNewlineOutsideQuote = true;
      } else if (ch === '<') {
        break;
      } else if (ch === '>') {
        const end = i + 1;
        const isSelfClosing = i > tagNameEnd && src[i - 1] === '/';
        const tagLen = end - start;
        const attrEnd = isSelfClosing ? i - 1 : i;
        if (isSelfClosing) {
          const parsed =
            !hasNewlineOutsideQuote && tagLen <= MAX_OPEN_TAG_CHARS
              ? parseFlopsRefAttributesWithMeta(src.slice(tagNameEnd, attrEnd))
              : null;
          return { kind: 'self_closing', end, parsed };
        }
        if (!hasNewlineOutsideQuote && tagLen <= MAX_OPEN_TAG_CHARS) {
          const parsed = parseFlopsRefAttributesWithMeta(src.slice(tagNameEnd, attrEnd));
          return {
            kind: 'paired_open',
            end,
            parsed,
            trust: parsed ? 'valid' : 'untrusted',
          };
        }
        if (!hasNewlineOutsideQuote && tagLen <= MAX_OVERSIZED_OPEN_ATTR_VALIDATE_CHARS) {
          const oversizedParsed = parseFlopsRefAttributesWithMeta(src.slice(tagNameEnd, attrEnd));
          return {
            kind: 'paired_open',
            end,
            parsed: null,
            trust: oversizedParsed ? 'oversized_valid' : 'untrusted',
          };
        }
        return {
          kind: 'paired_open',
          end,
          parsed: null,
          trust: 'untrusted',
        };
      }
    }
    i += 1;
  }

  return {
    kind: 'suspected_open',
    end: scanMalformedLiteralEnd(src, start, posMax, '<flops_ref'.length, stopForLinks),
  };
}

/** Markdown-It 最小类型面，避免耦合特定版本内部声明。 */
type MdToken = {
  type: string;
  tag: string;
  nesting: number;
  block: boolean;
  level: number;
  content: string;
  markup?: string;
  info?: string;
  meta: unknown;
  map?: [number, number] | null;
  children?: MdToken[] | null;
};

type MdBlockState = {
  src: string;
  tokens: MdToken[];
  bMarks: number[];
  eMarks: number[];
  tShift: number[];
  sCount: number[];
  blkIndent: number;
  skipChars: (pos: number, code: number) => number;
  skipSpaces: (pos: number) => number;
};

export type OpenFenceContainer =
  | { kind: 'blockquote' }
  | { kind: 'list'; indent: number };

export type OpenFenceState = {
  marker: '`' | '~';
  length: number;
  info: string;
  /** 外层到内层的围栏所属容器栈（blockquote / list）。 */
  containers: OpenFenceContainer[];
  /** Markdown-It 解析该围栏开行时的精确 `state.blkIndent`。 */
  blkIndent: number;
};

export type SyntheticFencePrefixEnv = {
  prefixLines: number;
  keepBlockquote: boolean;
};

export function openFenceStateEquals(
  a: OpenFenceState | null | undefined,
  b: OpenFenceState | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.marker !== b.marker ||
    a.length !== b.length ||
    a.info !== b.info ||
    a.blkIndent !== b.blkIndent ||
    a.containers.length !== b.containers.length
  ) {
    return false;
  }
  for (let i = 0; i < a.containers.length; i += 1) {
    const ca = a.containers[i];
    const cb = b.containers[i];
    if (ca.kind !== cb.kind) return false;
    if (ca.kind === 'list' && cb.kind === 'list' && ca.indent !== cb.indent) return false;
  }
  return true;
}

/**
 * 仅裁剪首尾纯空白行，保留首条非空行的前导缩进空格/Tab：
 * 1. 保留 4 空格缩进代码块（避免 `.trim()` 把 `    ~~~xml` 误变成围栏）；
 * 2. 保留跨块列表围栏续行的前导缩进（如 `  ~~~` / `    ~~~` / `\t~~~`）；
 * 3. 保留顶层 4 空格伪闭围栏缩进（避免 `.trim()` 把 `    ~~~` 误当合法闭围栏）；
 * 4. 纯首尾单次索引扫描（零正则回溯），对上万内部换行严格 O(N)。
 */
export function stripOuterBlankLines(raw: string): string {
  const s = String(raw ?? '');
  const len = s.length;
  if (len === 0 || !s.trim()) return '';

  // 从前向后跳过前导纯空白行 `(?:[ \t]*\r?\n)+`，停在首个含非空白内容行的行首
  let start = 0;
  let pos = 0;
  while (pos < len) {
    const ch = s.charCodeAt(pos);
    if (ch === 0x20 /* ' ' */ || ch === 0x09 /* '\t' */) {
      pos += 1;
      continue;
    }
    if (ch === 0x0a /* '\n' */) {
      pos += 1;
      start = pos;
      continue;
    }
    if (ch === 0x0d /* '\r' */ && pos + 1 < len && s.charCodeAt(pos + 1) === 0x0a) {
      pos += 2;
      start = pos;
      continue;
    }
    break;
  }

  // 从后向前跳过尾随纯空白行 `(?:\r?\n[ \t]*)+`，保留最后一个非空行行尾的空格/Tab
  let end = len;
  let scan = len;
  while (scan > start) {
    let p = scan;
    while (p > start) {
      const ch = s.charCodeAt(p - 1);
      if (ch === 0x20 /* ' ' */ || ch === 0x09 /* '\t' */) {
        p -= 1;
      } else {
        break;
      }
    }
    if (p > start && s.charCodeAt(p - 1) === 0x0a /* '\n' */) {
      p -= 1;
      if (p > start && s.charCodeAt(p - 1) === 0x0d /* '\r' */) {
        p -= 1;
      }
      end = p;
      scan = p;
      continue;
    }
    break;
  }

  return s.slice(start, end);
}

/**
 * CommonMark §2.2 精确 Tab 列宽游标：
 * - `absCol` 为从行首（列 0）起算的真实显示列号，Tab 固定对齐 4 列制表位；
 * - `virtualEnd` 记录当前被部分消费的 Tab 展开终止列（如 `>\t` 中 `>` 后的可选单空格消费 1 列，剩余 2 虚拟空格留在容器内），
 *   与 `markdown-it` 的 `bsCount` / `sCount` / `adjustTab` 语义完全一致。
 */
type LineColumnCursor = {
  line: string;
  pos: number;
  absCol: number;
  virtualEnd: number;
};

function createLineColumnCursor(line: string): LineColumnCursor {
  return { line, pos: 0, absCol: 0, virtualEnd: 0 };
}

function cloneLineColumnCursor(cur: LineColumnCursor): LineColumnCursor {
  return {
    line: cur.line,
    pos: cur.pos,
    absCol: cur.absCol,
    virtualEnd: cur.virtualEnd,
  };
}

function consumeOneSpaceColumn(cur: LineColumnCursor): boolean {
  if (cur.absCol < cur.virtualEnd) {
    cur.absCol += 1;
    return true;
  }
  if (cur.pos >= cur.line.length) return false;
  const ch = cur.line.charCodeAt(cur.pos);
  if (ch === 0x20 /* ' ' */) {
    cur.pos += 1;
    cur.absCol += 1;
    cur.virtualEnd = cur.absCol;
    return true;
  }
  if (ch === 0x09 /* '\t' */) {
    const tabEnd = cur.absCol + (4 - (cur.absCol % 4));
    cur.pos += 1;
    cur.absCol += 1;
    cur.virtualEnd = tabEnd;
    return true;
  }
  return false;
}

function isCursorAtLineEnd(cur: LineColumnCursor): boolean {
  return cur.absCol === cur.virtualEnd && cur.pos >= cur.line.length;
}

function advanceListItemIndent(cur: LineColumnCursor): number {
  const startCol = cur.absCol;
  // CommonMark 列表标记前最多允许 3 列缩进（>=4 列为缩进代码块）
  let leadCols = 0;
  while (leadCols < 3) {
    if (cur.absCol === cur.virtualEnd && cur.pos < cur.line.length) {
      const ch = cur.line[cur.pos];
      if (ch === '-' || ch === '*' || ch === '+' || (ch >= '0' && ch <= '9')) break;
    }
    if (!consumeOneSpaceColumn(cur)) break;
    leadCols += 1;
  }
  if (cur.absCol !== cur.virtualEnd || cur.pos >= cur.line.length) return 2;

  const ch = cur.line[cur.pos];
  if (ch === '-' || ch === '*' || ch === '+') {
    cur.pos += 1;
    cur.absCol += 1;
    cur.virtualEnd = cur.absCol;
  } else if (ch >= '0' && ch <= '9') {
    const numStart = cur.pos;
    while (
      cur.pos < cur.line.length &&
      cur.line[cur.pos] >= '0' &&
      cur.line[cur.pos] <= '9' &&
      cur.pos - numStart < 9
    ) {
      cur.pos += 1;
    }
    if (
      cur.pos >= cur.line.length ||
      (cur.line[cur.pos] !== '.' && cur.line[cur.pos] !== ')')
    ) {
      return 2;
    }
    cur.pos += 1;
    cur.absCol += cur.pos - numStart;
    cur.virtualEnd = cur.absCol;
  } else {
    return 2;
  }

  const afterMarkerCol = cur.absCol;
  const probe = cloneLineColumnCursor(cur);
  let afterSpaceCols = 0;
  while (consumeOneSpaceColumn(probe)) {
    afterSpaceCols += 1;
  }
  // CommonMark §5.2: 标记后为空行或 >=5 列缩进代码时，列表内容缩进按标记后 1 列计
  const effectiveAfter =
    isCursorAtLineEnd(probe) || afterSpaceCols >= 5 ? 1 : Math.max(1, afterSpaceCols);
  return afterMarkerCol - startCol + effectiveAfter;
}

function consumeContainerPrefixCursor(
  cur: LineColumnCursor,
  containers: ReadonlyArray<OpenFenceContainer>,
): boolean {
  for (let i = 0; i < containers.length; i += 1) {
    const c = containers[i];
    if (c.kind === 'blockquote') {
      let sp = 0;
      while (sp < 3) {
        if (cur.absCol === cur.virtualEnd && cur.pos < cur.line.length && cur.line[cur.pos] === '>') {
          break;
        }
        if (!consumeOneSpaceColumn(cur)) break;
        sp += 1;
      }
      if (
        cur.absCol !== cur.virtualEnd ||
        cur.pos >= cur.line.length ||
        cur.line[cur.pos] !== '>'
      ) {
        return false;
      }
      cur.pos += 1;
      cur.absCol += 1;
      cur.virtualEnd = cur.absCol;
      // CommonMark §5.1: `>` 后最多消费 1 列可选空格（若为 Tab 则按真实列宽展开并保留剩余虚拟空格）
      consumeOneSpaceColumn(cur);
    } else {
      const need = Math.max(2, c.indent);
      for (let k = 0; k < need; k += 1) {
        if (!consumeOneSpaceColumn(cur)) return false;
      }
    }
  }
  return true;
}

export function lineMatchesOpenFenceContainers(
  line: string,
  containers: ReadonlyArray<OpenFenceContainer>,
): boolean {
  return consumeContainerPrefixCursor(createLineColumnCursor(line), containers);
}

/**
 * 若首行是 blockquote 内空白续行（如 `>`），则需向后检查首个非空白内容行是否仍满足完整容器列宽；
 * 若所有行均为 blockquote 空白行，则视为仍在同一 blockquote 围栏内。
 */
function sourceMatchesOpenFenceContainers(
  normalized: string,
  containers: ReadonlyArray<OpenFenceContainer>,
): boolean {
  let lineStart = 0;
  while (lineStart <= normalized.length) {
    let lineEnd = normalized.indexOf('\n', lineStart);
    const hasNext = lineEnd !== -1;
    if (!hasNext) lineEnd = normalized.length;
    let rawEnd = lineEnd;
    if (rawEnd > lineStart && normalized.charCodeAt(rawEnd - 1) === 0x0d /* '\r' */) {
      rawEnd -= 1;
    }
    const line = normalized.slice(lineStart, rawEnd);
    const cur = createLineColumnCursor(line);
    if (consumeContainerPrefixCursor(cur, containers)) {
      return true;
    }
    // 仅当该行已满足所有前导 blockquote 且剩余为空白时，跳过此空行继续检查下一行
    let bqPrefixLen = 0;
    while (bqPrefixLen < containers.length && containers[bqPrefixLen].kind === 'blockquote') {
      bqPrefixLen += 1;
    }
    if (bqPrefixLen > 0 && bqPrefixLen < containers.length) {
      const bqCur = createLineColumnCursor(line);
      if (consumeContainerPrefixCursor(bqCur, containers.slice(0, bqPrefixLen))) {
        while (consumeOneSpaceColumn(bqCur)) {
          // skip trailing spaces/tabs inside blockquote
        }
        if (isCursorAtLineEnd(bqCur)) {
          if (!hasNext) return true;
          lineStart = lineEnd + 1;
          continue;
        }
      }
    }
    return false;
  }
  return false;
}

function hasMatchingTopLevelClosingFenceLine(
  source: string,
  marker: '`' | '~',
  minLength: number,
): boolean {
  let lineStart = 0;
  while (lineStart <= source.length) {
    let lineEnd = source.indexOf('\n', lineStart);
    const hasNext = lineEnd !== -1;
    if (!hasNext) lineEnd = source.length;
    let rawEnd = lineEnd;
    if (rawEnd > lineStart && source.charCodeAt(rawEnd - 1) === 0x0d /* '\r' */) {
      rawEnd -= 1;
    }
    let pos = lineStart;
    let leadSpaces = 0;
    while (pos < rawEnd && source.charCodeAt(pos) === 0x20 /* ' ' */ && leadSpaces < 4) {
      pos += 1;
      leadSpaces += 1;
    }
    if (leadSpaces < 4 && pos < rawEnd && source[pos] === marker) {
      let run = 0;
      while (pos + run < rawEnd && source[pos + run] === marker) run += 1;
      if (run >= minLength) {
        let tail = pos + run;
        while (tail < rawEnd && (source[tail] === ' ' || source[tail] === '\t')) tail += 1;
        if (tail === rawEnd) return true;
      }
    }
    if (!hasNext) break;
    lineStart = lineEnd + 1;
  }
  return false;
}

function buildSyntheticContainerFencePrefix(fence: OpenFenceState): {
  prefix: string;
  prefixLines: number;
} {
  const safeInfo = fence.info.replace(/[\r\n]/g, '');
  const openMarker = fence.marker.repeat(fence.length) + safeInfo;
  if (fence.containers.length === 0) {
    return { prefix: `${openMarker}\n`, prefixLines: 1 };
  }
  const lines: string[] = [];
  let currentLine = '';
  let bqPrefix = '';
  let listIndentSinceBq = 0;

  for (let i = 0; i < fence.containers.length; i += 1) {
    const c = fence.containers[i];
    if (c.kind === 'blockquote') {
      currentLine += '> ';
      bqPrefix = currentLine;
      listIndentSinceBq = 0;
    } else {
      const ind = Math.max(2, c.indent);
      if (i > 0 && fence.containers[i - 1].kind === 'list') {
        lines.push(currentLine);
        currentLine = bqPrefix + ' '.repeat(listIndentSinceBq);
      }
      if (ind <= 4) {
        currentLine += `-${' '.repeat(ind - 1)}`;
      } else {
        // CommonMark 允许最多 9 位数字序号 + "." + 1..4 空格 + 0..3 前导空格，避免 >=4 前导空格触发缩进代码块
        const digits = Math.min(9, Math.max(1, ind - 2));
        const rem = Math.max(1, ind - digits - 1);
        const afterSp = Math.min(4, rem);
        const leadSp = Math.min(3, Math.max(0, rem - afterSp));
        currentLine += `${' '.repeat(leadSp)}1${'0'.repeat(digits - 1)}.${' '.repeat(afterSp)}`;
      }
      listIndentSinceBq += ind;
    }
  }
  lines.push(currentLine + openMarker);
  return { prefix: `${lines.join('\n')}\n`, prefixLines: lines.length };
}

export type PreparedOpenFenceSource = {
  parseSource: string;
  syntheticFence: SyntheticFencePrefixEnv | null;
  forceSuppress: boolean;
  carryOriginalFenceIfEmptyOrAmbiguous: boolean;
};

/**
 * 将前置文本块传播下来的未闭合 Markdown 围栏状态应用到当前文本块：
 * - 顶层围栏：直接前置精确开围栏行，由原生 Markdown-It 按 CommonMark 闭合长度/字符/缩进规则解析；
 * - 嵌套列表/blockquote 围栏：
 *   1. 若本块首行继续相同容器前缀，前置精确容器+开围栏行，与原生 Markdown-It 保持一致；
 *   2. 若跨工具块后缩进/引用前缀被摊平但本块含匹配顶层闭围栏行，按顶层围栏前置以保护代码字面并在闭合后恢复独立引用；
 *   3. 否则无法可靠区分「退出容器」与「跨工具块仍处未闭合围栏」，保守整块压制点击并延续未闭合围栏态。
 */
export function prepareSourceWithOpenFence(
  rawSource: string,
  initialOpenFence: OpenFenceState | null | undefined,
): PreparedOpenFenceSource {
  const normalized = stripOuterBlankLines(rawSource);
  if (!initialOpenFence) {
    return {
      parseSource: normalized,
      syntheticFence: null,
      forceSuppress: false,
      carryOriginalFenceIfEmptyOrAmbiguous: false,
    };
  }
  if (!normalized) {
    return {
      parseSource: '',
      syntheticFence: null,
      forceSuppress: false,
      carryOriginalFenceIfEmptyOrAmbiguous: true,
    };
  }
  if (initialOpenFence.containers.length === 0) {
    const safeInfo = initialOpenFence.info.replace(/[\r\n]/g, '');
    const openMarker = initialOpenFence.marker.repeat(initialOpenFence.length) + safeInfo;
    return {
      parseSource: `${openMarker}\n${normalized}`,
      syntheticFence: { prefixLines: 1, keepBlockquote: false },
      forceSuppress: false,
      carryOriginalFenceIfEmptyOrAmbiguous: false,
    };
  }

  if (sourceMatchesOpenFenceContainers(normalized, initialOpenFence.containers)) {
    const { prefix, prefixLines } = buildSyntheticContainerFencePrefix(initialOpenFence);
    return {
      parseSource: prefix + normalized,
      syntheticFence: { prefixLines, keepBlockquote: true },
      forceSuppress: false,
      carryOriginalFenceIfEmptyOrAmbiguous: false,
    };
  }

  if (hasMatchingTopLevelClosingFenceLine(normalized, initialOpenFence.marker, initialOpenFence.length)) {
    const safeInfo = initialOpenFence.info.replace(/[\r\n]/g, '');
    const openMarker = initialOpenFence.marker.repeat(initialOpenFence.length) + safeInfo;
    return {
      parseSource: `${openMarker}\n${normalized}`,
      syntheticFence: { prefixLines: 1, keepBlockquote: false },
      forceSuppress: false,
      carryOriginalFenceIfEmptyOrAmbiguous: false,
    };
  }

  return {
    parseSource: normalized,
    syntheticFence: null,
    forceSuppress: true,
    carryOriginalFenceIfEmptyOrAmbiguous: true,
  };
}

function detectTrailingOpenFence(tokens: MdToken[], src: string): OpenFenceState | null {
  let idx = tokens.length - 1;
  while (
    idx >= 0 &&
    (tokens[idx].type === 'bullet_list_close' ||
      tokens[idx].type === 'ordered_list_close' ||
      tokens[idx].type === 'list_item_close' ||
      tokens[idx].type === 'blockquote_close')
  ) {
    idx -= 1;
  }
  if (idx < 0 || tokens[idx].type !== 'fence') return null;
  const tok = tokens[idx];
  const meta = tok.meta as
    | { flopsFenceClosed?: boolean; flopsFenceBlkIndent?: number }
    | undefined;
  if (meta?.flopsFenceClosed !== false) return null;
  const markup = String(tok.markup ?? '');
  if (markup.length < 3 || (markup[0] !== '`' && markup[0] !== '~')) return null;

  const bounds = buildLineBounds(src);
  const getLine = (lineIdx: number): string => {
    const s = bounds.starts[lineIdx];
    let e = bounds.ends[lineIdx];
    if (s === undefined || e === undefined) return '';
    if (e > s && src.charCodeAt(e - 1) === 0x0d /* '\r' */) e -= 1;
    return src.slice(s, e);
  };

  const containers: OpenFenceContainer[] = [];
  for (let i = 0; i < idx; i += 1) {
    const t = tokens[i];
    if (t.type === 'blockquote_open') {
      containers.push({ kind: 'blockquote' });
    } else if (t.type === 'blockquote_close') {
      if (containers.length > 0 && containers[containers.length - 1].kind === 'blockquote') {
        containers.pop();
      }
    } else if (t.type === 'list_item_open') {
      let indent = 2;
      if (t.map && t.map[0] >= 0) {
        const line = getLine(t.map[0]);
        const cur = createLineColumnCursor(line);
        if (consumeContainerPrefixCursor(cur, containers)) {
          indent = advanceListItemIndent(cur);
        }
      }
      containers.push({ kind: 'list', indent });
    } else if (t.type === 'list_item_close') {
      if (containers.length > 0 && containers[containers.length - 1].kind === 'list') {
        containers.pop();
      }
    }
  }

  return {
    marker: markup[0] as '`' | '~',
    length: markup.length,
    info: String(tok.info ?? '').replace(/[\r\n]/g, ''),
    containers,
    blkIndent: typeof meta?.flopsFenceBlkIndent === 'number' ? meta.flopsFenceBlkIndent : 0,
  };
}

function findMatchingCloseIndex(tokens: MdToken[], openIdx: number): number {
  const openType = tokens[openIdx]?.type;
  if (!openType || !openType.endsWith('_open')) return -1;
  const closeType = `${openType.slice(0, -5)}_close`;
  let depth = 1;
  for (let i = openIdx + 1; i < tokens.length; i += 1) {
    if (tokens[i].type === openType) depth += 1;
    else if (tokens[i].type === closeType) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function unwrapTokenPairAt(tokens: MdToken[], openIdx: number): boolean {
  const closeIdx = findMatchingCloseIndex(tokens, openIdx);
  if (closeIdx < 0) return false;
  for (let i = openIdx + 1; i < closeIdx; i += 1) {
    tokens[i].level = Math.max(0, tokens[i].level - 1);
  }
  tokens.splice(closeIdx, 1);
  tokens.splice(openIdx, 1);
  return true;
}

/**
 * 防御性后置不变量：若为续接前置未闭合围栏前置了合成前缀，但 Markdown-It 在消费正文首行之前
 * 就将合成首围栏隐式自动闭合（`content === '' && flopsFenceClosed === false`，无显式闭围栏行），
 * 说明容器/缩进/Tab 续接未能可靠进入围栏，必须 fail-closed 保守压制本块全部引用点击。
 */
function isSyntheticLeadingFenceSilentlyAutoClosed(
  tokens: MdToken[],
  prefixLines: number,
): boolean {
  if (prefixLines <= 0 || tokens.length === 0) return false;
  let fenceIdx = 0;
  while (
    fenceIdx < tokens.length &&
    (tokens[fenceIdx].type === 'bullet_list_open' ||
      tokens[fenceIdx].type === 'ordered_list_open' ||
      tokens[fenceIdx].type === 'list_item_open' ||
      tokens[fenceIdx].type === 'blockquote_open') &&
    tokens[fenceIdx].map &&
    tokens[fenceIdx].map![0] < prefixLines
  ) {
    fenceIdx += 1;
  }
  if (
    fenceIdx >= tokens.length ||
    tokens[fenceIdx].type !== 'fence' ||
    !tokens[fenceIdx].map ||
    tokens[fenceIdx].map![0] !== prefixLines - 1
  ) {
    return true;
  }
  const meta = tokens[fenceIdx].meta as { flopsFenceClosed?: boolean } | undefined;
  return tokens[fenceIdx].content === '' && meta?.flopsFenceClosed !== true;
}

/**
 * 清理因跨块围栏续接前置的合成容器/空围栏 token，保持真实内容块结构与开闭配平：
 * - 若合成首围栏内容为空（本块以闭围栏行起手），删除该空围栏；
 * - 始终解包合成的 `bullet_list_open`/`list_item_open`（不渲染幽灵空圆点）；
 * - 合成 `blockquote_open`/`blockquote_close` 仅在变为空容器时移除，否则保留引用视觉块。
 */
function stripSyntheticFencePrefixTokens(
  tokens: MdToken[],
  env: SyntheticFencePrefixEnv,
): void {
  const { prefixLines, keepBlockquote } = env;
  if (prefixLines <= 0 || tokens.length === 0) return;

  // 定位并按需删除位于合成开围栏行的空 fence token
  let fenceIdx = 0;
  while (
    fenceIdx < tokens.length &&
    (tokens[fenceIdx].type === 'bullet_list_open' ||
      tokens[fenceIdx].type === 'ordered_list_open' ||
      tokens[fenceIdx].type === 'list_item_open' ||
      tokens[fenceIdx].type === 'blockquote_open') &&
    tokens[fenceIdx].map &&
    tokens[fenceIdx].map![0] < prefixLines
  ) {
    fenceIdx += 1;
  }

  if (
    fenceIdx < tokens.length &&
    tokens[fenceIdx].type === 'fence' &&
    tokens[fenceIdx].map &&
    tokens[fenceIdx].map![0] === prefixLines - 1 &&
    tokens[fenceIdx].content === ''
  ) {
    tokens.splice(fenceIdx, 1);
  }

  // 从内向外解包合成前缀产生的列表容器；合成 blockquote 仅当内部为空或不保留时解包
  let changed = true;
  while (changed && tokens.length > 0) {
    changed = false;
    let leadEnd = 0;
    while (
      leadEnd < tokens.length &&
      (tokens[leadEnd].type === 'bullet_list_open' ||
        tokens[leadEnd].type === 'ordered_list_open' ||
        tokens[leadEnd].type === 'list_item_open' ||
        tokens[leadEnd].type === 'blockquote_open') &&
      tokens[leadEnd].map &&
      tokens[leadEnd].map![0] < prefixLines
    ) {
      leadEnd += 1;
    }
    for (let i = leadEnd - 1; i >= 0; i -= 1) {
      const t = tokens[i];
      if (
        t.type === 'bullet_list_open' ||
        t.type === 'ordered_list_open' ||
        t.type === 'list_item_open'
      ) {
        if (unwrapTokenPairAt(tokens, i)) {
          changed = true;
          break;
        }
      } else if (t.type === 'blockquote_open') {
        const closeIdx = findMatchingCloseIndex(tokens, i);
        const isEmpty = closeIdx === i + 1;
        if ((!keepBlockquote || isEmpty) && closeIdx > i) {
          unwrapTokenPairAt(tokens, i);
          changed = true;
          break;
        }
      }
    }
  }
}

type CandOpenMeta = {
  start: number;
  end: number;
  parsed: ParsedAttrsMeta | null;
  trust: OpenTagTrust;
};

type CandSelfMeta = {
  start: number;
  end: number;
  parsed: ParsedAttrsMeta | null;
};

type CandCloseMeta = {
  start: number;
  end: number;
};

type CandMarkerMeta = {
  start: number;
  end: number;
  body: string;
};

type CandMalformedMeta = {
  start: number;
  end: number;
};

type MdCoreState = {
  src: string;
  env: Record<string, unknown>;
  tokens: MdToken[];
  Token: new (type: string, tag: string, nesting: number) => MdToken;
};

type InlineScanCursorCache = {
  markerCloseSearchedFrom: number;
  markerCloseIdx: number;
  nextMarkerSearchedFrom: number;
  nextMarkerIdx: number;
  nlSearchedFrom: number;
  nlIdx: number;
  hasLinkParen: boolean | null;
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
      markerCloseSearchedFrom: Number.POSITIVE_INFINITY,
      markerCloseIdx: -1,
      nextMarkerSearchedFrom: Number.POSITIVE_INFINITY,
      nextMarkerIdx: -1,
      nlSearchedFrom: Number.POSITIVE_INFINITY,
      nlIdx: -1,
      hasLinkParen: null,
    };
  }
  return state.__flopsRefCursor;
}

function getInlineHasLinkParen(state: MdInlineState): boolean {
  const cache = getInlineCursor(state);
  if (cache.hasLinkParen === null) {
    cache.hasLinkParen = state.src.includes('](');
  }
  return cache.hasLinkParen;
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

function findCachedNextMarker(state: MdInlineState, from: number): number {
  const cache = getInlineCursor(state);
  if (
    from >= cache.nextMarkerSearchedFrom &&
    (cache.nextMarkerIdx === -1 || from <= cache.nextMarkerIdx)
  ) {
    return cache.nextMarkerIdx;
  }
  cache.nextMarkerSearchedFrom = from;
  cache.nextMarkerIdx = state.src.indexOf('[[ref:', from);
  return cache.nextMarkerIdx;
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

type RefAstEvent =
  | {
      type: 'open';
      tokenIdx: number;
      childIdx: number;
      start: number;
      end: number;
      parsed: ParsedAttrsMeta | null;
      trust: OpenTagTrust;
    }
  | {
      type: 'close';
      tokenIdx: number;
      childIdx: number;
      start: number;
      end: number;
    }
  | {
      type: 'escaped_close';
      tokenIdx: number;
      childIdx: number;
      start: number;
      end: number;
    };

type LineBounds = {
  starts: number[];
  ends: number[];
};

function buildLineBounds(src: string): LineBounds {
  const starts: number[] = [];
  const ends: number[] = [];
  let lineStart = 0;
  for (let i = 0; i < src.length; i += 1) {
    if (src.charCodeAt(i) === 0x0a /* '\n' */) {
      starts.push(lineStart);
      ends.push(i);
      lineStart = i + 1;
    }
  }
  starts.push(lineStart);
  ends.push(src.length);
  return { starts, ends };
}

type TopLevelParaBounds = {
  rawStart: number;
  rawEnd: number;
  contentBase: number;
};

/**
 * 对顶层普通段落（`blkIndent === 0`），按 `paragraph.js` 的 `.trim()` 恒等关系 O(1) 计算 `tok.content`
 * 在 `state.src` 中的精确基址——绝不在 `state.src` 上做任何二次查找或正则搜索。
 */
function getTopLevelParagraphSrcBounds(
  src: string,
  bounds: LineBounds,
  tokens: MdToken[],
  inlineTokIdx: number,
): TopLevelParaBounds | null {
  const tok = tokens[inlineTokIdx];
  const prev = tokens[inlineTokIdx - 1];
  const next = tokens[inlineTokIdx + 1];
  if (
    !tok ||
    tok.type !== 'inline' ||
    tok.level !== 1 ||
    prev?.type !== 'paragraph_open' ||
    prev.level !== 0 ||
    next?.type !== 'paragraph_close' ||
    next.level !== 0 ||
    !tok.map ||
    tok.map[0] < 0 ||
    tok.map[1] <= tok.map[0]
  ) {
    return null;
  }
  const rawStart = bounds.starts[tok.map[0]];
  const rawEnd = bounds.ends[tok.map[1] - 1];
  if (rawStart === undefined || rawEnd === undefined || rawEnd < rawStart) {
    return null;
  }
  let contentBase = rawStart;
  while (contentBase < rawEnd && /\s/.test(src[contentBase])) {
    contentBase += 1;
  }
  if (
    contentBase + tok.content.length > rawEnd ||
    src.slice(contentBase, contentBase + tok.content.length) !== tok.content
  ) {
    return null;
  }
  return { rawStart, rawEnd, contentBase };
}

function areOnlyTopLevelPlainParagraphs(
  tokens: MdToken[],
  firstInlineIdx: number,
  lastInlineIdx: number,
): boolean {
  const firstPrev = tokens[firstInlineIdx - 1];
  const lastNext = tokens[lastInlineIdx + 1];
  if (
    !firstPrev ||
    firstPrev.type !== 'paragraph_open' ||
    firstPrev.level !== 0 ||
    !lastNext ||
    lastNext.type !== 'paragraph_close' ||
    lastNext.level !== 0
  ) {
    return false;
  }
  for (let ti = firstInlineIdx - 1; ti <= lastInlineIdx + 1; ti += 1) {
    const t = tokens[ti];
    if (
      !(
        (t.type === 'paragraph_open' && t.level === 0) ||
        (t.type === 'paragraph_close' && t.level === 0) ||
        (t.type === 'inline' && t.level === 1)
      )
    ) {
      return false;
    }
  }
  return true;
}

function countLinesInExcerpt(excerpt: string): number {
  let lines = 1;
  for (let i = 0; i < excerpt.length; i += 1) {
    if (excerpt.charCodeAt(i) === 0x0a /* '\n' */) lines += 1;
  }
  return lines;
}

function validatePairedRefFromAttrs(
  attrs: Record<string, string>,
  hasBegin: boolean,
  excerpt: string,
): { kind: 'card' | 'inline'; ref: LocalFileLinesRef } | null {
  if ((attrs.kind || '').trim() !== 'local_file_lines') return null;
  const isCardDisplay = attrs.display === 'card';
  // 合法成对标签仅限服务端 `display="card"` 或 Web 历史成对 `begin`（或无 display 兼容成对）
  if (attrs.display === 'inline') return null;

  const validated = validateLocalFileLinesRef({
    kind: 'local_file_lines',
    deviceId: attrs.device_id || attrs.executor_id,
    path: attrs.path,
    lineStart: attrs.line_start,
    lineEnd: attrs.line_end,
    title: attrs.title || String(attrs.mention || '').replace(/^@/, ''),
    display: isCardDisplay && !hasBegin ? 'card' : 'inline',
    excerpt: isCardDisplay && !hasBegin ? excerpt : null,
  });
  if (!validated) return null;
  if (validated.display === 'card' && validated.excerpt) {
    return { kind: 'card', ref: validated };
  }
  return {
    kind: 'inline',
    ref: { ...validated, display: 'inline', excerpt: null },
  };
}

function validateSelfClosingRefFromParsed(
  parsed: ParsedAttrsMeta | null,
): LocalFileLinesRef | null {
  if (!parsed || parsed.hasBegin) return null;
  const attrs = parsed.attrs;
  if ((attrs.kind || '').trim() !== 'local_file_lines') return null;
  const validated = validateLocalFileLinesRef({
    kind: 'local_file_lines',
    deviceId: attrs.device_id || attrs.executor_id,
    path: attrs.path,
    lineStart: attrs.line_start,
    lineEnd: attrs.line_end,
    title: attrs.title || String(attrs.mention || '').replace(/^@/, ''),
    display: 'inline',
    excerpt: null,
  });
  return validated ? { ...validated, display: 'inline', excerpt: null } : null;
}

function makeRawTextToken(state: MdCoreState, content: string): MdToken {
  const tok = new state.Token('flops_raw_text', '', 0);
  tok.block = false;
  tok.content = content;
  return tok;
}

function makeInlineCodeRefToken(state: MdCoreState, ref: LocalFileLinesRef): MdToken {
  const tok = new state.Token('flops_code_ref', '', 0);
  tok.block = false;
  tok.meta = {
    payload: {
      status: 'valid',
      ref,
    } satisfies InlineCodeRefPayload,
  };
  return tok;
}

function makeCodeCardToken(
  state: MdCoreState,
  ref: LocalFileLinesRef,
  map: [number, number] | null,
): MdToken {
  const tok = new state.Token('flops_code_card', '', 0);
  tok.block = true;
  tok.map = map;
  tok.meta = { ref };
  return tok;
}

function hasVisibleInlineChildren(children: MdToken[]): boolean {
  for (let i = 0; i < children.length; i += 1) {
    const c = children[i];
    if (c.type === 'text') {
      if (c.content.trim().length > 0) return true;
    } else if (c.type === 'flops_raw_text') {
      if (c.content.length > 0) return true;
    } else if (c.type !== 'softbreak' && c.type !== 'hardbreak') {
      return true;
    }
  }
  return false;
}

function finalizeNestedImageCandidates(children: MdToken[] | null | undefined, state: MdCoreState): void {
  if (!children || children.length === 0) return;
  for (let i = 0; i < children.length; i += 1) {
    const c = children[i];
    if (c.type.startsWith('flops_ref_cand_')) {
      children[i] = makeRawTextToken(state, c.content);
    } else if (c.children && c.children.length > 0) {
      finalizeNestedImageCandidates(c.children, state);
    }
  }
}

function finalizeChildrenSlice(
  children: MdToken[],
  from: number,
  to: number,
  suppressAll: boolean,
  state: MdCoreState,
  out: MdToken[],
): void {
  // 所有调用起点 `from` 均为 0 或顶层 `sp.closeChildIdx + 1`（Stage 2 仅在 `linkDepth === 0` 处采集事件），
  // 因此起点恒满足 `linkDepth === 0`，无需从 0 重复扫描前缀，保证同段大量卡片严格 O(N)。
  let linkDepth = 0;
  for (let i = from; i < to; i += 1) {
    const c = children[i];
    if (c.type === 'link_open') {
      linkDepth += 1;
      out.push(c);
      continue;
    }
    if (c.type === 'link_close') {
      linkDepth = Math.max(0, linkDepth - 1);
      out.push(c);
      continue;
    }
    if (c.type === 'flops_ref_cand_self') {
      if (!suppressAll && linkDepth === 0) {
        const meta = c.meta as CandSelfMeta;
        const validated = validateSelfClosingRefFromParsed(meta.parsed);
        if (validated) {
          out.push(makeInlineCodeRefToken(state, validated));
          continue;
        }
      }
      out.push(makeRawTextToken(state, c.content));
      continue;
    }
    if (c.type === 'flops_ref_cand_marker') {
      if (!suppressAll && linkDepth === 0) {
        const meta = c.meta as CandMarkerMeta;
        const validated = parseRefMarkerBody(meta.body);
        if (validated) {
          out.push(makeInlineCodeRefToken(state, { ...validated, display: 'inline', excerpt: null }));
          continue;
        }
      }
      out.push(makeRawTextToken(state, c.content));
      continue;
    }
    if (
      c.type === 'flops_ref_cand_open' ||
      c.type === 'flops_ref_cand_close' ||
      c.type === 'flops_ref_cand_escaped_close' ||
      c.type === 'flops_ref_cand_malformed'
    ) {
      out.push(makeRawTextToken(state, c.content));
      continue;
    }
    out.push(c);
  }
}

type ResolvedDocSpan =
  | {
      kind: 'card' | 'inline';
      openTokIdx: number;
      openChildIdx: number;
      openStart: number;
      closeTokIdx: number;
      closeChildIdx: number;
      closeEnd: number;
      ref: LocalFileLinesRef;
      map: [number, number] | null;
    }
  | {
      kind: 'raw_collapse';
      openTokIdx: number;
      openChildIdx: number;
      openStart: number;
      closeTokIdx: number;
      closeChildIdx: number;
      closeEnd: number;
      rawText: string;
    }
  | {
      kind: 'multi_block_suppress';
      openTokIdx: number;
      openChildIdx: number;
      openStart: number;
      closeTokIdx: number | null;
      closeChildIdx: number | null;
      closeEnd: number | null;
    };

type MdBlockRuleEntry = {
  name: string;
  fn: (state: MdBlockState, startLine: number, endLine: number, silent: boolean) => boolean;
  __flopsFenceWrapped?: boolean;
};

type MdLike = {
  block: {
    ruler: {
      __rules__?: MdBlockRuleEntry[];
    };
  };
  core: {
    ruler: {
      after: (
        afterName: string,
        ruleName: string,
        fn: (state: MdCoreState) => void,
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

/**
 * 原生 Markdown-It 两阶段整消息 AST 插件（零二次搜索、零启发式、严格唯一属性/实体）：
 *  1. Stage 1 · `inline` 规则 `flops_ref_tokenize`（位于 `backticks` 之后）：
 *     - 原生 `escape` 与 `backticks` 先行，原生 `link` / `image` 规则在 `[` / `!` 处消费整段链接与图片地址
 *       （含 `[文字](</flops_ref>)` / `![文字](</flops_ref>)`），因此代码跨度、反斜杠转义、链接/图片地址内的标签
 *       天然不会进入候选事件流；
 *     - 本阶段不做任何点击判定，仅产出携带精确字符起止偏移的中性候选 token：
 *       `flops_ref_cand_open`（含重复属性/非法属性外层）、`flops_ref_cand_self`、`flops_ref_cand_close`、
 *       `flops_ref_cand_marker`、`flops_ref_cand_malformed`。
 *  2. Stage 2 · `core` 规则 `flops_ref_resolve`（位于 `inline` 之后、`linkify`/`replacements`/`smartquotes` 之前）：
 *     - 基于原生完整块级+行内 AST（`fence`、`code_block`、`list`、`blockquote`、`link`、`image`、`code_inline`、`escape`）
 *       单次 O(N) 配对并确定精确作用域；
 *     - 跨段摘录与跨段降级均由精确偏移 + 顶层段落基址直接切片，绝不对 `state.src` 做二次查找；
 *     - 非法外层（含重复 `path` / 非法实体 / 未知 kind）与未闭合外层的整个可能作用域一律原样输出原子 `flops_raw_text`
 *       （保留跨段空行与行尾空格），绝不放出内层点击。
 */
export type FlopsCodeRefPluginOptions = {
  /**
   * 为 `true` 时表示消息仍处于流式进行中或流中断未权威落库状态：
   *  - 任何成对 `<flops_ref ...>` 开标签（及其后文本含自闭合字面）一律保守压制至文末不可点击；
   *  - 无前置成对开标签的常规无歧义自闭合 `<flops_ref .../>` 与 `[[ref:...]]` 仍即时可点。
   */
  streaming?: boolean;
  /**
   * 为 `true` 时整块所有 `<flops_ref>` / `[[ref:...]]` 引用一律降级为不可点击原文
   * （用于同一消息前置文本块留有未闭合/不可信/歧义成对作用域时，跨工具块保守传播至后续文本块）。
   */
  suppressAll?: boolean;
};

export function flopsCodeRefMarkdownPlugin(
  md: unknown,
  options?: FlopsCodeRefPluginOptions,
): void {
  const m = md as MdLike;
  const isStreaming = Boolean(options?.streaming);
  const suppressAllRefs = Boolean(options?.suppressAll);

  // 包装原生 fence 块规则：无副作用记录每个围栏是否遇到显式闭合行及精确 blkIndent，
  // 供跨工具块围栏状态传播与 Markdown-It 解析规则保持 100% 一致。
  const blockRules = m.block?.ruler?.__rules__;
  if (Array.isArray(blockRules)) {
    const fenceEntry = blockRules.find((r) => r.name === 'fence');
    if (fenceEntry && !fenceEntry.__flopsFenceWrapped) {
      const origFence = fenceEntry.fn;
      fenceEntry.fn = function wrappedFlopsFence(state, startLine, endLine, silent) {
        const beforeLen = state.tokens.length;
        const ok = origFence(state, startLine, endLine, silent);
        if (!ok || silent) return ok;
        if (state.tokens.length > beforeLen) {
          const tok = state.tokens[state.tokens.length - 1];
          if (tok && tok.type === 'fence' && tok.map) {
            const [sLine, eLine] = tok.map;
            const markup = String(tok.markup ?? '');
            const markerCode = markup.charCodeAt(0);
            const openLen = markup.length;
            let closed = false;
            const closeLine = eLine - 1;
            if (closeLine > sLine && openLen >= 3) {
              let pos = state.bMarks[closeLine] + state.tShift[closeLine];
              const max = state.eMarks[closeLine];
              if (
                pos < max &&
                state.sCount[closeLine] >= state.blkIndent &&
                state.sCount[closeLine] - state.blkIndent < 4 &&
                state.src.charCodeAt(pos) === markerCode
              ) {
                const mem = pos;
                pos = state.skipChars(pos, markerCode);
                if (pos - mem >= openLen && state.skipSpaces(pos) >= max) {
                  closed = true;
                }
              }
            }
            const prevMeta =
              tok.meta && typeof tok.meta === 'object'
                ? (tok.meta as Record<string, unknown>)
                : {};
            tok.meta = {
              ...prevMeta,
              flopsFenceClosed: closed,
              flopsFenceBlkIndent: state.blkIndent,
            };
          }
        }
        return ok;
      };
      fenceEntry.__flopsFenceWrapped = true;
    }
  }

  // Stage 1: 中性候选 token 分词（仅记录精确偏移与结构，不在此阶段放行任何点击）
  m.inline.ruler.after('backticks', 'flops_ref_tokenize', (state, silent) => {
    const pos = state.pos;
    const posMax = state.posMax;
    const ch = state.src.charCodeAt(pos);

    // Branch A: `<flops_ref...`
    if (ch === 0x3c /* '<' */ && state.src.startsWith('<flops_ref', pos)) {
      if (!hasFlopsRefNameBoundary(state.src, pos, posMax)) return false;

      const scan = scanFlopsRefTag(state.src, pos, posMax, getInlineHasLinkParen(state));
      if (!silent) {
        if (scan.kind === 'self_closing') {
          const tok = state.push('flops_ref_cand_self', '', 0);
          tok.block = false;
          tok.content = state.src.slice(pos, scan.end);
          tok.meta = {
            start: pos,
            end: scan.end,
            parsed: scan.parsed,
          } satisfies CandSelfMeta;
        } else {
          const tok = state.push('flops_ref_cand_open', '', 0);
          tok.block = false;
          tok.content = state.src.slice(pos, scan.end);
          tok.meta = {
            start: pos,
            end: scan.end,
            parsed: scan.kind === 'paired_open' ? scan.parsed : null,
            trust: scan.kind === 'paired_open' ? scan.trust : 'untrusted',
          } satisfies CandOpenMeta;
        }
      }
      state.pos = scan.end;
      return true;
    }

    // Branch B: `</flops_ref>` 与服务端零宽转义闭标签 `<\u200b/flops_ref>`
    if (ch === 0x3c /* '<' */ && state.src.startsWith('</flops_ref>', pos)) {
      const end = pos + '</flops_ref>'.length;
      if (!silent) {
        const tok = state.push('flops_ref_cand_close', '', 0);
        tok.block = false;
        tok.content = '</flops_ref>';
        tok.meta = { start: pos, end } satisfies CandCloseMeta;
      }
      state.pos = end;
      return true;
    }
    if (ch === 0x3c /* '<' */ && state.src.startsWith(SERVER_ESCAPED_CLOSE_LITERAL, pos)) {
      const end = pos + SERVER_ESCAPED_CLOSE_LITERAL.length;
      if (!silent) {
        const tok = state.push('flops_ref_cand_escaped_close', '', 0);
        tok.block = false;
        tok.content = SERVER_ESCAPED_CLOSE_LITERAL;
        tok.meta = { start: pos, end } satisfies CandCloseMeta;
      }
      state.pos = end;
      return true;
    }

    // Branch C: `[[ref:...`
    if (ch === 0x5b /* '[' */ && state.src.startsWith('[[ref:', pos)) {
      const bodyStart = pos + '[[ref:'.length;
      const closeIdx = findCachedMarkerClose(state, bodyStart);

      if (closeIdx !== -1 && closeIdx + 2 <= posMax) {
        const nextNl = findCachedNewline(state, bodyStart);
        const nextMarker = findCachedNextMarker(state, bodyStart);
        if (
          (nextNl === -1 || closeIdx < nextNl) &&
          (nextMarker === -1 || closeIdx < nextMarker)
        ) {
          const end = closeIdx + 2;
          if (!silent) {
            const tok = state.push('flops_ref_cand_marker', '', 0);
            tok.block = false;
            tok.content = state.src.slice(pos, end);
            tok.meta = {
              start: pos,
              end,
              body: state.src.slice(bodyStart, closeIdx),
            } satisfies CandMarkerMeta;
          }
          state.pos = end;
          return true;
        }
      }

      const rawEnd = scanMalformedLiteralEnd(
        state.src,
        pos,
        posMax,
        '[[ref:'.length,
        getInlineHasLinkParen(state),
      );
      if (!silent) {
        const tok = state.push('flops_ref_cand_malformed', '', 0);
        tok.block = false;
        tok.content = state.src.slice(pos, rawEnd);
        tok.meta = { start: pos, end: rawEnd } satisfies CandMalformedMeta;
      }
      state.pos = rawEnd;
      return true;
    }

    return false;
  });

  // Stage 2: 整消息一次遍历 post-inline AST，完成精确配对、作用域抑制与无二次搜索源码重建
  m.core.ruler.after('inline', 'flops_ref_resolve', (state) => {
    const tokens = state.tokens;
    const syntheticFence =
      (state.env.__flopsRefSyntheticFence as SyntheticFencePrefixEnv | undefined) ?? null;
    state.env.__flopsRefTrailingOpenFence = detectTrailingOpenFence(tokens, state.src);
    const syntheticFenceRejected = syntheticFence
      ? isSyntheticLeadingFenceSilentlyAutoClosed(tokens, syntheticFence.prefixLines)
      : false;
    state.env.__flopsRefSyntheticFenceRejected = syntheticFenceRejected;
    const finishSynthetic = () => {
      if (syntheticFence) {
        stripSyntheticFencePrefixTokens(state.tokens, syntheticFence);
      }
    };

    let hasAnyCandidate = false;
    const events: RefAstEvent[] = [];

    for (let ti = 0; ti < tokens.length; ti += 1) {
      const tok = tokens[ti];
      if (tok.type !== 'inline' || !tok.children || tok.children.length === 0) continue;
      if (
        !tok.content.includes('<flops_ref') &&
        !tok.content.includes('</flops_ref>') &&
        !tok.content.includes(SERVER_ESCAPED_CLOSE_LITERAL) &&
        !tok.content.includes('[[ref:')
      ) {
        continue;
      }
      const children = tok.children;
      let linkDepth = 0;
      for (let ci = 0; ci < children.length; ci += 1) {
        const c = children[ci];
        if (c.type === 'link_open') {
          linkDepth += 1;
          continue;
        }
        if (c.type === 'link_close') {
          linkDepth = Math.max(0, linkDepth - 1);
          continue;
        }
        if (c.type === 'image' && c.children && c.children.length > 0) {
          finalizeNestedImageCandidates(c.children, state);
          continue;
        }
        if (!c.type.startsWith('flops_ref_cand_')) continue;
        hasAnyCandidate = true;
        if (linkDepth > 0) continue;
        if (c.type === 'flops_ref_cand_open') {
          const meta = c.meta as CandOpenMeta;
          events.push({
            type: 'open',
            tokenIdx: ti,
            childIdx: ci,
            start: meta.start,
            end: meta.end,
            parsed: meta.parsed,
            trust: meta.trust,
          });
        } else if (c.type === 'flops_ref_cand_close') {
          const meta = c.meta as CandCloseMeta;
          events.push({
            type: 'close',
            tokenIdx: ti,
            childIdx: ci,
            start: meta.start,
            end: meta.end,
          });
        } else if (c.type === 'flops_ref_cand_escaped_close') {
          const meta = c.meta as CandCloseMeta;
          events.push({
            type: 'escaped_close',
            tokenIdx: ti,
            childIdx: ci,
            start: meta.start,
            end: meta.end,
          });
        }
      }
    }

    if (!hasAnyCandidate) {
      state.env.__flopsRefHasUnresolvedScope = false;
      finishSynthetic();
      return;
    }

    // 跨块传播抑制模式，或合成围栏前缀被隐式自动闭合未能可靠进入围栏（fail-closed）：
    // 保留全部原生 Markdown 结构，将所有候选引用统一终结为不可点击原文。
    if (suppressAllRefs || syntheticFenceRejected) {
      state.env.__flopsRefHasUnresolvedScope = suppressAllRefs;
      for (let ti = 0; ti < tokens.length; ti += 1) {
        const tok = tokens[ti];
        if (tok.type !== 'inline' || !tok.children || tok.children.length === 0) continue;
        const nextChildren: MdToken[] = [];
        finalizeChildrenSlice(tok.children, 0, tok.children.length, true, state, nextChildren);
        tok.children = nextChildren;
      }
      finishSynthetic();
      return;
    }

    let lineBoundsCache: LineBounds | null = null;
    const getLineBounds = (): LineBounds => {
      if (!lineBoundsCache) lineBoundsCache = buildLineBounds(state.src);
      return lineBoundsCache;
    };
    const paraBoundsCache = new Map<number, TopLevelParaBounds | null>();
    const getCachedParaBounds = (inlineTokIdx: number): TopLevelParaBounds | null => {
      if (paraBoundsCache.has(inlineTokIdx)) {
        return paraBoundsCache.get(inlineTokIdx) ?? null;
      }
      const res = getTopLevelParagraphSrcBounds(state.src, getLineBounds(), tokens, inlineTokIdx);
      paraBoundsCache.set(inlineTokIdx, res);
      return res;
    };

    // 预计算严格未转义深度匹配表（O(N) 单栈遍历，永不把零宽转义 `<\u200b/flops_ref>` 当作结构闭合/配对）：
    // 不再用流状态结束或 `<\u200b/flops_ref>` 猜测字节同构前缀是否闭合；
    // 仅当严格未转义嵌套深度归 0 时确认外层闭合，否则不论流式/done/历史/子agent终态一律保守压制至文末。
    const strictCloseForOpen = new Int32Array(events.length);
    strictCloseForOpen.fill(-1);
    const openStack: number[] = [];
    for (let idx = 0; idx < events.length; idx += 1) {
      const e = events[idx];
      if (e.type === 'open') {
        openStack.push(idx);
      } else if (e.type === 'close' && openStack.length > 0) {
        strictCloseForOpen[openStack.pop()!] = idx;
      }
    }

    const spans: ResolvedDocSpan[] = [];
    let hasUnresolvedScope = false;

    let eIdx = 0;
    while (eIdx < events.length) {
      const ev = events[eIdx];
      if (ev.type !== 'open') {
        eIdx += 1;
        continue;
      }

      // 安全优先作用域配对（严格 O(N)）：
      //  1. 流进行中 / 未权威落库（`isStreaming === true`）：任何成对开标签及其后文本保守压制至文末；
      //  2. 不可信外层（`ev.trust === 'untrusted'`：重复属性/非法实体/跨行 `>`/未闭合引号含 `/>`/超 64KB）：保守压制至文末；
      //  3. 已定稿且属性合法外层（`!isStreaming && ev.trust !== 'untrusted'`）：仅当 `strictCloseForOpen[eIdx] !== -1`
      //     （严格未转义嵌套深度归 0）时确认闭合；若未归 0（含流结束后仍字节同构的 `<\u200b/flops_ref></flops_ref>` 歧义样本）
      //     同样保守压制至文末并标记 `hasUnresolvedScope = true` 以跨工具块向后传播。
      let closeEventIdx = -1;
      if (!isStreaming && ev.trust !== 'untrusted') {
        closeEventIdx = strictCloseForOpen[eIdx];
      }

      if (closeEventIdx === -1) {
        hasUnresolvedScope = true;
        // 未闭合外层（含流式未闭合与非法属性未闭合外层）：抑制从 open 至文末的全部可能作用域
        const lastTokIdx = tokens.length - 1;
        const lastInlineIdx =
          lastTokIdx >= 1 && tokens[lastTokIdx].type === 'paragraph_close' ? lastTokIdx - 1 : -1;
        if (
          lastInlineIdx >= ev.tokenIdx &&
          areOnlyTopLevelPlainParagraphs(tokens, ev.tokenIdx, lastInlineIdx)
        ) {
          const openPara = getCachedParaBounds(ev.tokenIdx);
          const lastPara = getCachedParaBounds(lastInlineIdx);
          if (openPara && lastPara) {
            const lastChildren = tokens[lastInlineIdx].children ?? [];
            spans.push({
              kind: 'raw_collapse',
              openTokIdx: ev.tokenIdx,
              openChildIdx: ev.childIdx,
              openStart: ev.start,
              closeTokIdx: lastInlineIdx,
              closeChildIdx: Math.max(0, lastChildren.length - 1),
              closeEnd: tokens[lastInlineIdx].content.length,
              rawText: state.src.slice(openPara.contentBase + ev.start, lastPara.rawEnd),
            });
            break;
          }
        }
        spans.push({
          kind: 'multi_block_suppress',
          openTokIdx: ev.tokenIdx,
          openChildIdx: ev.childIdx,
          openStart: ev.start,
          closeTokIdx: null,
          closeChildIdx: null,
          closeEnd: null,
        });
        break;
      }

      const closeEv = events[closeEventIdx] as Extract<RefAstEvent, { type: 'close' }>;
      let hasNestedOpenEvent = false;
      for (let k = eIdx + 1; k < closeEventIdx; k += 1) {
        if (events[k].type === 'open' || events[k].type === 'close') {
          hasNestedOpenEvent = true;
          break;
        }
      }

      if (ev.tokenIdx === closeEv.tokenIdx) {
        // 同一个 inline token 内的成对标签：直接按 Stage 1 精确偏移切片，零二次查找
        const openTok = tokens[ev.tokenIdx];
        const excerpt = openTok.content.slice(ev.end, closeEv.start);
        const withinLimits =
          excerpt.length <= MAX_CARD_EXCERPT_CHARS &&
          countLinesInExcerpt(excerpt) <= MAX_CARD_EXCERPT_LINES;
        const clean =
          ev.parsed !== null &&
          !hasNestedOpenEvent &&
          withinLimits &&
          !excerpt.includes('<flops_ref');
        const validated = clean
          ? validatePairedRefFromAttrs(ev.parsed!.attrs, ev.parsed!.hasBegin, excerpt)
          : null;

        if (validated) {
          spans.push({
            kind: validated.kind,
            openTokIdx: ev.tokenIdx,
            openChildIdx: ev.childIdx,
            openStart: ev.start,
            closeTokIdx: closeEv.tokenIdx,
            closeChildIdx: closeEv.childIdx,
            closeEnd: closeEv.end,
            ref: validated.ref,
            map: openTok.map ?? null,
          });
        } else {
          spans.push({
            kind: 'raw_collapse',
            openTokIdx: ev.tokenIdx,
            openChildIdx: ev.childIdx,
            openStart: ev.start,
            closeTokIdx: closeEv.tokenIdx,
            closeChildIdx: closeEv.childIdx,
            closeEnd: closeEv.end,
            rawText: openTok.content.slice(ev.start, closeEv.end),
          });
        }
        eIdx = closeEventIdx + 1;
        continue;
      }

      // 跨 token 成对标签
      if (areOnlyTopLevelPlainParagraphs(tokens, ev.tokenIdx, closeEv.tokenIdx)) {
        const openPara = getCachedParaBounds(ev.tokenIdx);
        const closePara = getCachedParaBounds(closeEv.tokenIdx);

        if (openPara && closePara) {
          const rawExcerpt = state.src.slice(
            openPara.contentBase + ev.end,
            closePara.contentBase + closeEv.start,
          );
          const withinLimits =
            rawExcerpt.length <= MAX_CARD_EXCERPT_CHARS &&
            countLinesInExcerpt(rawExcerpt) <= MAX_CARD_EXCERPT_LINES;
          const clean =
            ev.parsed !== null &&
            !hasNestedOpenEvent &&
            withinLimits &&
            !rawExcerpt.includes('<flops_ref');
          const validated = clean
            ? validatePairedRefFromAttrs(ev.parsed!.attrs, ev.parsed!.hasBegin, rawExcerpt)
            : null;

          if (validated) {
            const openMap = tokens[ev.tokenIdx].map;
            const closeMap = tokens[closeEv.tokenIdx].map;
            spans.push({
              kind: validated.kind,
              openTokIdx: ev.tokenIdx,
              openChildIdx: ev.childIdx,
              openStart: ev.start,
              closeTokIdx: closeEv.tokenIdx,
              closeChildIdx: closeEv.childIdx,
              closeEnd: closeEv.end,
              ref: validated.ref,
              map: openMap && closeMap ? [openMap[0], closeMap[1]] : null,
            });
          } else {
            // 跨段降级：直接由 state.src 精确起止偏移切片，完整保留空行与行尾空格，绝不放出内层点击
            spans.push({
              kind: 'raw_collapse',
              openTokIdx: ev.tokenIdx,
              openChildIdx: ev.childIdx,
              openStart: ev.start,
              closeTokIdx: closeEv.tokenIdx,
              closeChildIdx: closeEv.childIdx,
              closeEnd: closeEv.end,
              rawText: state.src.slice(
                openPara.contentBase + ev.start,
                closePara.contentBase + closeEv.end,
              ),
            });
          }
          eIdx = closeEventIdx + 1;
          continue;
        }
      }

      // 跨越非段落块（fence / code_block / list / blockquote / heading 等）：保留原生 Markdown 块结构并抑制区间内全部引用
      spans.push({
        kind: 'multi_block_suppress',
        openTokIdx: ev.tokenIdx,
        openChildIdx: ev.childIdx,
        openStart: ev.start,
        closeTokIdx: closeEv.tokenIdx,
        closeChildIdx: closeEv.childIdx,
        closeEnd: closeEv.end,
      });
      eIdx = closeEventIdx + 1;
    }

    state.env.__flopsRefHasUnresolvedScope = hasUnresolvedScope;

    // 快捷路径：无成对 span，仅原地终结独立自闭合 / 裸 marker / 残缺 / 孤立闭标签
    if (spans.length === 0) {
      for (let ti = 0; ti < tokens.length; ti += 1) {
        const tok = tokens[ti];
        if (tok.type !== 'inline' || !tok.children || tok.children.length === 0) continue;
        const nextChildren: MdToken[] = [];
        finalizeChildrenSlice(tok.children, 0, tok.children.length, false, state, nextChildren);
        tok.children = nextChildren;
      }
      finishSynthetic();
      return;
    }

    // 按排序且互不重叠的 spans 线性重建 state.tokens，保证所有开闭块 token 严格配平
    const nextTokens: MdToken[] = [];
    const pushTopLevelParagraph = (children: MdToken[], map: [number, number] | null) => {
      if (!hasVisibleInlineChildren(children)) return;
      const pOpen = new state.Token('paragraph_open', 'p', 1);
      pOpen.block = true;
      pOpen.level = 0;
      pOpen.map = map;
      const inl = new state.Token('inline', '', 0);
      inl.level = 1;
      inl.map = map;
      inl.children = children;
      const pClose = new state.Token('paragraph_close', 'p', -1);
      pClose.block = true;
      pClose.level = 0;
      nextTokens.push(pOpen, inl, pClose);
    };

    const isTopLevelParaAtOpen = (paraOpenIdx: number): boolean => {
      const pOpen = tokens[paraOpenIdx];
      const inl = tokens[paraOpenIdx + 1];
      const pClose = tokens[paraOpenIdx + 2];
      return (
        pOpen?.type === 'paragraph_open' &&
        pOpen.level === 0 &&
        inl?.type === 'inline' &&
        inl.level === 1 &&
        pClose?.type === 'paragraph_close' &&
        pClose.level === 0
      );
    };

    // 将 [fromIdx .. toIdxExclusive) 范围内的全部内容按抑制态写入 nextTokens（连续顶层段落合并保留空行与行尾空格）
    const emitSuppressedMiddleTokens = (fromIdx: number, toIdxExclusive: number) => {
      let ti = fromIdx;
      while (ti < toIdxExclusive) {
        if (isTopLevelParaAtOpen(ti) && ti + 2 < toIdxExclusive) {
          const runFirstInline = ti + 1;
          let runLastInline = ti + 1;
          let probe = ti + 3;
          while (probe + 2 < toIdxExclusive && isTopLevelParaAtOpen(probe)) {
            runLastInline = probe + 1;
            probe += 3;
          }
          const firstPara = getCachedParaBounds(runFirstInline);
          const lastPara = getCachedParaBounds(runLastInline);
          if (firstPara && lastPara) {
            const openMap = tokens[runFirstInline].map;
            const closeMap = tokens[runLastInline].map;
            const rawSlice = state.src.slice(firstPara.rawStart, lastPara.rawEnd);
            pushTopLevelParagraph(
              [makeRawTextToken(state, rawSlice)],
              openMap && closeMap ? [openMap[0], closeMap[1]] : null,
            );
            ti = probe;
            continue;
          }
        }
        const tok = tokens[ti];
        if (tok.type === 'inline') {
          tok.children = tok.content.length > 0 ? [makeRawTextToken(state, tok.content)] : [];
        }
        nextTokens.push(tok);
        ti += 1;
      }
    };

    let spanIdx = 0;
    let tokIdx = 0;

    // 统一消费从任意 inline token 起步的连续 span 链，返回下一个待处理外层 tokIdx，保证所有块级开闭 token 严格配平
    const consumeSpanChain = (
      startInlineIdx: number,
      startIsTopLevel: boolean,
      initialPending: MdToken[],
      initialChildIdx: number,
    ): number => {
      let curInlineIdx = startInlineIdx;
      let curIsTopLevel = startIsTopLevel;
      let curChildIdx = initialChildIdx;
      let pending: MdToken[] = initialPending;
      let curMap = tokens[curInlineIdx].map ?? null;

      while (spanIdx < spans.length && spans[spanIdx].openTokIdx === curInlineIdx) {
        const sp = spans[spanIdx];
        const curTok = tokens[curInlineIdx];
        const curChildren = curTok.children ?? [];
        finalizeChildrenSlice(curChildren, curChildIdx, sp.openChildIdx, false, state, pending);

        if (sp.kind === 'card') {
          if (curIsTopLevel) {
            pushTopLevelParagraph(pending, curMap);
            pending = [];
            nextTokens.push(makeCodeCardToken(state, sp.ref, sp.map));
            curInlineIdx = sp.closeTokIdx;
            curChildIdx = sp.closeChildIdx + 1;
            curMap = tokens[curInlineIdx].map ?? null;
          } else {
            pending.push(makeCodeCardToken(state, sp.ref, sp.map));
            curChildIdx = sp.closeChildIdx + 1;
          }
          spanIdx += 1;
          continue;
        }

        if (sp.kind === 'inline') {
          pending.push(makeInlineCodeRefToken(state, sp.ref));
          curInlineIdx = sp.closeTokIdx;
          curChildIdx = sp.closeChildIdx + 1;
          curMap = tokens[curInlineIdx].map ?? null;
          spanIdx += 1;
          continue;
        }

        if (sp.kind === 'raw_collapse') {
          pending.push(makeRawTextToken(state, sp.rawText));
          curInlineIdx = sp.closeTokIdx;
          curChildIdx = sp.closeChildIdx + 1;
          curMap = tokens[curInlineIdx].map ?? null;
          spanIdx += 1;
          continue;
        }

        // sp.kind === 'multi_block_suppress'
        if (curIsTopLevel) {
          const openPara = getCachedParaBounds(curInlineIdx);
          const openTailRaw = openPara
            ? state.src.slice(openPara.contentBase + sp.openStart, openPara.rawEnd)
            : curTok.content.slice(sp.openStart);
          pending.push(makeRawTextToken(state, openTailRaw));
          pushTopLevelParagraph(pending, curMap);
        } else {
          pending.push(makeRawTextToken(state, curTok.content.slice(sp.openStart)));
          curTok.children = pending;
          nextTokens.push(curTok);
        }
        pending = [];
        spanIdx += 1;

        const afterOpenIdx = curIsTopLevel ? curInlineIdx + 2 : curInlineIdx + 1;
        if (sp.closeTokIdx === null || sp.closeChildIdx === null || sp.closeEnd === null) {
          emitSuppressedMiddleTokens(afterOpenIdx, tokens.length);
          return tokens.length;
        }

        const closeIsTopLevel = isTopLevelParaAtOpen(sp.closeTokIdx - 1);
        if (closeIsTopLevel) {
          emitSuppressedMiddleTokens(afterOpenIdx, sp.closeTokIdx - 1);
          const closePara = getCachedParaBounds(sp.closeTokIdx);
          const closeHeadRaw = closePara
            ? state.src.slice(closePara.rawStart, closePara.contentBase + sp.closeEnd)
            : tokens[sp.closeTokIdx].content.slice(0, sp.closeEnd);
          pending = [makeRawTextToken(state, closeHeadRaw)];
          curInlineIdx = sp.closeTokIdx;
          curIsTopLevel = true;
          curChildIdx = sp.closeChildIdx + 1;
          curMap = tokens[curInlineIdx].map ?? null;
        } else {
          emitSuppressedMiddleTokens(afterOpenIdx, sp.closeTokIdx);
          pending = [makeRawTextToken(state, tokens[sp.closeTokIdx].content.slice(0, sp.closeEnd))];
          curInlineIdx = sp.closeTokIdx;
          curIsTopLevel = false;
          curChildIdx = sp.closeChildIdx + 1;
          curMap = tokens[curInlineIdx].map ?? null;
        }
      }

      const finalTok = tokens[curInlineIdx];
      const finalChildren = finalTok.children ?? [];
      finalizeChildrenSlice(finalChildren, curChildIdx, finalChildren.length, false, state, pending);
      if (curIsTopLevel) {
        pushTopLevelParagraph(pending, curMap);
        return curInlineIdx + 2;
      }
      finalTok.children = pending;
      nextTokens.push(finalTok);
      return curInlineIdx + 1;
    };

    while (tokIdx < tokens.length) {
      const nextSpan = spanIdx < spans.length ? spans[spanIdx] : null;

      if (nextSpan && isTopLevelParaAtOpen(tokIdx) && nextSpan.openTokIdx === tokIdx + 1) {
        tokIdx = consumeSpanChain(tokIdx + 1, true, [], 0);
        continue;
      }

      if (nextSpan && tokens[tokIdx].type === 'inline' && nextSpan.openTokIdx === tokIdx) {
        tokIdx = consumeSpanChain(tokIdx, false, [], 0);
        continue;
      }

      const tok = tokens[tokIdx];
      if (tok.type === 'inline' && tok.children && tok.children.length > 0) {
        const rebuilt: MdToken[] = [];
        finalizeChildrenSlice(tok.children, 0, tok.children.length, false, state, rebuilt);
        tok.children = rebuilt;
      }
      nextTokens.push(tok);
      tokIdx += 1;
    }

    state.tokens = nextTokens;
    finishSynthetic();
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
