/**
 * HTTP 请求调试日志：封装 fetch 并打印完整请求/响应（可配置、可截断）。
 * 仅在 __DEV__ 时生效；可通过 ENABLE_HTTP_DEBUG 强制开启。
 *
 * 同时承担"客户端最低支持版本网关"职责：
 *  - 每个请求带 X-Client-Platform=mobile / X-Client-Version=<APP_VERSION>
 *  - 命中 426 时通过 clientCompatBus 通知顶层，弹强制升级遮罩
 */

import { APP_VERSION } from '../appVersion';
import { withDeviceAttribution } from './deviceAttribution';
import { notifyClientOutdated } from './clientCompatBus';

const TAG = '[FlopsMobile HTTP]';
const MAX_BODY_LOG = 1200;
const MAX_HEADERS_LOG = 600;
const IN_APP_LOG_MAX_LINES = 80;

const ENABLE_HTTP_DEBUG = typeof __DEV__ !== 'undefined' ? __DEV__ : true;

/** 应用内可见的日志行（不依赖 Metro），便于在设备上直接查看 */
const inAppLogLines: string[] = [];

function pushInAppLog(line: string) {
  inAppLogLines.push(line);
  if (inAppLogLines.length > IN_APP_LOG_MAX_LINES) inAppLogLines.shift();
}

/** 获取当前缓存的 HTTP 调试日志（供应用内「查看日志」使用） */
export function getHttpDebugLogLines(): string[] {
  return [...inAppLogLines];
}

/** 清空应用内日志缓存 */
export function clearHttpDebugLog(): void {
  inAppLogLines.length = 0;
}

function truncate(str: string, max: number): string {
  if (str.length <= max) return str;
  return str.slice(0, max) + ` … [截断，共 ${str.length} 字]`;
}

function headersToObject(h: Headers | Record<string, string> | undefined): Record<string, string> {
  if (!h) return {};
  if (h instanceof Headers) {
    const o: Record<string, string> = {};
    h.forEach((v, k) => { o[k] = v; });
    return o;
  }
  return { ...h };
}

function maskSecretHeaders(obj: Record<string, string>): Record<string, string> {
  const out = { ...obj };
  for (const key of Object.keys(out)) {
    if (key.toLowerCase() === 'authorization') out[key] = 'Bearer ***';
  }
  return out;
}

/** 对脱敏敏感接口的请求头仅保留极简白名单（并对敏感头做固定占位脱敏），防止自定义头/Referer 等回显敏感信息 */
const REDACTED_SAFE_REQUEST_HEADERS = new Set([
  'accept',
  'content-type',
  'x-client-platform',
  'x-client-version',
]);

function safeContentTypeForLog(raw: string): string {
  const parts = raw
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  const mediaType =
    parts[0] && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(parts[0])
      ? parts[0]
      : '<redacted>';
  const charset = parts.find((p) => /^charset=[a-z0-9._-]+$/i.test(p));
  return charset ? `${mediaType}; ${charset}` : mediaType;
}

function sanitizeRequestHeadersForRedactedLog(obj: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  let omittedCount = 0;
  for (const key of Object.keys(obj)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization') {
      out[key] = 'Bearer ***';
    } else if (lower === 'x-flops-device-id') {
      out[key] = '<redacted>';
    } else if (REDACTED_SAFE_REQUEST_HEADERS.has(lower)) {
      out[key] = lower === 'content-type' ? safeContentTypeForLog(obj[key]) : obj[key];
    } else {
      omittedCount += 1;
    }
  }
  if (omittedCount > 0) {
    out._redacted_headers = `${omittedCount} omitted`;
  }
  return out;
}

/** 对脱敏敏感接口的响应头仅保留极简安全白名单，彻底杜绝 Content-Location / Location / Link / 代理头回显 URL、ID 或参数 */
function sanitizeResponseHeadersForRedactedLog(obj: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  let omittedCount = 0;
  for (const key of Object.keys(obj)) {
    const lower = key.toLowerCase();
    const val = obj[key];
    if (lower === 'content-type') {
      out[key] = safeContentTypeForLog(val);
    } else if (lower === 'content-length') {
      out[key] = /^\d{1,16}$/.test(val.trim()) ? val.trim() : '<redacted>';
    } else if (lower === 'retry-after') {
      out[key] = /^\d{1,10}$/.test(val.trim()) ? val.trim() : '<redacted>';
    } else if (lower === 'date') {
      out[key] = /^[A-Za-z0-9,: -]{1,40}$/.test(val.trim()) ? val.trim() : '<redacted>';
    } else {
      omittedCount += 1;
    }
  }
  if (omittedCount > 0) {
    out._redacted_headers = `${omittedCount} omitted`;
  }
  return out;
}

/** 打日志时对请求体做脱敏（如 password） */
function sanitizeBodyForLog(body: string): string {
  return body.replace(/"(password|(?:[a-z_]*k_conv|k_agent)_wire)"\s*:\s*"[^"]*"/gi, '"$1":"***"');
}

function logLine(level: 'log' | 'warn', ...args: unknown[]) {
  (level === 'warn' ? console.warn : console.log)(...args);
}

function logRequest(
  method: string,
  url: string,
  headers: Record<string, string>,
  body: string | null,
  redactSensitive = false,
) {
  const safeHeaders = redactSensitive
    ? sanitizeRequestHeadersForRedactedLog(headers)
    : maskSecretHeaders(headers);
  const h = truncate(JSON.stringify(safeHeaders, null, 0), MAX_HEADERS_LOG);
  const b = body == null ? '(无)' : truncate(sanitizeBodyForLog(body), MAX_BODY_LOG);
  const lines = [`${TAG} >>> ${method} ${url}`, `${TAG}     Request Headers: ${h}`, `${TAG}     Request Body: ${b}`];
  lines.forEach((l) => { logLine('log', l); pushInAppLog(l); });
}

function safeStatusTextForLog(statusText: string): string {
  return /^[A-Za-z0-9 _-]{0,40}$/.test(statusText) ? statusText : '';
}

function logResponse(
  status: number,
  statusText: string,
  headers: Record<string, string>,
  body: string | null,
  level: 'log' | 'warn' = 'log',
  redactSensitive = false,
) {
  const safeHeaders = redactSensitive
    ? sanitizeResponseHeadersForRedactedLog(headers)
    : maskSecretHeaders(headers);
  const safeStatusText = redactSensitive ? safeStatusTextForLog(statusText) : statusText;
  const h = truncate(JSON.stringify(safeHeaders, null, 0), MAX_HEADERS_LOG);
  const b = body == null ? '(无)' : truncate(body, MAX_BODY_LOG);
  const statusLine = safeStatusText ? `${status} ${safeStatusText}` : String(status);
  const lines = [`${TAG} <<< ${statusLine}`, `${TAG}     Response Headers: ${h}`, `${TAG}     Response Body: ${b}`];
  lines.forEach((l) => { logLine(level, l); pushInAppLog(l); });
}

/** 后台任务 / 执行端相关端点（含设备 ID、任务 ID、命令/路径/日志正文），调试日志必须全路径脱敏 */
const LOCAL_EXECUTOR_BG_TASK_DETAIL_RE = /\/api\/local_executor\/([^/?#]+)\/bg_tasks\/([^/?#]+)(?:[?#].*)?$/;
const LOCAL_EXECUTOR_BG_TASKS_RE = /\/api\/local_executor\/([^/?#]+)\/bg_tasks(?:[?#].*)?$/;
const LOCAL_EXECUTOR_DEVICES_RE = /\/api\/local_executor\/devices(?:[?#].*)?$/;

function isLocalExecutorSensitiveUrl(url: string): boolean {
  return (
    LOCAL_EXECUTOR_BG_TASK_DETAIL_RE.test(url) ||
    LOCAL_EXECUTOR_BG_TASKS_RE.test(url) ||
    LOCAL_EXECUTOR_DEVICES_RE.test(url)
  );
}

/** 对敏感请求做 URL 脱敏：隐藏服务地址、设备 ID、任务 ID 与查询参数，仅保留诊断用接口形态。 */
export function sanitizeUrlForLog(
  url: string,
  forceRedact = false,
): { displayUrl: string; redacted: boolean; sensitiveFragments: string[] } {
  const fragments: string[] = [];
  const collectOriginAndQuery = (raw: string) => {
    const schemeMatch = raw.match(/^(https?:\/\/[^/?#]+)/i);
    if (schemeMatch?.[1]) fragments.push(schemeMatch[1]);
    const qIdx = raw.indexOf('?');
    if (qIdx >= 0) fragments.push(raw.slice(qIdx));
  };

  const detailMatch = url.match(LOCAL_EXECUTOR_BG_TASK_DETAIL_RE);
  if (detailMatch) {
    collectOriginAndQuery(url);
    if (detailMatch[1]) fragments.push(detailMatch[1], decodeURIComponentSafe(detailMatch[1]));
    if (detailMatch[2]) fragments.push(detailMatch[2], decodeURIComponentSafe(detailMatch[2]));
    return {
      displayUrl: '<server>/api/local_executor/<redacted>/bg_tasks/<redacted>',
      redacted: true,
      sensitiveFragments: fragments.filter(Boolean),
    };
  }

  const listMatch = url.match(LOCAL_EXECUTOR_BG_TASKS_RE);
  if (listMatch) {
    collectOriginAndQuery(url);
    if (listMatch[1]) fragments.push(listMatch[1], decodeURIComponentSafe(listMatch[1]));
    return {
      displayUrl: '<server>/api/local_executor/<redacted>/bg_tasks',
      redacted: true,
      sensitiveFragments: fragments.filter(Boolean),
    };
  }

  if (LOCAL_EXECUTOR_DEVICES_RE.test(url)) {
    collectOriginAndQuery(url);
    return {
      displayUrl: '<server>/api/local_executor/devices',
      redacted: true,
      sensitiveFragments: fragments.filter(Boolean),
    };
  }

  if (forceRedact) {
    collectOriginAndQuery(url);
    const stripped = url.replace(/^https?:\/\/[^/?#]+/i, '<server>').replace(/[?#].*$/, '');
    return {
      displayUrl: stripped || '<redacted>',
      redacted: true,
      sensitiveFragments: fragments.filter(Boolean),
    };
  }

  return { displayUrl: url, redacted: false, sensitiveFragments: [] };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function safeErrorNameForLog(err: unknown): string {
  if (err instanceof Error && typeof err.name === 'string') {
    const trimmed = err.name.trim();
    if (/^[A-Za-z0-9_$-]{1,40}$/.test(trimmed)) return trimmed;
  }
  return 'Error';
}

function redactedErrorSummaryForLog(err: unknown): string {
  const name = safeErrorNameForLog(err);
  if (name === 'AbortError') return '[请求已取消，错误详情已脱敏]';
  if (name === 'TimeoutError') return '[请求超时，错误详情已脱敏]';
  return '[网络异常，错误详情已脱敏]';
}

/** 可选：将预期内的 4xx 按普通 log 输出；omitResponseBody / omitRequestBody / redactUrl 避免调试日志泄露敏感内容或标识 */
export type FetchDebugOptions = {
  log4xxAsInfo?: boolean;
  omitResponseBody?: boolean;
  omitRequestBody?: boolean;
  redactUrl?: boolean;
};

/**
 * 带完整调试日志的 fetch：打印请求 URL/方法/头/体，以及响应状态/头/体（流式响应仅标 [streaming]）。
 * options.log4xxAsInfo：为 true 时，4xx 响应按 log 输出而非 warn，避免预期内的错误（如密码错误）在调试器里显示为报错。
 */
const MOBILE_PLATFORM = 'mobile';

function withCompatHeaders(init?: RequestInit): RequestInit {
  const next: RequestInit = { ...(init || {}) };
  const headers: Record<string, string> = {
    ...headersToObject(next.headers as Headers | Record<string, string> | undefined),
  };
  if (!('X-Client-Platform' in headers) && !('x-client-platform' in headers)) {
    headers['X-Client-Platform'] = MOBILE_PLATFORM;
  }
  if (!('X-Client-Version' in headers) && !('x-client-version' in headers)) {
    headers['X-Client-Version'] = APP_VERSION;
  }
  next.headers = headers;
  return next;
}

async function maybeHandle426(res: Response): Promise<void> {
  if (res.status !== 426) return;
  try {
    const clone = res.clone();
    const data = (await clone.json()) as {
      platform?: string;
      min_supported_version?: string;
      reported_version?: string;
      detail?: string;
    };
    notifyClientOutdated({
      platform: data?.platform || MOBILE_PLATFORM,
      min: data?.min_supported_version || '',
      reported: data?.reported_version || APP_VERSION,
      message: data?.detail || '',
    });
  } catch {
    notifyClientOutdated({ platform: MOBILE_PLATFORM, min: '', reported: APP_VERSION, message: '' });
  }
}

export async function fetchWithDebugLog(
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: FetchDebugOptions
): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method || 'GET').toUpperCase();
  const sensitiveExecutorEndpoint = isLocalExecutorSensitiveUrl(url);
  const { displayUrl, redacted: urlRedacted } = sanitizeUrlForLog(
    url,
    Boolean(options?.redactUrl),
  );
  const omitReqBody = Boolean(options?.omitRequestBody || sensitiveExecutorEndpoint);
  const omitResBody = Boolean(
    options?.omitResponseBody || sensitiveExecutorEndpoint || /\/refs\/resolve(?:\?|$)/.test(url),
  );
  const initWithHeaders = withCompatHeaders(await withDeviceAttribution(input, init));
  const reqHeaders = headersToObject(initWithHeaders.headers as Headers | Record<string, string> | undefined);
  let reqBody: string | null = null;
  if (initWithHeaders.body != null) {
    if (typeof initWithHeaders.body === 'string') reqBody = initWithHeaders.body;
    else if (typeof (initWithHeaders.body as { toString?: () => string }).toString === 'function') reqBody = (initWithHeaders.body as { toString: () => string }).toString();
    else reqBody = '[非字符串 body]';
  }

  if (ENABLE_HTTP_DEBUG) {
    logRequest(method, displayUrl, reqHeaders, omitReqBody ? '[不打印请求体]' : reqBody, urlRedacted);
  }

  try {
    const res = await (fetch as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>)(input, initWithHeaders);
    await maybeHandle426(res);
    const resHeaders = headersToObject(res.headers);
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const isExpected4xx = options?.log4xxAsInfo && res.status >= 400 && res.status < 500;
    const responseLevel: 'log' | 'warn' = res.ok || isExpected4xx ? 'log' : 'warn';

    if (ENABLE_HTTP_DEBUG) {
      if (omitResBody) {
        logResponse(res.status, res.statusText, resHeaders, '[不打印正文]', responseLevel, urlRedacted);
      } else if (contentType.includes('event-stream') || contentType.includes('stream')) {
        logResponse(res.status, res.statusText, resHeaders, '[streaming，不打印 body]', responseLevel, urlRedacted);
      } else {
        try {
          const clone = res.clone();
          const text = await clone.text();
          logResponse(res.status, res.statusText, resHeaders, text, responseLevel, urlRedacted);
        } catch (e) {
          logResponse(
            res.status,
            res.statusText,
            resHeaders,
            urlRedacted ? '[读取 body 失败，详情已脱敏]' : `(读取 body 失败: ${e})`,
            responseLevel,
            urlRedacted,
          );
        }
      }
    }

    return res;
  } catch (err) {
    if (ENABLE_HTTP_DEBUG) {
      const name = urlRedacted ? safeErrorNameForLog(err) : err instanceof Error ? err.name : 'Error';
      const msg = urlRedacted
        ? redactedErrorSummaryForLog(err)
        : err instanceof Error
          ? err.message
          : String(err);
      const lines = [`${TAG} <<< 请求未得到响应（网络/超时等）`, `${TAG}     ${name}: ${msg}`];
      lines.forEach((l) => { logLine('warn', l); pushInAppLog(l); });
    }
    throw err;
  }
}
