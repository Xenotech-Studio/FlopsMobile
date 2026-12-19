/**
 * Assistant Markdown 本地代码行引用解析、校验、Markdown-It 插件与轻量高亮工具（方案 A）。
 *
 * 严格遵循既有服务端协议（backend/agent/conversation_system/message_normalize.py）、
 * 执行端协议（FlopsDesktop/python_core/shared/service/runtime_service.py）与
 * Web/Desktop 语义（AssistantMarkdownWithRefs.jsx + CodeClipCard.jsx + cocoderFileKind.js）：
 *  - 属性解析强制唯一键（拒绝重复 path / device_id / executor_id / begin 等）与严格 XML 实体校验
 *    （仅放行 `&amp;` / `&lt;` / `&gt;` / `&quot;` / `&apos;`，拒绝裸 `&` 或残缺实体）；
 *  - 通过 Markdown-It `core`（`block` 之后、`inline` 之前）在**整条消息范围**跟踪成对 `<flops_ref ...>` 上下文：
 *    1) 原生 Markdown-It 块解析优先保护所有围栏代码块（```` ``` ````/`~~~`/嵌套列表围栏/blockquote 围栏）与 4 空格缩进代码块，
 *       整消息扫描仅在非代码 `inline` token 内识别标签，并跳过 `\` 转义与 CommonMark 行内反引号跨度；
 *    2) 干净无歧义的合法 `display="card"`（含单行/多行/跨段空行，<= 16 行且 <= 16KB，摘录不含 `<flops_ref` 且不跨代码块）
 *       完整渲染可点击 `CodeClipCard`；合法历史 `begin` 与空卡片退化为可点击行内 pill；
 *    3) 任何歧义（摘录含字面 `<flops_ref` / 自闭合 / 转义配对）、未知 `kind`、字段非法、超限（>16 行或 >16KB）
 *       或流式/永久未闭合成对标签，将整个受影响作用域（含跨段与流式尾段）标记为不可点击原子纯文本 `flops_raw_text`：
 *       保留全部原文、跨段空行、`__init__` 下划线与 `&amp;` 实体，彻底禁止摘录内自闭合字面被误点；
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

/** 单标签与合法成对卡片有界扫描上限（服务端卡片硬限 10 行+1 截断提示行，客户端给 16 行 / 16KB 宽松余量，超限保守退化原文）。 */
const MAX_OPEN_TAG_CHARS = 8_192;
const MAX_CARD_EXCERPT_LINES = 16;
const MAX_CARD_EXCERPT_CHARS = 16_384;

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

type StrictOpenTagScan = {
  openEnd: number; // index of '>'
  isSelfClosing: boolean;
  attrStr: string;
  attrs: Record<string, string>;
  hasBegin: boolean;
};

function hasFlopsRefNameBoundary(src: string, pos: number, posMax: number): boolean {
  const after = pos + '<flops_ref'.length;
  if (after >= posMax) return true;
  const ch = src[after];
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/' || ch === '>';
}

/**
 * 扫描残缺/未闭合 `<flops_ref...` 或 `[[ref:...` 的原文保真止点：
 * 在遇到下一个 `<`、行内反引号 `` ` ``、换行 `\n`、下一个 `[[ref:` 或上限前逐字符推进，
 * 整段作为原子 `flops_raw_text` 原样输出——保证 `__init__`、`&amp;`、直引号与所有后续正文逐字符保真，
 * 不被 Markdown 的 emphasis / entity / smartquotes 再解析，且同行后续合法引用与行内代码不受影响。
 * 由于调用方随后将 `state.pos` 直接推进至返回值，每字符至多访问一次，总复杂度严格 O(N)。
 */
function scanMalformedLiteralEnd(
  src: string,
  start: number,
  posMax: number,
  prefixLen: number,
): number {
  const limit = Math.min(posMax, start + MAX_OPEN_TAG_CHARS);
  let i = start + prefixLen;
  while (i < limit) {
    const ch = src.charCodeAt(i);
    if (ch === 0x3c /* '<' */ || ch === 0x60 /* '`' */ || ch === 0x0a /* '\n' */ || ch === 0x0d /* '\r' */) {
      break;
    }
    if (ch === 0x5b /* '[' */ && src.startsWith('[[ref:', i)) {
      break;
    }
    i += 1;
  }
  return i;
}

/**
 * 严格扫描合法完整的 `<flops_ref ...>` / `<flops_ref .../>` 开始标签：
 *  - 遵循服务端 `_flops_ref_attr_escape` 协议：引号内允许字面 `[[ref:`，禁止未转义 `<`、`\n`、`\r`；
 *  - 必须规范闭合到 `>` 且 `parseFlopsRefAttributes(attrStr)` 全部合法，且总长度不超过 `MAX_OPEN_TAG_CHARS`；
 *  - 任何未闭合引号、无引号非法属性或残缺标签一律返回 `null`，由调用方逐字符原样展示。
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
        const parsed = parseFlopsRefAttributesWithMeta(attrStr);
        if (parsed === null) return null;
        return {
          openEnd: i,
          isSelfClosing,
          attrStr,
          attrs: parsed.attrs,
          hasBegin: parsed.hasBegin,
        };
      }
    }
    i += 1;
  }

  return null;
}

/** Markdown-It 最小类型面，避免耦合特定版本内部声明。 */
type MdToken = {
  type: string;
  tag: string;
  nesting: number;
  block: boolean;
  level: number;
  content: string;
  meta: unknown;
  map?: [number, number] | null;
  children?: MdToken[] | null;
};

type SuppressedRange = { start: number; end: number };

type VerifiedInlinePaired = {
  end: number;
  kind: 'card' | 'inline';
  ref: LocalFileLinesRef;
};

type InlineTokenPlan = {
  suppressed: SuppressedRange[];
  verifiedPaired: Map<number, VerifiedInlinePaired>;
};

type FlopsRefEnv = {
  __flopsRefActivePlan?: InlineTokenPlan | null;
};

type MdCoreState = {
  src: string;
  env: FlopsRefEnv;
  tokens: MdToken[];
  Token: new (type: string, tag: string, nesting: number) => MdToken;
  md: {
    inline: {
      parse: (
        src: string,
        md: unknown,
        env: FlopsRefEnv,
        outTokens: MdToken[],
      ) => void;
    };
  };
};

type InlineScanCursorCache = {
  markerCloseSearchedFrom: number;
  markerCloseIdx: number;
  nlSearchedFrom: number;
  nlIdx: number;
};

type MdInlineState = {
  src: string;
  pos: number;
  posMax: number;
  env: FlopsRefEnv;
  push: (type: string, tag: string, nesting: number) => MdToken;
  __flopsRefCursor?: InlineScanCursorCache;
  __flopsRefPlan?: InlineTokenPlan | null;
  __flopsRefSuppressIdx?: number;
};

function getInlineCursor(state: MdInlineState): InlineScanCursorCache {
  if (!state.__flopsRefCursor) {
    state.__flopsRefCursor = {
      markerCloseSearchedFrom: Number.POSITIVE_INFINITY,
      markerCloseIdx: -1,
      nlSearchedFrom: Number.POSITIVE_INFINITY,
      nlIdx: -1,
    };
  }
  return state.__flopsRefCursor;
}

function getInlinePlan(state: MdInlineState): InlineTokenPlan | null {
  if (state.__flopsRefPlan !== undefined) {
    return state.__flopsRefPlan;
  }
  const env = state.env;
  const plan = env && env.__flopsRefActivePlan ? env.__flopsRefActivePlan : null;
  // 立即消费并清空 env.__flopsRefActivePlan，防止 image alt 递归调用 inline.parse 误复用外层段落偏移计划
  if (env && env.__flopsRefActivePlan) {
    env.__flopsRefActivePlan = null;
  }
  state.__flopsRefPlan = plan;
  state.__flopsRefSuppressIdx = 0;
  return plan;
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

type RefDocEvent =
  | {
      type: 'open';
      tokenIdx: number;
      start: number;
      openEnd: number;
      attrs: Record<string, string>;
      hasBegin: boolean;
    }
  | {
      type: 'close';
      tokenIdx: number;
      start: number;
      end: number;
    };

/**
 * 线性 O(N) 扫描单个 `inline` token 正文中的成对 `<flops_ref ...>` 开标签与 `</flops_ref>` 闭标签：
 *  - 跳过 CommonMark 反斜杠转义（`\<flops_ref`、`\</flops_ref>`、`\\`）；
 *  - 跳过 CommonMark 行内反引号代码跨度（用 `unmatchedBacktickLens` 保证无闭合反引号时 O(N) 不退化）；
 *  - 自闭合 `<flops_ref .../>` 与残缺开标签不产生成对事件（留给 `flops_ref_inline` 或外层抑制区处理）。
 */
function collectInlinePairedEvents(
  content: string,
  tokenIdx: number,
  out: RefDocEvent[],
): void {
  const len = content.length;
  const unmatchedBacktickLens = new Set<number>();
  let pos = 0;

  while (pos < len) {
    const ch = content.charCodeAt(pos);

    // 1. 反斜杠转义：跳过下一个 ASCII 标点字符（对齐 CommonMark escape 规则）
    if (ch === 0x5c /* '\\' */) {
      if (pos + 1 < len) {
        const next = content.charCodeAt(pos + 1);
        const isAsciiPunct =
          (next >= 0x21 && next <= 0x2f) ||
          (next >= 0x3a && next <= 0x40) ||
          (next >= 0x5b && next <= 0x60) ||
          (next >= 0x7b && next <= 0x7e);
        if (isAsciiPunct) {
          pos += 2;
          continue;
        }
      }
      pos += 1;
      continue;
    }

    // 2. 行内反引号代码跨度：对齐 CommonMark backticks 规则，遇未匹配游程长度缓存以避免 O(N^2)
    if (ch === 0x60 /* '`' */) {
      let runEnd = pos + 1;
      while (runEnd < len && content.charCodeAt(runEnd) === 0x60) runEnd += 1;
      const runLen = runEnd - pos;

      if (!unmatchedBacktickLens.has(runLen)) {
        let scan = runEnd;
        let matchedEnd = -1;
        while (scan < len) {
          const idx = content.indexOf('`', scan);
          if (idx === -1) break;
          let closeEnd = idx + 1;
          while (closeEnd < len && content.charCodeAt(closeEnd) === 0x60) closeEnd += 1;
          if (closeEnd - idx === runLen) {
            matchedEnd = closeEnd;
            break;
          }
          scan = closeEnd;
        }
        if (matchedEnd !== -1) {
          pos = matchedEnd;
          continue;
        }
        unmatchedBacktickLens.add(runLen);
      }
      pos = runEnd;
      continue;
    }

    // 3. `<flops_ref ...` 或 `</flops_ref>`
    if (ch === 0x3c /* '<' */) {
      if (content.startsWith('</flops_ref>', pos)) {
        out.push({
          type: 'close',
          tokenIdx,
          start: pos,
          end: pos + '</flops_ref>'.length,
        });
        pos += '</flops_ref>'.length;
        continue;
      }
      if (content.startsWith('<flops_ref', pos) && hasFlopsRefNameBoundary(content, pos, len)) {
        const openScan = scanStrictOpeningFlopsRefTag(content, pos, len);
        if (openScan !== null) {
          if (!openScan.isSelfClosing) {
            out.push({
              type: 'open',
              tokenIdx,
              start: pos,
              openEnd: openScan.openEnd,
              attrs: openScan.attrs,
              hasBegin: openScan.hasBegin,
            });
          }
          pos = openScan.openEnd + 1;
          continue;
        }
        pos = scanMalformedLiteralEnd(content, pos, len, '<flops_ref'.length);
        continue;
      }
    }

    pos += 1;
  }
}

function buildLineStartOffsets(src: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < src.length; i += 1) {
    if (src.charCodeAt(i) === 0x0a /* '\n' */) {
      starts.push(i + 1);
    }
  }
  starts.push(src.length);
  return starts;
}

function countLinesInExcerpt(excerpt: string): number {
  let lines = 1;
  for (let i = 0; i < excerpt.length; i += 1) {
    if (excerpt.charCodeAt(i) === 0x0a /* '\n' */) lines += 1;
  }
  return lines;
}

function addSuppressedRange(
  map: Map<number, SuppressedRange[]>,
  tokenIdx: number,
  start: number,
  end: number,
): void {
  if (end <= start) return;
  let arr = map.get(tokenIdx);
  if (!arr) {
    arr = [];
    map.set(tokenIdx, arr);
  }
  if (arr.length > 0 && arr[arr.length - 1].end >= start) {
    arr[arr.length - 1].end = Math.max(arr[arr.length - 1].end, end);
  } else {
    arr.push({ start, end });
  }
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

function isEscapedByBackslash(src: string, idx: number): boolean {
  let count = 0;
  let k = idx - 1;
  while (k >= 0 && src.charCodeAt(k) === 0x5c /* '\\' */) {
    count += 1;
    k -= 1;
  }
  return count % 2 === 1;
}

function findUnescapedCloseInRange(src: string, from: number, to: number): number {
  let cursor = from;
  while (cursor < to) {
    const idx = src.indexOf('</flops_ref>', cursor);
    if (idx === -1 || idx + '</flops_ref>'.length > to) return -1;
    if (!isEscapedByBackslash(src, idx)) return idx;
    cursor = idx + '</flops_ref>'.length;
  }
  return -1;
}

type MdLike = {
  core: {
    ruler: {
      at: (
        ruleName: string,
        fn: (state: MdCoreState) => void,
      ) => void;
    };
  };
  inline: {
    ruler: {
      before: (
        beforeName: string,
        ruleName: string,
        fn: (state: MdInlineState, silent: boolean) => boolean,
      ) => void;
      after: (
        afterName: string,
        ruleName: string,
        fn: (state: MdInlineState, silent: boolean) => boolean,
      ) => void;
    };
  };
};

/**
 * 原生 Markdown-It 插件（方案 A · 整消息 Markdown 感知 + 严格属性/实体校验 + 零启发式安全退化）：
 *  1. `core` 规则 `flops_ref_whole_doc`（位于 `block` 之后、`inline` 之前）：
 *     - 原生 Markdown-It 已完成全部 `fence`（含列表嵌套/blockquote 围栏）与 4 空格 `code_block` 划分；
 *     - 仅在非代码 `inline` token 中线性扫描成对 `<flops_ref ...>` 与 `</flops_ref>`（跳过 `\` 转义与行内反引号）；
 *     - 无歧义合法 `display="card"`（<= 16 行且 <= 16KB、不含 `<flops_ref`、不跨代码块）渲染完整 `CodeClipCard`；
 *     - 任何歧义（含字面 `<flops_ref`）、未知 `kind`、字段非法、跨代码块、超限或流式未闭合的成对作用域，
 *       整段写入 `suppressedRanges`（含跨段空行保留与未闭合至文末抑制），彻底禁止摘录内自闭合字面误点。
 *  2. `inline` 规则 `flops_ref_suppress`（位于 `text` 之前）：
 *     - 对 `suppressedRanges` 覆盖区间 O(1) 原样输出原子 `flops_raw_text`，保护原文、`__init__` 与 `&amp;`。
 *  3. `inline` 规则 `flops_ref_inline`（位于 `backticks` 之后）：
 *     - 处理验证通过的同段卡片、合法自闭合 `<flops_ref .../>` 与严格 `[[ref:...]]`，
 *       其余残缺/非法/未知标签一律逐字符保真输出 `flops_raw_text`。
 */
export function flopsCodeRefMarkdownPlugin(md: unknown): void {
  const m = md as MdLike;

  // 1. Core rule (`at('inline')`): 整消息范围 O(N) 成对上下文配对、安全抑制计划构建，并逐 token 绑定计划后执行原生 inline 解析
  m.core.ruler.at('inline', (state) => {
    const tokens = state.tokens;
    const events: RefDocEvent[] = [];
    const inlineTokenIndices: number[] = [];
    const tokenIdxToInlinePos = new Map<number, number>();

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.type === 'inline' && tok.content.length > 0) {
        tokenIdxToInlinePos.set(i, inlineTokenIndices.length);
        inlineTokenIndices.push(i);
        if (tok.content.includes('<flops_ref') || tok.content.includes('</flops_ref>')) {
          collectInlinePairedEvents(tok.content, i, events);
        }
      }
    }

    const suppressedByToken = new Map<number, SuppressedRange[]>();
    const verifiedInlineByToken = new Map<number, Map<number, VerifiedInlinePaired>>();
    type CrossParaReplacement = {
      startTokIdx: number; // paragraph_open of open token
      endTokIdx: number; // paragraph_close of close token
      prefix: string;
      suffix: string;
      match: { kind: 'card' | 'inline'; ref: LocalFileLinesRef };
      map: [number, number] | null;
    };
    const crossParaReplacements: CrossParaReplacement[] = [];
    const claimedCrossParaTokens = new Set<number>();

    let lineStartsCache: number[] | null = null;
    const getLineStarts = (): number[] => {
      if (!lineStartsCache) lineStartsCache = buildLineStartOffsets(state.src);
      return lineStartsCache;
    };

    const suppressSpanAcrossTokens = (
      openTokIdx: number,
      openStart: number,
      closeTokIdx: number | null,
      closeEnd: number | null,
    ) => {
      const startPos = tokenIdxToInlinePos.get(openTokIdx);
      if (startPos === undefined) return;
      for (let idx = startPos; idx < inlineTokenIndices.length; idx += 1) {
        const ti = inlineTokenIndices[idx];
        if (closeTokIdx !== null && ti > closeTokIdx) break;
        const contentLen = tokens[ti].content.length;
        const s = ti === openTokIdx ? openStart : 0;
        const e = closeTokIdx !== null && ti === closeTokIdx ? closeEnd! : contentLen;
        addSuppressedRange(suppressedByToken, ti, s, e);
      }
    };

    let eIdx = 0;
    while (eIdx < events.length) {
      const ev = events[eIdx];
      if (ev.type === 'close') {
        eIdx += 1;
        continue;
      }

      // 寻找本 open 之后整条消息内的首个非代码、未转义 close 事件
      let closeEventIdx = -1;
      for (let f = eIdx + 1; f < events.length; f += 1) {
        if (events[f].type === 'close') {
          closeEventIdx = f;
          break;
        }
      }

      if (closeEventIdx === -1) {
        // 流式未闭合或永久未闭合：从 open.start 至消息末尾全部进入安全抑制态（保留原文/空行/代码块，禁止摘录内误点）
        suppressSpanAcrossTokens(ev.tokenIdx, ev.start, null, null);
        break;
      }

      const closeEv = events[closeEventIdx] as Extract<RefDocEvent, { type: 'close' }>;
      const hasNestedOpenEvent = closeEventIdx > eIdx + 1;

      if (ev.tokenIdx === closeEv.tokenIdx) {
        // 同一个 inline token 内的成对标签
        const content = tokens[ev.tokenIdx].content;
        const excerptStart = ev.openEnd + 1;
        const excerpt = content.slice(excerptStart, closeEv.start);
        const withinLimits =
          excerpt.length <= MAX_CARD_EXCERPT_CHARS &&
          countLinesInExcerpt(excerpt) <= MAX_CARD_EXCERPT_LINES;
        const cleanExcerpt = !hasNestedOpenEvent && withinLimits && !excerpt.includes('<flops_ref');
        const validated = cleanExcerpt ? validatePairedRefFromAttrs(ev.attrs, ev.hasBegin, excerpt) : null;

        if (validated) {
          let map = verifiedInlineByToken.get(ev.tokenIdx);
          if (!map) {
            map = new Map();
            verifiedInlineByToken.set(ev.tokenIdx, map);
          }
          map.set(ev.start, { end: closeEv.end, kind: validated.kind, ref: validated.ref });
        } else {
          // 歧义 / 含字面 `<flops_ref` / 未知 kind / 非法字段 / 超限 → 整段不可点原文保真
          addSuppressedRange(suppressedByToken, ev.tokenIdx, ev.start, closeEv.end);
        }
        eIdx = closeEventIdx + 1;
        continue;
      }

      // 跨段成对标签（open.tokenIdx < close.tokenIdx）
      let canBuildCrossParaCard = false;
      if (
        !hasNestedOpenEvent &&
        !claimedCrossParaTokens.has(ev.tokenIdx) &&
        !claimedCrossParaTokens.has(closeEv.tokenIdx) &&
        !suppressedByToken.has(ev.tokenIdx) &&
        !verifiedInlineByToken.has(ev.tokenIdx)
      ) {
        const openTok = tokens[ev.tokenIdx];
        const closeTok = tokens[closeEv.tokenIdx];
        const openPrev = tokens[ev.tokenIdx - 1];
        const closeNext = tokens[closeEv.tokenIdx + 1];
        const areTopLevelParas =
          openTok.level === 1 &&
          closeTok.level === 1 &&
          openPrev?.type === 'paragraph_open' &&
          closeNext?.type === 'paragraph_close' &&
          openPrev.level === 0 &&
          closeNext.level === 0;

        let onlyPlainParagraphsBetween = areTopLevelParas;
        if (onlyPlainParagraphsBetween) {
          for (let ti = ev.tokenIdx + 1; ti < closeEv.tokenIdx; ti += 1) {
            const t = tokens[ti];
            if (
              t.type !== 'paragraph_close' &&
              t.type !== 'paragraph_open' &&
              t.type !== 'inline'
            ) {
              onlyPlainParagraphsBetween = false;
              break;
            }
          }
        }

        const nextEv = events[closeEventIdx + 1];
        const closeTokenHasTrailingEvent = nextEv !== undefined && nextEv.tokenIdx === closeEv.tokenIdx;

        if (
          onlyPlainParagraphsBetween &&
          !closeTokenHasTrailingEvent &&
          openTok.map &&
          closeTok.map
        ) {
          const lineStarts = getLineStarts();
          const openRangeStart = lineStarts[openTok.map[0]] ?? 0;
          const openRangeEnd = lineStarts[openTok.map[1]] ?? state.src.length;
          const closeRangeStart = lineStarts[closeTok.map[0]] ?? 0;
          const closeRangeEnd = lineStarts[closeTok.map[1]] ?? state.src.length;

          const openTagLiteral = openTok.content.slice(ev.start, ev.openEnd + 1);
          const srcOpenIdx = state.src.indexOf(openTagLiteral, openRangeStart);
          const srcCloseIdx = findUnescapedCloseInRange(state.src, closeRangeStart, closeRangeEnd);

          if (
            srcOpenIdx !== -1 &&
            srcOpenIdx + openTagLiteral.length <= openRangeEnd &&
            srcCloseIdx !== -1 &&
            srcCloseIdx >= srcOpenIdx + openTagLiteral.length
          ) {
            const rawExcerpt = state.src.slice(srcOpenIdx + openTagLiteral.length, srcCloseIdx);
            const withinLimits =
              rawExcerpt.length <= MAX_CARD_EXCERPT_CHARS &&
              countLinesInExcerpt(rawExcerpt) <= MAX_CARD_EXCERPT_LINES;
            if (withinLimits && !rawExcerpt.includes('<flops_ref')) {
              const validated = validatePairedRefFromAttrs(ev.attrs, ev.hasBegin, rawExcerpt);
              if (validated) {
                canBuildCrossParaCard = true;
                for (let ti = ev.tokenIdx; ti <= closeEv.tokenIdx; ti += 1) {
                  claimedCrossParaTokens.add(ti);
                }
                crossParaReplacements.push({
                  startTokIdx: ev.tokenIdx - 1,
                  endTokIdx: closeEv.tokenIdx + 1,
                  prefix: openTok.content.slice(0, ev.start),
                  suffix: closeTok.content.slice(closeEv.end),
                  match: validated,
                  map: [openTok.map[0], closeTok.map[1]],
                });
              }
            }
          }
        }
      }

      if (!canBuildCrossParaCard) {
        suppressSpanAcrossTokens(ev.tokenIdx, ev.start, closeEv.tokenIdx, closeEv.end);
      }

      eIdx = closeEventIdx + 1;
    }

    // 构建最终 token 序列与每个 inline token 的独立计划映射，然后逐个执行原生 inline 解析
    let finalTokens = tokens;
    const planByFinalIdx = new Map<number, InlineTokenPlan>();

    if (crossParaReplacements.length > 0) {
      const repByStart = new Map<number, CrossParaReplacement>();
      for (const rep of crossParaReplacements) {
        repByStart.set(rep.startTokIdx, rep);
      }

      const nextTokens: MdToken[] = [];
      const pushParagraphWithInline = (text: string, map: [number, number] | null) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        const pOpen = new state.Token('paragraph_open', 'p', 1);
        pOpen.block = true;
        pOpen.map = map;
        const inlineTok = new state.Token('inline', '', 0);
        inlineTok.content = trimmed;
        inlineTok.map = map;
        inlineTok.children = [];
        const pClose = new state.Token('paragraph_close', 'p', -1);
        pClose.block = true;
        nextTokens.push(pOpen, inlineTok, pClose);
      };

      let i = 0;
      while (i < tokens.length) {
        const rep = repByStart.get(i);
        if (rep) {
          if (rep.prefix.trim().length > 0) {
            pushParagraphWithInline(rep.prefix, rep.map);
          }
          if (rep.match.kind === 'card') {
            const cardTok = new state.Token('flops_code_card', '', 0);
            cardTok.block = true;
            cardTok.map = rep.map;
            cardTok.meta = { ref: rep.match.ref };
            nextTokens.push(cardTok);
          } else {
            const pOpen = new state.Token('paragraph_open', 'p', 1);
            pOpen.block = true;
            pOpen.map = rep.map;
            const refTok = new state.Token('flops_code_ref', '', 0);
            refTok.block = false;
            refTok.meta = {
              payload: {
                status: 'valid',
                ref: rep.match.ref,
              } satisfies InlineCodeRefPayload,
            };
            const pClose = new state.Token('paragraph_close', 'p', -1);
            pClose.block = true;
            nextTokens.push(pOpen, refTok, pClose);
          }
          if (rep.suffix.trim().length > 0) {
            pushParagraphWithInline(rep.suffix, rep.map);
          }
          i = rep.endTokIdx + 1;
          continue;
        }
        const tok = tokens[i];
        const newIdx = nextTokens.length;
        nextTokens.push(tok);
        const sup = suppressedByToken.get(i);
        const ver = verifiedInlineByToken.get(i);
        if (sup || ver) {
          planByFinalIdx.set(newIdx, {
            suppressed: sup ?? [],
            verifiedPaired: ver ?? new Map(),
          });
        }
        i += 1;
      }

      state.tokens = nextTokens;
      finalTokens = nextTokens;
    } else {
      for (const ti of inlineTokenIndices) {
        const sup = suppressedByToken.get(ti);
        const ver = verifiedInlineByToken.get(ti);
        if (sup || ver) {
          planByFinalIdx.set(ti, {
            suppressed: sup ?? [],
            verifiedPaired: ver ?? new Map(),
          });
        }
      }
    }

    // 执行 Markdown-It 原生 inline 解析（与 rules_core/inline 等价，仅在对应 token 期间透传精确 plan）
    for (let i = 0; i < finalTokens.length; i += 1) {
      const tok = finalTokens[i];
      if (tok.type === 'inline') {
        const plan = planByFinalIdx.get(i) ?? null;
        const prevPlan = state.env.__flopsRefActivePlan;
        state.env.__flopsRefActivePlan = plan;
        try {
          state.md.inline.parse(tok.content, state.md, state.env, tok.children || (tok.children = []));
        } finally {
          state.env.__flopsRefActivePlan = prevPlan;
        }
      }
    }
  });

  // 2. Inline rule (before 'text'): 整段抑制区间 O(1) 原样输出不可点击原子纯文本
  m.inline.ruler.before('text', 'flops_ref_suppress', (state, silent) => {
    const plan = getInlinePlan(state);
    if (!plan || plan.suppressed.length === 0) return false;

    let idx = state.__flopsRefSuppressIdx ?? 0;
    const ranges = plan.suppressed;
    while (idx < ranges.length && ranges[idx].end <= state.pos) {
      idx += 1;
    }
    state.__flopsRefSuppressIdx = idx;

    if (idx >= ranges.length) return false;
    const active = ranges[idx];
    if (state.pos < active.start || state.pos >= active.end) return false;

    const end = Math.min(active.end, state.posMax);
    if (!silent) {
      const tok = state.push('flops_raw_text', '', 0);
      tok.block = false;
      tok.content = state.src.slice(state.pos, end);
    }
    state.pos = end;
    return true;
  });

  // 3. Inline rule (after 'backticks'): 合法同段成对卡片、合法自闭合 `<flops_ref .../>` 与严格 `[[ref:...]]`
  m.inline.ruler.after('backticks', 'flops_ref_inline', (state, silent) => {
    const pos = state.pos;
    const posMax = state.posMax;
    const ch = state.src.charCodeAt(pos);
    const plan = getInlinePlan(state);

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

      // 1) 若命中 core 阶段已验证无歧义的同段成对卡片/引用 → 直接发射
      const verifiedPaired = plan?.verifiedPaired.get(pos);
      if (verifiedPaired && verifiedPaired.end <= posMax) {
        if (!silent) {
          if (verifiedPaired.kind === 'card') {
            const tok = state.push('flops_code_card', '', 0);
            tok.block = true;
            tok.meta = { ref: verifiedPaired.ref };
          } else {
            const tok = state.push('flops_code_ref', '', 0);
            tok.block = false;
            tok.meta = {
              payload: {
                status: 'valid',
                ref: verifiedPaired.ref,
              } satisfies InlineCodeRefPayload,
            };
          }
        }
        state.pos = verifiedPaired.end;
        return true;
      }

      // 2) 严格扫描开始标签（唯一属性 + 合法 XML 实体）
      const openScan = scanStrictOpeningFlopsRefTag(state.src, pos, posMax);
      if (openScan === null) {
        // 残缺/重复属性/非法实体/未闭合标签：逐字符原样保真（保留 `__init__`、`&amp;`、直引号）
        const rawEnd = scanMalformedLiteralEnd(state.src, pos, posMax, '<flops_ref'.length);
        return emitLiteralRaw(state.src.slice(pos, rawEnd));
      }

      if (openScan.isSelfClosing) {
        const attrs = openScan.attrs;
        const kind = (attrs.kind || '').trim();
        const validated =
          kind === 'local_file_lines' && !openScan.hasBegin
            ? validateLocalFileLinesRef({
                kind: 'local_file_lines',
                deviceId: attrs.device_id || attrs.executor_id,
                path: attrs.path,
                lineStart: attrs.line_start,
                lineEnd: attrs.line_end,
                title: attrs.title || String(attrs.mention || '').replace(/^@/, ''),
                display: 'inline',
                excerpt: null,
              })
            : null;

        if (!validated) {
          return emitLiteralRaw(state.src.slice(pos, openScan.openEnd + 1));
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
        state.pos = openScan.openEnd + 1;
        return true;
      }

      // 未通过整消息配对验证的成对开标签兜底（正常情况下已在 core 阶段写入 suppressedRanges）
      return emitLiteralRaw(state.src.slice(pos, openScan.openEnd + 1));
    }

    // Branch B: 孤立 `</flops_ref>` 闭标签 → 原子纯文本保真
    if (ch === 0x3c /* '<' */ && state.src.startsWith('</flops_ref>', pos)) {
      return emitLiteralRaw('</flops_ref>');
    }

    // Branch C: `[[ref:...`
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
          return emitLiteralRaw(state.src.slice(pos, closeIdx + 2));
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

      const rawEnd = scanMalformedLiteralEnd(state.src, pos, posMax, '[[ref:'.length);
      return emitLiteralRaw(state.src.slice(pos, rawEnd));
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
