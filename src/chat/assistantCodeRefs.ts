/**
 * Assistant Markdown 本地代码行引用解析、校验与轻量高亮工具。
 *
 * 与服务端（backend/agent/conversation_system/message_normalize.py）及
 * Web/Desktop（flops-chat-ui/AssistantMarkdownWithRefs.jsx + MarkdownContent.jsx + CodeClipCard.jsx）
 * 保持同一协议语义：
 *  - 持久化/模型直出 `<flops_ref kind="local_file_lines" ... display="inline"/>`（inline pill）
 *  - 持久化卡片 `<flops_ref kind="local_file_lines" ... display="card">excerpt</flops_ref>`（代码片段卡片）
 *  - 历史成对块 `<flops_ref kind="local_file_lines" ... begin>excerpt</flops_ref>`（降级为 inline pill，丢弃旧正文）
 *  - 流式未展开标记 `[[ref:path:start[-end]:device[:card|inline]]]`（渲染为 inline pill）
 *  - Markdown 代码块（``` / ~~~ 围栏、4 空格顶层缩进代码块）与行内代码（`...`）内字面绝不误解析
 *  - 未知 kind、非法设备/路径/行号安全降级为不可点展示，绝不假装成功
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

export type DegradedCodeRefReason = 'unknown_kind' | 'invalid_ref';

export type InlineCodeRefPayload =
  | { status: 'valid'; ref: LocalFileLinesRef }
  | { status: 'degraded'; label: string; reason: DegradedCodeRefReason; kind?: string };

export type AssistantMarkdownSegment =
  | { type: 'md'; text: string }
  | { type: 'card'; ref: LocalFileLinesRef };

export type CodeRefErrorReason =
  | 'executor-offline'
  | 'not-accessible'
  | 'not-found'
  | 'unsupported-kind'
  | 'unauthenticated'
  | 'open-failed';

export type HighlightTokenKind = 'plain' | 'com' | 'str' | 'num' | 'kw';

export type HighlightToken = {
  kind: HighlightTokenKind;
  text: string;
};

export const CODE_REF_HREF_PREFIX = '#flopsref:';

const MAX_PATH_LENGTH = 4096;
const MAX_DEVICE_ID_LENGTH = 128;
const MAX_LINE_NUMBER = 10_000_000;
function hasControlChar(s: string): boolean {
  for (let idx = 0; idx < s.length; idx += 1) {
    const code = s.charCodeAt(idx);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const DEVICE_ID_RE = /^[A-Za-z0-9._:@-]+$/;
const POSITIVE_INT_RE = /^\d+$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const UNC_ABS_RE = /^\\\\[^\\/\s]+\\[^\\/\s]+/;

/** 服务端 local_read_file 附加的导航尾注，与 backend message_normalize._REF_CARD_READ_NAV_TAIL_RE 一致。 */
const REF_READ_NAV_TAIL_RE = /\n\n\[本次到第 \d+ 行[\s\S]*$/;

export function stripLocalReadNavTail(content: string): string {
  return String(content ?? '').replace(REF_READ_NAV_TAIL_RE, '');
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
export function formatCodeRefLabel(ref: Pick<LocalFileLinesRef, 'path' | 'lineStart' | 'lineEnd' | 'title'>): string {
  const name = codeRefBasename(ref.path) || ref.path;
  const range = formatCodeRefRange(ref.lineStart, ref.lineEnd);
  return name ? `${name}:${range}` : ref.title || 'code';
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

  // 必须包含文件名（不能是纯根目录 `/` 或 `C:\`）
  if (!codeRefBasename(p)) return false;
  if (isWinAbs && /^[A-Za-z]:[\\/]+$/.test(p)) return false;

  // 禁止 `..` 路径穿越段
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

  const rawExcerpt = typeof input.excerpt === 'string' && input.excerpt.length > 0 ? input.excerpt : null;
  const display: CodeRefDisplayMode = input.display === 'card' && rawExcerpt !== null ? 'card' : 'inline';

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

    attrs[name] = decodeXmlAttrValue(attrStr.slice(valStart, closeIdx));
    i = closeIdx + 1;
    // 属性值后若紧跟非空白字符，视为非法语法
    if (i < len && !/\s/.test(attrStr[i])) return null;
  }
  return attrs;
}

/**
 * 解析 `[[ref:...]]` 内文（流式未展开标记），路径允许含冒号（Windows 盘符），与服务端 `_parse_ref_marker_body` 同口径。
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
  const rest = s.slice(0, iDev);

  const iRng = rest.lastIndexOf(':');
  if (iRng <= 0) return null;
  const rng = rest.slice(iRng + 1).trim();
  const path = rest.slice(0, iRng).trim();

  const mm = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(rng);
  if (!mm) return null;

  return validateLocalFileLinesRef({
    kind: 'local_file_lines',
    deviceId,
    path,
    lineStart: mm[1],
    lineEnd: mm[2] ?? mm[1],
    display: 'inline',
  });
}

/** RFC 3986 严格编码：必须编码 `(` `)` 等字符，避免路径含括号时破坏 CommonMark `[x](href)` 语法。 */
export function encodeInlineCodeRefHref(payload: InlineCodeRefPayload): string {
  const encoded = encodeURIComponent(JSON.stringify(payload)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${CODE_REF_HREF_PREFIX}${encoded}`;
}

/** 解码 `#flopsref:` 链接；非本协议或数据损坏返回 null。 */
export function parseInlineCodeRefHref(href: unknown): InlineCodeRefPayload | null {
  if (typeof href !== 'string' || !href.startsWith(CODE_REF_HREF_PREFIX)) return null;
  try {
    const raw = JSON.parse(decodeURIComponent(href.slice(CODE_REF_HREF_PREFIX.length))) as unknown;
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    if (obj.status === 'valid' && obj.ref && typeof obj.ref === 'object') {
      const validated = validateLocalFileLinesRef(obj.ref as Record<string, unknown>);
      if (!validated) return null;
      return { status: 'valid', ref: validated };
    }
    if (
      obj.status === 'degraded' &&
      typeof obj.label === 'string' &&
      obj.label.trim().length > 0 &&
      (obj.reason === 'unknown_kind' || obj.reason === 'invalid_ref')
    ) {
      return {
        status: 'degraded',
        label: obj.label.trim(),
        reason: obj.reason,
        kind: typeof obj.kind === 'string' ? obj.kind : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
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
  return base ? `${base}（引用无效）` : '无效代码引用';
}

type TagMatch = {
  endIndex: number;
  attrs: Record<string, string>;
  excerpt: string | null;
};

/**
 * 尝试从 `src[start]`（已确认以 `<flops_ref` 开头）扫描一个完整标签：
 *  - 自闭合：`<flops_ref .../>` 或 `<flops_ref ... />`
 *  - 成对：`<flops_ref ...>...</flops_ref>`
 * 语法不完整（流式半截标签）或属性非法返回 null，绝不跨过后续 `<flops_ref` 吞并正文。
 */
function tryScanFlopsRefTag(src: string, start: number): TagMatch | null {
  const tagNameEnd = start + '<flops_ref'.length;
  if (tagNameEnd >= src.length) return null;
  const nextCh = src[tagNameEnd];
  if (!/\s/.test(nextCh) && nextCh !== '/' && nextCh !== '>') return null;

  // 扫描开始标签结束 `>`，支持引号内的字符，但拒绝未闭合引号内外的非法 `<`
  let i = tagNameEnd;
  let inQuote: '"' | "'" | null = null;
  let openTagClose = -1;
  while (i < src.length) {
    const ch = src[i];
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      } else if (ch === '\n' && src.startsWith('<flops_ref', i + 1)) {
        return null;
      }
    } else {
      if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '<') {
        // 开始标签内出现未转义 `<`，说明前一个标签未闭合（如流式截断或坏语法），放弃以免吞掉下一个标签
        return null;
      } else if (ch === '>') {
        openTagClose = i;
        break;
      }
    }
    i += 1;
  }

  if (openTagClose === -1 || inQuote !== null) return null;

  const isSelfClosing = src[openTagClose - 1] === '/';
  const attrEnd = isSelfClosing ? openTagClose - 1 : openTagClose;
  const attrStr = src.slice(tagNameEnd, attrEnd);
  const attrs = parseFlopsRefAttributes(attrStr);
  if (attrs === null) return null;

  if (isSelfClosing) {
    return {
      endIndex: openTagClose + 1,
      attrs,
      excerpt: null,
    };
  }

  // 成对标签：找闭合 `</flops_ref>`，但不允许跨过另一个未闭合 `<flops_ref`（避免坏标签吞半篇正文）
  const closeToken = '</flops_ref>';
  const closeIdx = src.indexOf(closeToken, openTagClose + 1);
  if (closeIdx === -1) return null;
  const excerpt = src.slice(openTagClose + 1, closeIdx);
  return {
    endIndex: closeIdx + closeToken.length,
    attrs,
    excerpt,
  };
}

/** 尝试从 `src[start]`（已确认以 `[[ref:` 开头）扫描完整 `[[ref:...]]` 标记（不含换行）。 */
function tryScanRefMarker(src: string, start: number): { endIndex: number; body: string } | null {
  const bodyStart = start + '[[ref:'.length;
  const closeIdx = src.indexOf(']]', bodyStart);
  if (closeIdx === -1) return null;
  const body = src.slice(bodyStart, closeIdx);
  if (body.includes('\n') || body.includes('[[ref:')) return null;
  return { endIndex: closeIdx + 2, body };
}

/**
 * 扫描并转换 assistant Markdown 文本：
 *  - 跳过围栏代码块（```` ``` ```` / `~~~`）、顶层 4 空格缩进代码块、以及行内代码（`` `...` ``）
 *  - 将合法 `inline` 引用与安全降级引用替换为 `[ref](#flopsref:...)` 保持句内自然混排
 *  - 将合法 `card` 引用（带非空 excerpt）拆分为独立的 `{ type: 'card', ref }` 块级段
 *  - 保持流式不完整标签、非法 `[[ref:...]]` 与普通 Markdown 原样不崩
 */
export function parseAssistantMarkdownRefs(source: string): AssistantMarkdownSegment[] {
  const src = typeof source === 'string' ? source : String(source ?? '');
  if (!src) return [];
  if (src.indexOf('<flops_ref') === -1 && src.indexOf('[[ref:') === -1) {
    return [{ type: 'md', text: src }];
  }

  const segments: AssistantMarkdownSegment[] = [];
  let mdBuf = '';
  const flushMd = () => {
    if (mdBuf.length > 0) {
      segments.push({ type: 'md', text: mdBuf });
      mdBuf = '';
    }
  };

  let i = 0;
  const len = src.length;
  let atLineStart = true;
  let prevLineBlank = true;
  let inIndentedCode = false;

  while (i < len) {
    // 1. 行首检测：围栏代码块 / 顶层 4 空格缩进代码块
    if (atLineStart) {
      // 检查是否为空行
      let lineEnd = src.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = len;
      const line = src.slice(i, lineEnd);
      const isBlank = /^[ \t]*$/.test(line);

      if (isBlank) {
        const endWithNl = lineEnd < len ? lineEnd + 1 : lineEnd;
        mdBuf += src.slice(i, endWithNl);
        i = endWithNl;
        prevLineBlank = true;
        atLineStart = true;
        continue;
      }

      // 围栏代码块（支持顶层 0~3 空格，以及引用块 `> ` / 列表缩进内的围栏代码块）
      const fenceMatch = /^((?: {0,3}> ?)* {0,7})(`{3,}|~{3,})/.exec(line);
      if (fenceMatch && !inIndentedCode && !(prevLineBlank && /^ {4,}/.test(line) && !fenceMatch[1].includes('>'))) {
        const fencePrefix = fenceMatch[1];
        const fenceChar = fenceMatch[2][0];
        const fenceLen = fenceMatch[2].length;
        // CommonMark: backtick fence info string cannot contain backticks
        const info = line.slice(fenceMatch[0].length);
        if (!(fenceChar === '`' && info.includes('`'))) {
          // 跳过整个围栏代码块直到闭合围栏或 EOF（流式未闭合代码块同样原样保留）
          let cur = lineEnd < len ? lineEnd + 1 : len;
          const hasQuote = fencePrefix.includes('>');
          const closeFenceRe = hasQuote
            ? new RegExp(`^(?: {0,3}> ?)*[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`)
            : new RegExp(`^ {0,7}${fenceChar}{${fenceLen},}[ \\t]*$`);
          while (cur < len) {
            let nextNl = src.indexOf('\n', cur);
            if (nextNl === -1) nextNl = len;
            const curLine = src.slice(cur, nextNl);
            cur = nextNl < len ? nextNl + 1 : len;
            if (closeFenceRe.test(curLine)) break;
          }
          mdBuf += src.slice(i, cur);
          i = cur;
          prevLineBlank = false;
          atLineStart = true;
          continue;
        }
      }

      // 顶层缩进代码块：前一行是空行（或文首）或已在缩进代码块中，且本行以 4 空格或 Tab 开头
      const isIndented = /^(?: {4}|\t)/.test(line);
      if (isIndented && (prevLineBlank || inIndentedCode)) {
        inIndentedCode = true;
        const endWithNl = lineEnd < len ? lineEnd + 1 : lineEnd;
        mdBuf += src.slice(i, endWithNl);
        i = endWithNl;
        prevLineBlank = false;
        atLineStart = true;
        continue;
      }

      inIndentedCode = false;
      prevLineBlank = false;
      atLineStart = false;
    }

    const ch = src[i];

    // 换行重置行首状态
    if (ch === '\n') {
      mdBuf += ch;
      i += 1;
      atLineStart = true;
      continue;
    }

    // 2. 反斜杠转义（如 `\<flops_ref` 或 `\`）
    if (ch === '\\' && i + 1 < len) {
      mdBuf += src.slice(i, i + 2);
      i += 2;
      continue;
    }

    // 3. 行内代码 span（`` `...` `` / ```` ``...`` ````）
    if (ch === '`') {
      let tickEnd = i;
      while (tickEnd < len && src[tickEnd] === '`') tickEnd += 1;
      const tickCount = tickEnd - i;
      // 寻找等长闭合反引号（不跨段落空行）
      let scan = tickEnd;
      let closePos = -1;
      while (scan < len) {
        if (src[scan] === '\n' && scan + 1 < len && src[scan + 1] === '\n') break;
        if (src[scan] === '`') {
          let runEnd = scan;
          while (runEnd < len && src[runEnd] === '`') runEnd += 1;
          if (runEnd - scan === tickCount) {
            closePos = runEnd;
            break;
          }
          scan = runEnd;
          continue;
        }
        scan += 1;
      }
      if (closePos !== -1) {
        mdBuf += src.slice(i, closePos);
        i = closePos;
        continue;
      }
      // 未闭合反引号：原样消耗这一串反引号
      mdBuf += src.slice(i, tickEnd);
      i = tickEnd;
      continue;
    }

    // 4. `<flops_ref .../>` 或 `<flops_ref ...>...</flops_ref>`
    if (ch === '<' && src.startsWith('<flops_ref', i)) {
      const match = tryScanFlopsRefTag(src, i);
      if (match) {
        const { attrs, excerpt, endIndex } = match;
        const kind = (attrs.kind || '').trim();
        if (kind !== 'local_file_lines') {
          const payload: InlineCodeRefPayload = {
            status: 'degraded',
            reason: 'unknown_kind',
            kind: kind || undefined,
            label: makeDegradedLabel(attrs, 'unknown_kind'),
          };
          mdBuf += `[ref](${encodeInlineCodeRefHref(payload)})`;
          i = endIndex;
          continue;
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
          const payload: InlineCodeRefPayload = {
            status: 'degraded',
            reason: 'invalid_ref',
            kind: 'local_file_lines',
            label: makeDegradedLabel(attrs, 'invalid_ref'),
          };
          mdBuf += `[ref](${encodeInlineCodeRefHref(payload)})`;
          i = endIndex;
          continue;
        }

        if (validated.display === 'card' && validated.excerpt) {
          flushMd();
          segments.push({ type: 'card', ref: validated });
          i = endIndex;
          continue;
        }

        const payload: InlineCodeRefPayload = {
          status: 'valid',
          ref: { ...validated, display: 'inline', excerpt: null },
        };
        mdBuf += `[ref](${encodeInlineCodeRefHref(payload)})`;
        i = endIndex;
        continue;
      }
    }

    // 5. 流式未展开 `[[ref:path:start[-end]:device[:card|inline]]]`
    if (ch === '[' && src.startsWith('[[ref:', i)) {
      const marker = tryScanRefMarker(src, i);
      if (marker) {
        const validated = parseRefMarkerBody(marker.body);
        if (validated) {
          const payload: InlineCodeRefPayload = {
            status: 'valid',
            ref: { ...validated, display: 'inline', excerpt: null },
          };
          mdBuf += `[ref](${encodeInlineCodeRefHref(payload)})`;
          i = marker.endIndex;
          continue;
        }
      }
    }

    mdBuf += ch;
    i += 1;
  }

  flushMd();
  return segments;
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

/** 极简防御式单行高亮分词（与 Web CodeClipCard.jsx 同口径），任意异常退化为纯文本。 */
export function tokenizeCodeLine(line: string, ext: string): HighlightToken[] {
  if (!line) return [{ kind: 'plain', text: '' }];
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
      return `无法查看「${name}」：该路径不是可按代码行查看的文本文件`;
    case 'unauthenticated':
      return `无法读取「${name}」：当前未登录，请先登录后重试`;
    default:
      return `读取「${name}」失败，请稍后重试`;
  }
}
