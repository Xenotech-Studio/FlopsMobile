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
  if (out.Authorization) out.Authorization = 'Bearer ***';
  if (out.authorization) out.authorization = 'Bearer ***';
  return out;
}

/** 打日志时对请求体做脱敏（如 password） */
function sanitizeBodyForLog(body: string): string {
  return body.replace(/"(password|(?:[a-z_]*k_conv|k_agent)_wire)"\s*:\s*"[^"]*"/gi, '"$1":"***"');
}

function logLine(level: 'log' | 'warn', ...args: unknown[]) {
  (level === 'warn' ? console.warn : console.log)(...args);
}

function logRequest(method: string, url: string, headers: Record<string, string>, body: string | null) {
  const h = truncate(JSON.stringify(maskSecretHeaders(headers), null, 0), MAX_HEADERS_LOG);
  const b = body == null ? '(无)' : truncate(sanitizeBodyForLog(body), MAX_BODY_LOG);
  const lines = [`${TAG} >>> ${method} ${url}`, `${TAG}     Request Headers: ${h}`, `${TAG}     Request Body: ${b}`];
  lines.forEach((l) => { logLine('log', l); pushInAppLog(l); });
}

function logResponse(
  status: number,
  statusText: string,
  headers: Record<string, string>,
  body: string | null,
  level: 'log' | 'warn' = 'log'
) {
  const h = truncate(JSON.stringify(maskSecretHeaders(headers), null, 0), MAX_HEADERS_LOG);
  const b = body == null ? '(无)' : truncate(body, MAX_BODY_LOG);
  const lines = [`${TAG} <<< ${status} ${statusText}`, `${TAG}     Response Headers: ${h}`, `${TAG}     Response Body: ${b}`];
  lines.forEach((l) => { logLine(level, l); pushInAppLog(l); });
}

/** 可选：将预期内的 4xx 按普通 log 输出；omitResponseBody / omitRequestBody 避免调试日志泄露代码正文或敏感路径 */
export type FetchDebugOptions = {
  log4xxAsInfo?: boolean;
  omitResponseBody?: boolean;
  omitRequestBody?: boolean;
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
  const initWithHeaders = withCompatHeaders(await withDeviceAttribution(input, init));
  const reqHeaders = headersToObject(initWithHeaders.headers as Headers | Record<string, string> | undefined);
  let reqBody: string | null = null;
  if (initWithHeaders.body != null) {
    if (typeof initWithHeaders.body === 'string') reqBody = initWithHeaders.body;
    else if (typeof (initWithHeaders.body as { toString?: () => string }).toString === 'function') reqBody = (initWithHeaders.body as { toString: () => string }).toString();
    else reqBody = '[非字符串 body]';
  }

  if (ENABLE_HTTP_DEBUG) {
    logRequest(method, url, reqHeaders, options?.omitRequestBody ? '[不打印请求体]' : reqBody);
  }

  try {
    const res = await (fetch as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>)(input, initWithHeaders);
    await maybeHandle426(res);
    const resHeaders = headersToObject(res.headers);
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const isExpected4xx = options?.log4xxAsInfo && res.status >= 400 && res.status < 500;
    const responseLevel: 'log' | 'warn' = res.ok || isExpected4xx ? 'log' : 'warn';

    if (ENABLE_HTTP_DEBUG) {
      if (
        options?.omitResponseBody ||
        /\/refs\/resolve(?:\?|$)/.test(url) ||
        /\/local_executor\/[^/]+\/bg_tasks(?:\/|\?|$)/.test(url)
      ) {
        logResponse(res.status, res.statusText, resHeaders, '[不打印正文]', responseLevel);
      } else if (contentType.includes('event-stream') || contentType.includes('stream')) {
        logResponse(res.status, res.statusText, resHeaders, '[streaming，不打印 body]', responseLevel);
      } else {
        try {
          const clone = res.clone();
          const text = await clone.text();
          logResponse(res.status, res.statusText, resHeaders, text, responseLevel);
        } catch (e) {
          logResponse(res.status, res.statusText, resHeaders, `(读取 body 失败: ${e})`, responseLevel);
        }
      }
    }

    return res;
  } catch (err) {
    if (ENABLE_HTTP_DEBUG) {
      const msg = err instanceof Error ? err.message : String(err);
      const name = err instanceof Error ? err.name : 'Error';
      const lines = [`${TAG} <<< 请求未得到响应（网络/超时等）`, `${TAG}     ${name}: ${msg}`];
      lines.forEach((l) => { logLine('warn', l); pushInAppLog(l); });
    }
    throw err;
  }
}
