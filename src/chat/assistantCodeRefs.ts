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

/** 块级规则有界扫描上限，防止 O(N^2) 回扫剩余全文。 */
const MAX_OPEN_TAG_LINES = 8;
const MAX_PAIRED_BLOCK_LINES = 64;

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

/** 仅按精确单行执行端续读尾注格式剥离（供无行数元信息调用方使用）。 */
export function stripLocalReadNavTail(content: string): string {
  const s = String(content ?? '');
  const m = STRICT_EXECUTOR_NAV_TAIL_RE.exec(s);
  if (!m) return s;
  const navEnd = Number(m[1]);
  const navNextOffset = Number(m[3]);
  if (navNextOffset !== navEnd + 1) return s;
  return s.slice(0, m.index);
}

export function hasLocalReadNavTail(content: string): boolean {
  const s = String(content ?? '');
  const m = STRICT_EXECUTOR_NAV_TAIL_RE.exec(s);
  if (!m) return false;
  return Number(m[3]) === Number(m[1]) + 1;
}

export type ParsedLocalReadPayload = {
  strippedContent: string;
  hasNavTail: boolean;
  lines: string[];
  actualStartLine: number;
  returnedLinesKnown: boolean;
  /**
   * 为 true 表示 `truncated === true` 且未带执行端续读尾注（即 `end >= len(head_lines)`）：
   * 此时返回的最后一行处于 `max_bytes` 原始字节截断边界，不能假定其为完整行。
   */
  hitByteCutBoundary: boolean;
  /** 若处于字节截断边界且至少返回了 1 行，则该行号为可能不完整的半行。 */
  truncatedBoundaryLineNo: number | null;
};

/**
 * 严格按执行端 `runtime_service.py::read_workspace_text` 真实语义还原行数组与截断边界：
 *  - 执行端使用 `"\n".join(lines[start:end])`，仅当 `end < len(lines)` 时在末尾追加精确格式
 *    `\n\n[本次到第 {end} 行；全文共 {total_lines} 行，用 offset={end + 1} 继续读。]`；
 *  - 当 `returned_lines` 存在时，真实正文恒含 `returned_lines` 行，带真实尾注时 `content.split('\n').length`
 *    恒等于 `returned_lines + 2`，且尾注里的 `end` / `total_lines` / `offset` 与返回字段严格一致；
 *    因此文件正文即使出现以 `[本次到第 ` 开头甚至同字面的行，也绝不会被误删；
 *  - 单空行返回 `content=""` 且 `returned_lines=1`，末尾空行返回 `content="a\n"` 且 `returned_lines=2`，原样保留；
 *  - 缺 `returned_lines` 字段时退化为仅按精确单行尾注格式判定（无法 100% 区分同字面正文行，属无字段兼容限制）。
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
): ParsedLocalReadPayload {
  const rawContent = String(res.content ?? '');
  const actualStartLine =
    typeof res.startLine === 'number' && Number.isInteger(res.startLine) && res.startLine >= 1
      ? res.startLine
      : requestedOffset;

  const returnedLinesKnown =
    typeof res.returnedLines === 'number' &&
    Number.isInteger(res.returnedLines) &&
    res.returnedLines >= 0;

  const totalLinesKnown =
    typeof res.totalLines === 'number' && Number.isInteger(res.totalLines) && res.totalLines >= 0
      ? res.totalLines
      : null;

  const normalizedRaw = rawContent.replace(/\r\n/g, '\n');
  const navMatch = STRICT_EXECUTOR_NAV_TAIL_RE.exec(normalizedRaw);

  let hasNavTail = false;
  if (navMatch) {
    const navEnd = Number(navMatch[1]);
    const navTotal = Number(navMatch[2]);
    const navNextOffset = Number(navMatch[3]);
    const numsSelfConsistent =
      navNextOffset === navEnd + 1 &&
      (totalLinesKnown === null || navTotal === totalLinesKnown);

    if (numsSelfConsistent) {
      if (returnedLinesKnown) {
        // 有 returned_lines 时以真实行数 + 尾注数值双重校验，100% 区分正文与真实续读尾注
        const expectedEnd = actualStartLine + res.returnedLines! - 1;
        const rawLineCount = normalizedRaw.split('\n').length;
        if (
          res.returnedLines! > 0 &&
          navEnd === expectedEnd &&
          rawLineCount === res.returnedLines! + 2
        ) {
          hasNavTail = true;
        }
      } else {
        hasNavTail = true;
      }
    }
  }

  const strippedContent = hasNavTail && navMatch ? normalizedRaw.slice(0, navMatch.index) : normalizedRaw;

  let lines: string[];
  if (returnedLinesKnown) {
    if (res.returnedLines === 0) {
      lines = [];
    } else {
      const split = strippedContent.split('\n');
      if (split.length === res.returnedLines! + 1 && split[split.length - 1] === '') {
        split.pop();
      }
      lines = split;
    }
  } else {
    lines = strippedContent.length > 0 ? strippedContent.replace(/\n$/, '').split('\n') : [];
  }

  const hitByteCutBoundary = Boolean(res.truncated && !hasNavTail);
  const truncatedBoundaryLineNo =
    hitByteCutBoundary && lines.length > 0 ? actualStartLine + lines.length - 1 : null;

  return {
    strippedContent,
    hasNavTail,
    lines,
    actualStartLine,
    returnedLinesKnown,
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

function extractPartialHintLabel(fragment: string): string {
  const titleMatch = /\btitle\s*=\s*"([^"\n\r]+)"/.exec(fragment);
  if (titleMatch) {
    const t = decodeXmlAttrValue(titleMatch[1]).trim();
    if (t && !hasControlChar(t)) return `${t}（引用未完成）`;
  }
  const pathMatch = /\bpath\s*=\s*"([^"\n\r]+)"/.exec(fragment);
  if (pathMatch) {
    const name = codeRefBasename(decodeXmlAttrValue(pathMatch[1]).trim());
    if (name && !hasControlChar(name)) return `${name}（引用未完成）`;
  }
  return '代码引用（未完成）';
}

type OpenTagScan =
  | {
      status: 'complete';
      openEnd: number; // index of '>'
      isSelfClosing: boolean;
      attrStr: string;
    }
  | {
      status: 'incomplete';
      /** 应消耗的破损片段止点（绝不跨过换行或后续 `<flops_ref`）。 */
      stopPos: number;
    };

function hasFlopsRefNameBoundary(src: string, pos: number, posMax: number): boolean {
  const after = pos + '<flops_ref'.length;
  if (after >= posMax) return true;
  const ch = src[after];
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/' || ch === '>';
}

/**
 * 当 `<flops_ref ...` 在遇到 `<` / `[[ref:` / 换行时发现属性引号未闭合或语法断裂，
 * 计算最小消费止点：仅消费前缀已闭合的合法 `name="val"` 对 + 首个破损属性的非空白前缀，
 * 绝不把同一行后续的普通正文或下一个合法 `<flops_ref` / `[[ref:` 吞进破损标签。
 */
function computeBrokenOpeningTagStopPos(
  src: string,
  start: number,
  hardLimit: number,
): number {
  const tagNameEnd = start + '<flops_ref'.length;
  let i = tagNameEnd;

  while (i < hardLimit) {
    const wsStart = i;
    while (i < hardLimit && (src[i] === ' ' || src[i] === '\t')) i += 1;
    if (i >= hardLimit) return wsStart;
    if (src[i] === '<' || src[i] === '\n' || src[i] === '\r') return wsStart;
    if (src.startsWith('[[ref:', i)) return wsStart;

    const nameStart = i;
    while (i < hardLimit && /[A-Za-z0-9_-]/.test(src[i])) i += 1;
    const name = src.slice(nameStart, i);
    if (!name || !/^[A-Za-z_][\w-]*$/.test(name)) {
      return wsStart > tagNameEnd ? wsStart : Math.min(hardLimit, tagNameEnd);
    }

    let j = i;
    while (j < hardLimit && (src[j] === ' ' || src[j] === '\t')) j += 1;
    if (j >= hardLimit || src[j] !== '=') {
      if (name === 'begin') {
        i = j;
        continue;
      }
      return i;
    }

    j += 1; // skip '='
    while (j < hardLimit && (src[j] === ' ' || src[j] === '\t')) j += 1;
    if (j >= hardLimit) return j;

    const quote = src[j];
    if (quote !== '"' && quote !== "'") {
      // 无引号值：最多消费到下一个空白或硬边界
      while (
        j < hardLimit &&
        src[j] !== ' ' &&
        src[j] !== '\t' &&
        src[j] !== '<' &&
        src[j] !== '\n' &&
        src[j] !== '\r' &&
        !src.startsWith('[[ref:', j)
      ) {
        j += 1;
      }
      return j;
    }

    // 扫描闭合引号（合法属性值允许含 `[[ref:`，但绝不允许未转义 `<` 或换行）
    let k = j + 1;
    let foundClose = -1;
    while (k < hardLimit) {
      const ch = src[k];
      if (ch === quote) {
        foundClose = k;
        break;
      }
      if (ch === '<' || ch === '\n' || ch === '\r') {
        break;
      }
      k += 1;
    }

    if (foundClose === -1) {
      // 未闭合属性引号：仅消费该破损属性的首个非空白 token（如 `path="/a/b.py`），保留后面的普通正文与合法引用
      let tokEnd = j + 1;
      while (
        tokEnd < hardLimit &&
        src[tokEnd] !== ' ' &&
        src[tokEnd] !== '\t' &&
        src[tokEnd] !== '<' &&
        src[tokEnd] !== '\n' &&
        src[tokEnd] !== '\r' &&
        !src.startsWith('[[ref:', tokEnd)
      ) {
        tokEnd += 1;
      }
      return tokEnd;
    }

    // 闭合引号后若紧跟非空白且非 `/`/`>`，说明是错配引号（例如正文里的引号误闭合了未闭合属性）
    const afterClose = foundClose + 1;
    if (
      afterClose < hardLimit &&
      src[afterClose] !== ' ' &&
      src[afterClose] !== '\t' &&
      src[afterClose] !== '/' &&
      src[afterClose] !== '>' &&
      src[afterClose] !== '\n' &&
      src[afterClose] !== '\r'
    ) {
      let tokEnd = j + 1;
      while (
        tokEnd < foundClose &&
        src[tokEnd] !== ' ' &&
        src[tokEnd] !== '\t'
      ) {
        tokEnd += 1;
      }
      return tokEnd;
    }

    i = afterClose;
  }

  return Math.max(tagNameEnd, hardLimit);
}

/**
 * 扫描从 `src[start]`（已确认以 `<flops_ref` 开头）到 `>` 的开始标签。
 *
 * 两阶段策略：
 *  1. 先按真实 XML 引号闭合规则尝试完整扫描：仅禁止属性值内出现未转义 `<`、`\n`、`\r`
 *     （对齐服务端 `_flops_ref_attr_escape`，合法 `path` / `title` 允许包含字面 `[[ref:`！）。
 *     只要所有属性引号规范闭合、遇到 `>` 且 `parseFlopsRefAttributes(attrStr) !== null`，即视为合法完整开始标签。
 *  2. 仅当第一阶段未闭合或属性语法损坏时，才按破损标签止损（`computeBrokenOpeningTagStopPos`），
 *     在 `<`、`[[ref:`、换行或首个破损属性词尾及时止损，不吞同一行后续正文与下一个合法引用。
 */
function scanOpeningFlopsRefTag(src: string, start: number, posMax: number): OpenTagScan {
  const tagNameEnd = start + '<flops_ref'.length;
  let i = tagNameEnd;
  let inQuote: '"' | "'" | null = null;
  let openQuoteStart = -1;
  let firstBreakBoundary = -1;

  while (i < posMax) {
    const ch = src[i];
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
        openQuoteStart = -1;
      } else if (ch === '\n' || ch === '\r' || ch === '<') {
        firstBreakBoundary = i;
        break;
      }
    } else {
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        openQuoteStart = i;
      } else if (ch === '<' || src.startsWith('[[ref:', i)) {
        firstBreakBoundary = i;
        break;
      } else if (ch === '>') {
        const isSelfClosing = i > tagNameEnd && src[i - 1] === '/';
        const attrEnd = isSelfClosing ? i - 1 : i;
        const attrStr = src.slice(tagNameEnd, attrEnd);
        if (parseFlopsRefAttributes(attrStr) !== null) {
          return {
            status: 'complete',
            openEnd: i,
            isSelfClosing,
            attrStr,
          };
        }
        // 碰到 `>` 但属性语法非法（例如未闭合引号被正文引号错配闭合）：退回破损止损
        if (attrStr.includes('<') || attrStr.includes('[[ref:')) {
          return {
            status: 'incomplete',
            stopPos: computeBrokenOpeningTagStopPos(src, start, i),
          };
        }
        return {
          status: 'complete',
          openEnd: i,
          isSelfClosing,
          attrStr,
        };
      }
    }
    i += 1;
  }

  if (firstBreakBoundary !== -1) {
    return {
      status: 'incomplete',
      stopPos: computeBrokenOpeningTagStopPos(src, start, firstBreakBoundary),
    };
  }

  // 抵达 posMax 仍未闭合：仅当存在未闭合引号且该未闭合引号内部藏有同行 `[[ref:` 时才提前止损，
  // 避免误伤前面已规范闭合的合法属性（如 title="[[ref:demo]]/a.py:1-2"）后的流式尾片。
  const firstNl = src.indexOf('\n', tagNameEnd);
  const lineLimit = firstNl !== -1 && firstNl < posMax ? firstNl : posMax;
  if (inQuote !== null && openQuoteStart !== -1) {
    const markerAhead = src.indexOf('[[ref:', openQuoteStart + 1);
    if (markerAhead !== -1 && markerAhead < lineLimit) {
      return {
        status: 'incomplete',
        stopPos: computeBrokenOpeningTagStopPos(src, start, markerAhead),
      };
    }
  }
  if (firstNl !== -1 && firstNl < posMax) {
    return {
      status: 'incomplete',
      stopPos: computeBrokenOpeningTagStopPos(src, start, firstNl),
    };
  }
  return { status: 'incomplete', stopPos: posMax };
}

/**
 * 判断候选摘录区间内是否藏有另一个结构合法的 `<flops_ref ...>` / `<flops_ref .../>` 开始标签。
 * 若有，说明前一个 `<flops_ref ...>` 实际未闭合，绝不能跨过它去匹配后一个标签的 `</flops_ref>`；
 * 同时放行源码中仅作为字符串字面量出现的 `"<flops_ref"`（无合法属性+`>`）。
 */
function hasNestedValidOpeningTag(src: string, from: number, beforeCloseIdx: number): boolean {
  let cursor = from;
  while (cursor < beforeCloseIdx) {
    const nextIdx = src.indexOf('<flops_ref', cursor);
    if (nextIdx === -1 || nextIdx >= beforeCloseIdx) return false;
    if (hasFlopsRefNameBoundary(src, nextIdx, beforeCloseIdx)) {
      const scan = scanOpeningFlopsRefTag(src, nextIdx, beforeCloseIdx);
      if (scan.status === 'complete') {
        const attrs = parseFlopsRefAttributes(scan.attrStr);
        if (attrs && Object.keys(attrs).length > 0) {
          return true;
        }
      }
    }
    cursor = nextIdx + '<flops_ref'.length;
  }
  return false;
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
  openSearchedFrom: number;
  openSearchedUpTo: number;
  openIdx: number;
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
      openSearchedFrom: Number.POSITIVE_INFINITY,
      openSearchedUpTo: -1,
      openIdx: -1,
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

/** 单调游标查找下一个 `</flops_ref>`：同一段内多枚未闭合成对标签 + 段尾一闭标签时总扫描严格 O(N)。 */
function findCachedCloseTag(state: MdInlineState, from: number): number {
  const cache = getInlineCursor(state);
  if (from >= cache.closeSearchedFrom && (cache.closeIdx === -1 || from <= cache.closeIdx)) {
    return cache.closeIdx;
  }
  cache.closeSearchedFrom = from;
  cache.closeIdx = state.src.indexOf('</flops_ref>', from);
  return cache.closeIdx;
}

/** 单调游标查找 `[from, beforeCloseIdx)` 内首个结构合法的 `<flops_ref ...>` 开始标签，保证总扫描 O(N)。 */
function findCachedNextValidOpeningTag(
  state: MdInlineState,
  from: number,
  beforeCloseIdx: number,
): number {
  const cache = getInlineCursor(state);
  if (
    cache.openIdx !== -1 &&
    from >= cache.openSearchedFrom &&
    from <= cache.openIdx &&
    cache.openIdx < beforeCloseIdx
  ) {
    return cache.openIdx;
  }
  if (
    cache.openIdx === -1 &&
    from >= cache.openSearchedFrom &&
    beforeCloseIdx <= cache.openSearchedUpTo
  ) {
    return -1;
  }

  let cursor =
    cache.openIdx === -1 &&
    from >= cache.openSearchedFrom &&
    cache.openSearchedUpTo > from
      ? cache.openSearchedUpTo
      : from;

  let found = -1;
  while (cursor < beforeCloseIdx) {
    const nextIdx = state.src.indexOf('<flops_ref', cursor);
    if (nextIdx === -1 || nextIdx >= beforeCloseIdx) break;
    if (hasFlopsRefNameBoundary(state.src, nextIdx, beforeCloseIdx)) {
      const scan = scanOpeningFlopsRefTag(state.src, nextIdx, beforeCloseIdx);
      if (scan.status === 'complete') {
        const attrs = parseFlopsRefAttributes(scan.attrStr);
        if (attrs && Object.keys(attrs).length > 0) {
          found = nextIdx;
          break;
        }
      }
    }
    cursor = nextIdx + '<flops_ref'.length;
  }

  cache.openSearchedFrom = from;
  cache.openSearchedUpTo = beforeCloseIdx;
  cache.openIdx = found;
  return found;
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

/**
 * 原生 Markdown-It 插件：
 *  1. block rule（位于 `html_block` 之前、`fence`/`code` 之后）：
 *     处理行首起止的成对 `<flops_ref ...>...</flops_ref>`（支持多行/空行摘录卡片及 Web 旧成对 `begin` 标签），
 *     天然遵守围栏代码块、嵌套列表、blockquote 隐式闭合与 CRLF 规范化。
 *  2. inline rule（位于 `backticks` 之后、`emphasis` 之前）：
 *     处理句内自闭合 `<flops_ref .../>`、单段成对 `<flops_ref ...>...</flops_ref>`、
 *     严格服务端同口径 `[[ref:...]]` 与流式未闭合尾片，避免 `typographer` 弯引号与 `__init__` 粗体污染。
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

      // 第一步：仅扫描开始标签（最多跨 MAX_OPEN_TAG_LINES 行），自闭合 `<flops_ref .../>` O(1) 立刻退回 inline rule
      const openLimitLine = Math.min(endLine, startLine + MAX_OPEN_TAG_LINES);
      let openBuf = '';
      let openScan: OpenTagScan | null = null;
      let openEndLine = startLine;

      for (let ln = startLine; ln < openLimitLine; ln += 1) {
        const text = getLineSlice(ln);
        if (ln > startLine) {
          if (text.trim().length === 0) return false;
          openBuf += '\n';
        }
        openBuf += text;
        const candidate = scanOpeningFlopsRefTag(openBuf, 0, openBuf.length);
        if (candidate.status === 'complete') {
          openScan = candidate;
          openEndLine = ln;
          break;
        }
        // 已经遇到显式断裂（未到本行末尾），无需继续向后拼行
        if (candidate.stopPos < openBuf.length) {
          return false;
        }
      }

      if (!openScan || openScan.status !== 'complete' || openScan.isSelfClosing) {
        return false;
      }

      // 第二步：仅在确认为成对开始标签后，逐行有界向后寻找 `</flops_ref>`（上限 MAX_PAIRED_BLOCK_LINES 行）
      const closeToken = '</flops_ref>';
      const scanEndLimit = Math.min(endLine, openEndLine + MAX_PAIRED_BLOCK_LINES);
      const openLineAfterTag = openBuf.slice(openScan.openEnd + 1);
      const excerptParts: string[] = [];
      let closeLine = -1;
      let trailingText = '';

      // 先查开始标签闭合所在行的剩余片段
      const sameLineCloseIdx = openLineAfterTag.indexOf(closeToken);
      if (sameLineCloseIdx !== -1) {
        const beforeClose = openLineAfterTag.slice(0, sameLineCloseIdx);
        if (hasNestedValidOpeningTag(beforeClose, 0, beforeClose.length)) {
          return false;
        }
        excerptParts.push(beforeClose);
        closeLine = openEndLine;
        trailingText = openLineAfterTag.slice(sameLineCloseIdx + closeToken.length);
      } else {
        if (hasNestedValidOpeningTag(openLineAfterTag, 0, openLineAfterTag.length)) {
          return false;
        }
        excerptParts.push(openLineAfterTag);

        for (let ln = openEndLine + 1; ln < scanEndLimit; ln += 1) {
          const lineText = getLineSlice(ln);
          const idx = lineText.indexOf(closeToken);
          if (idx !== -1) {
            const beforeClose = lineText.slice(0, idx);
            if (hasNestedValidOpeningTag(beforeClose, 0, beforeClose.length)) {
              return false;
            }
            excerptParts.push(beforeClose);
            closeLine = ln;
            trailingText = lineText.slice(idx + closeToken.length);
            break;
          }
          if (hasNestedValidOpeningTag(lineText, 0, lineText.length)) {
            return false;
          }
          excerptParts.push(lineText);
        }
      }

      if (closeLine === -1) return false;

      // 单行成对且同行后有正文 → 交给 inline rule 保持句内自然混排
      if (closeLine === startLine && trailingText.trim().length > 0) {
        return false;
      }

      if (silent) return true;

      const attrs = parseFlopsRefAttributes(openScan.attrStr);
      const excerpt = excerptParts.join('\n');
      const evaluated = evaluateFlopsRefTag(attrs, excerpt);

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

  // 2. Inline rule: inline <flops_ref .../>, single-paragraph paired tags, [[ref:...]], and streaming tails
  m.inline.ruler.after('backticks', 'flops_ref_inline', (state, silent) => {
    const pos = state.pos;
    const posMax = state.posMax;
    const ch = state.src.charCodeAt(pos);

    // Branch A: `<flops_ref...`
    if (ch === 0x3c /* '<' */ && state.src.startsWith('<flops_ref', pos)) {
      if (!hasFlopsRefNameBoundary(state.src, pos, posMax)) return false;

      const openScan = scanOpeningFlopsRefTag(state.src, pos, posMax);
      if (openScan.status === 'incomplete') {
        if (!silent) {
          const fragment = state.src.slice(pos, openScan.stopPos);
          const tok = state.push('flops_code_ref', '', 0);
          tok.block = false;
          tok.meta = {
            payload: {
              status: 'degraded',
              reason: 'incomplete_tag',
              label: extractPartialHintLabel(fragment),
            } satisfies InlineCodeRefPayload,
          };
        }
        state.pos = openScan.stopPos;
        return true;
      }

      if (openScan.isSelfClosing) {
        if (!silent) {
          const attrs = parseFlopsRefAttributes(openScan.attrStr);
          const evaluated = evaluateFlopsRefTag(attrs, null);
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

      // Paired opening tag `<flops_ref ...>` within inline paragraph（单调游标严格 O(N)，抗多枚未闭合+段尾一闭对抗输入）
      const closeToken = '</flops_ref>';
      const closeIdx = findCachedCloseTag(state, openScan.openEnd + 1);
      const hasValidMatch =
        closeIdx !== -1 &&
        closeIdx + closeToken.length <= posMax &&
        findCachedNextValidOpeningTag(state, openScan.openEnd + 1, closeIdx) === -1;

      if (!hasValidMatch) {
        // 未闭合开始标签：仅降级该开始标签本身，绝不吞掉后续普通正文或后续合法 card
        if (!silent) {
          const attrs = parseFlopsRefAttributes(openScan.attrStr);
          const label = attrs
            ? makeDegradedLabel(attrs, 'incomplete_tag')
            : extractPartialHintLabel(state.src.slice(pos, openScan.openEnd + 1));
          const tok = state.push('flops_code_ref', '', 0);
          tok.block = false;
          tok.meta = {
            payload: {
              status: 'degraded',
              reason: 'incomplete_tag',
              label,
            } satisfies InlineCodeRefPayload,
          };
        }
        state.pos = openScan.openEnd + 1;
        return true;
      }

      const attrs = parseFlopsRefAttributes(openScan.attrStr);
      const excerpt = state.src.slice(openScan.openEnd + 1, closeIdx);
      const evaluated = evaluateFlopsRefTag(attrs, excerpt);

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
          return false;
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

      // 流式未闭合 `[[ref:...` 尾片（位于当前段末尾且无换行）→ 安全降级为不可点占位
      const isTrailingFragment =
        (nextNl === -1 || nextNl >= posMax) && (nextMarker === -1 || nextMarker >= posMax);
      if (isTrailingFragment) {
        if (!silent) {
          const tok = state.push('flops_code_ref', '', 0);
          tok.block = false;
          tok.meta = {
            payload: {
              status: 'degraded',
              reason: 'incomplete_tag',
              label: '代码引用（未完成）',
            } satisfies InlineCodeRefPayload,
          };
        }
        state.pos = posMax;
        return true;
      }

      return false;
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
