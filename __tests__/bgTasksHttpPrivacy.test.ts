/**
 * 后台任务列表/详情 API 网络调试日志隐私保护测试（覆盖 __DEV__=true + 真实 deviceAttribution）：
 * - 真实经过 withDeviceAttribution 与 fetchWithDebugLog（均不 mock）；
 * - 实际发往 global.fetch 的 URL、查询参数与真实归因头 X-Flops-Device-Id 原样发出；
 * - 仅对启用 redactUrl 的敏感后台任务 API：
 *   - 正常 200、500 错误、网络异常（含单独携带裸 host / tail_bytes / 任意底层错误原文）全部路径，
 *     console 与内存日志均不泄露归因头值 X-Flops-Device-Id、服务地址/host、设备/任务 ID、查询参数、
 *     任意底层异常原文、正文/路径/token，同时保留错误类型/状态码与固定脱敏诊断说明；
 * - 普通非 redactUrl 接口保持既有日志行为不受误伤。
 */
import {
  BgTasksApiError,
  getLocalExecutorBgTaskDetail,
  getLocalExecutorBgTasks,
  getLocalExecutorDevices,
} from '../src/api';
import { registerDeviceApiOrigin } from '../src/utils/deviceAttribution';
import {
  clearHttpDebugLog,
  fetchWithDebugLog,
  getHttpDebugLogLines,
} from '../src/utils/httpDebugLog';

jest.mock('react-native-argon2', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../src/utils/clientInstanceId', () => ({
  getBeaconDeviceId: jest.fn().mockResolvedValue('beacon-device-attr-778899'),
}));

const PRIVATE_HOST = 'flops-private.internal:8443';
const PRIVATE_ORIGIN = `https://${PRIVATE_HOST}`;
const DEVICE_ID = 'dev-macbook-9981';
const TASK_ID = 'task-secret-4422';
const ATTRIBUTION_ID = 'beacon-device-attr-778899';

const SESSION = {
  user_id: 'u-priv',
  server_base_url: `${PRIVATE_ORIGIN}/`,
  access_token: 'secret-token-xyz',
};

function makeJsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const text = JSON.stringify(body);
  const headers = new Headers({
    'content-type': 'application/json',
    ...(extraHeaders ?? {}),
  });
  const res = {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Internal Server Error',
    headers,
    json: async () => JSON.parse(text),
    text: async () => text,
    clone: () => makeJsonResponse(body, status, extraHeaders),
  };
  return res as unknown as Response;
}

describe('Background tasks HTTP debug log privacy with real deviceAttribution (__DEV__=true)', () => {
  const origFetch = global.fetch;

  beforeAll(() => {
    registerDeviceApiOrigin(PRIVATE_ORIGIN);
  });

  beforeEach(() => {
    clearHttpDebugLog();
  });

  afterEach(() => {
    global.fetch = origFetch;
    jest.restoreAllMocks();
  });

  test('正常 200 与 500 响应：真实发出 X-Flops-Device-Id 与完整 URL，console 与内存日志均脱敏归因头/URL/正文', async () => {
    expect(__DEV__).toBe(true);
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const capturedRequests: Array<{ url: string; headers: Record<string, string> }> = [];

    const sensitiveCmd = 'cat /Users/steven/private_keys/secret.pem && deploy';
    const sensitiveCwd = '/Users/steven/ConfidentialRepo/prod';
    const sensitiveLogPath = '/var/tmp/flops_secret_task.log';
    const sensitiveLogTail = 'SECRET_API_KEY=sk-live-9876543210\nbuild ok';
    const cookieSecret = 'sid-cookie-secret-9988';

    const buildEchoResponseHeaders = (url: string): Record<string, string> => ({
      'content-type': `application/json; charset=utf-8; profile="${PRIVATE_ORIGIN}/schema"`,
      'content-length': '512',
      'content-location': url,
      location: `${PRIVATE_ORIGIN}/redirect/${DEVICE_ID}?task=${TASK_ID}`,
      link: `<${url}>; rel="canonical"`,
      'x-request-url': url,
      'x-flops-device-id': ATTRIBUTION_ID,
      'set-cookie': `session=${cookieSecret}`,
    });

    let detailCall = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      capturedRequests.push({
        url,
        headers: (init?.headers as Record<string, string>) ?? {},
      });
      const echoHeaders = buildEchoResponseHeaders(url);
      if (url.includes(`/bg_tasks/${TASK_ID}`)) {
        detailCall += 1;
        if (detailCall === 2) {
          return makeJsonResponse(
            { ok: false, detail: `crash in ${sensitiveCwd} reading ${sensitiveLogPath}` },
            500,
            echoHeaders,
          );
        }
        return makeJsonResponse(
          {
            ok: true,
            device_id: DEVICE_ID,
            device_name: 'Private Mac',
            online: true,
            log_tail_supported: true,
            task: {
              task_id: TASK_ID,
              command: sensitiveCmd,
              cwd: sensitiveCwd,
              log_path: sensitiveLogPath,
              log_tail: sensitiveLogTail,
              status: 'running',
            },
          },
          200,
          echoHeaders,
        );
      }
      if (url.includes('/bg_tasks')) {
        return makeJsonResponse(
          {
            ok: true,
            device_id: DEVICE_ID,
            device_name: 'Private Mac',
            online: true,
            tasks: [
              {
                task_id: TASK_ID,
                command: sensitiveCmd,
                cwd: sensitiveCwd,
                log_path: sensitiveLogPath,
                status: 'running',
              },
            ],
          },
          200,
          echoHeaders,
        );
      }
      return makeJsonResponse(
        {
          devices: [{ device_id: DEVICE_ID, device_name: 'Private Mac', online: true }],
        },
        200,
        echoHeaders,
      );
    }) as unknown as typeof fetch;

    const devicesRes = await getLocalExecutorDevices(SESSION);
    const listRes = await getLocalExecutorBgTasks(SESSION, DEVICE_ID, { runningOnly: true });
    const detailRes = await getLocalExecutorBgTaskDetail(SESSION, DEVICE_ID, TASK_ID, {
      tailBytes: 4096,
    });
    await expect(
      getLocalExecutorBgTaskDetail(SESSION, DEVICE_ID, TASK_ID, { tailBytes: 4096 }),
    ).rejects.toThrow('获取任务详情失败: 500');

    // 直接验证 fetchWithDebugLog(redactUrl: true) 返回给调用方的真实 Response 与响应头不受日志过滤影响
    const rawDetailUrl = `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks/${TASK_ID}?tail_bytes=2048`;
    const rawRes = await fetchWithDebugLog(
      rawDetailUrl,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${SESSION.access_token}`,
          Referer: rawDetailUrl,
        },
      },
      { redactUrl: true, omitResponseBody: true },
    );
    expect(rawRes.headers.get('content-location')).toBe(rawDetailUrl);
    expect(rawRes.headers.get('x-request-url')).toBe(rawDetailUrl);
    const lastReqHeaders = capturedRequests[capturedRequests.length - 1]?.headers ?? {};
    const refererKey = Object.keys(lastReqHeaders).find((k) => k.toLowerCase() === 'referer');
    expect(refererKey).toBeDefined();
    expect(lastReqHeaders[refererKey!]).toBe(rawDetailUrl);

    // 真实解析后的业务返回值完好无损
    expect(devicesRes.devices[0]?.device_id).toBe(DEVICE_ID);
    const listTasks = (listRes as { tasks?: Array<{ task_id?: string }> }).tasks ?? [];
    expect(listTasks[0]?.task_id).toBe(TASK_ID);
    const detailTask = (detailRes as { task?: { log_tail?: string } }).task;
    expect(detailTask?.log_tail).toBe(sensitiveLogTail);

    // 1) 实际发出请求未受脱敏影响：URL、参数与真实归因头 X-Flops-Device-Id 均原样发送
    expect(capturedRequests.map((r) => r.url)).toEqual([
      `${PRIVATE_ORIGIN}/api/local_executor/devices`,
      `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks?running_only=true`,
      `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks/${TASK_ID}?tail_bytes=4096`,
      `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks/${TASK_ID}?tail_bytes=4096`,
      rawDetailUrl,
    ]);
    for (const req of capturedRequests) {
      const deviceHeaderKey = Object.keys(req.headers).find(
        (k) => k.toLowerCase() === 'x-flops-device-id',
      );
      expect(deviceHeaderKey).toBeDefined();
      expect(req.headers[deviceHeaderKey!]).toBe(ATTRIBUTION_ID);
    }

    const inAppDump = getHttpDebugLogLines().join('\n');
    const consoleDump = [
      ...consoleLogSpy.mock.calls.flat(),
      ...consoleWarnSpy.mock.calls.flat(),
    ]
      .map(String)
      .join('\n');
    const combined = `${inAppDump}\n${consoleDump}`;

    // 2) 保留诊断信息（脱敏 URL、状态码、极简安全白名单响应头、脱敏占位符）
    expect(inAppDump).toContain('GET <server>/api/local_executor/devices');
    expect(inAppDump).toContain('GET <server>/api/local_executor/<redacted>/bg_tasks');
    expect(inAppDump).toContain('GET <server>/api/local_executor/<redacted>/bg_tasks/<redacted>');
    expect(inAppDump).toContain('200 OK');
    expect(inAppDump).toContain('500 Internal Server Error');
    expect(inAppDump).toContain('[不打印正文]');
    expect(inAppDump).toContain('<redacted>');
    expect(inAppDump).toContain('application/json; charset=utf-8');
    expect(inAppDump).toContain('"content-length":"512"');
    expect(inAppDump).toContain('"_redacted_headers"');

    // 3) console 与内存日志绝不泄露任何非白名单响应头（含 Content-Location/Location/Link/X-Request-Url/Set-Cookie）、
    //    真实归因头值、服务地址/host、设备/任务 ID、参数或正文
    for (const secret of [
      ATTRIBUTION_ID,
      PRIVATE_ORIGIN,
      PRIVATE_HOST,
      'flops-private.internal',
      DEVICE_ID,
      TASK_ID,
      'running_only=true',
      'tail_bytes=4096',
      'tail_bytes=2048',
      'content-location',
      'x-request-url',
      'set-cookie',
      cookieSecret,
      'rel="canonical"',
      'profile=',
      sensitiveCmd,
      sensitiveCwd,
      sensitiveLogPath,
      sensitiveLogTail,
      'sk-live-9876543210',
      'Private Mac',
      'secret-token-xyz',
    ]) {
      expect(combined).not.toContain(secret);
    }
  });

  test('网络异常 catch 路径：即使异常原文单独携带裸 host、tail_bytes 或自定义敏感文本，也不输出底层原文', async () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    global.fetch = jest.fn(async () => {
      const err = new TypeError(
        `connect ETIMEDOUT flops-private.internal tail_bytes=8192 peer=${ATTRIBUTION_ID} raw_hint=leak_me`,
      );
      throw err;
    }) as unknown as typeof fetch;

    await expect(
      getLocalExecutorBgTaskDetail(SESSION, DEVICE_ID, TASK_ID, { tailBytes: 8192 }),
    ).rejects.toThrow();

    const combined = [
      ...getHttpDebugLogLines(),
      ...consoleLogSpy.mock.calls.flat().map(String),
      ...consoleWarnSpy.mock.calls.flat().map(String),
    ].join('\n');

    // 保留错误类型 + 固定脱敏说明
    expect(combined).toContain('GET <server>/api/local_executor/<redacted>/bg_tasks/<redacted>');
    expect(combined).toContain('TypeError: [网络异常，错误详情已脱敏]');

    for (const secret of [
      ATTRIBUTION_ID,
      PRIVATE_HOST,
      'flops-private.internal',
      'tail_bytes=8192',
      'ETIMEDOUT',
      'leak_me',
      DEVICE_ID,
      TASK_ID,
    ]) {
      expect(combined).not.toContain(secret);
    }
  });

  test('仅对启用 redactUrl 的敏感 API 脱敏，普通 API 保留既有日志与响应头行为', async () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const healthUrl = `${PRIVATE_ORIGIN}/api/health`;
    const healthLocation = `${PRIVATE_ORIGIN}/api/health?v=1`;

    let call = 0;
    global.fetch = jest.fn(async () => {
      call += 1;
      if (call === 1) {
        return makeJsonResponse({ status: 'ok', region: 'cn-east' }, 200, {
          'content-location': healthLocation,
          'x-custom-trace': 'trace-normal-123',
        });
      }
      throw new Error('normal-api-failure-detail');
    }) as unknown as typeof fetch;

    const okRes = await fetchWithDebugLog(healthUrl, {
      method: 'GET',
      headers: { Authorization: 'Bearer normal-token-keep-masked' },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-location')).toBe(healthLocation);
    expect(await okRes.json()).toEqual({ status: 'ok', region: 'cn-east' });

    await expect(
      fetchWithDebugLog(healthUrl, { method: 'GET' }),
    ).rejects.toThrow('normal-api-failure-detail');

    const combined = [
      ...getHttpDebugLogLines(),
      ...consoleLogSpy.mock.calls.flat().map(String),
      ...consoleWarnSpy.mock.calls.flat().map(String),
    ].join('\n');

    expect(combined).toContain(healthUrl);
    expect(combined).toContain(healthLocation);
    expect(combined).toContain('trace-normal-123');
    expect(combined).toContain('"region":"cn-east"');
    expect(combined).toContain('normal-api-failure-detail');
    expect(combined).toContain('Bearer ***');
    expect(combined).not.toContain('normal-token-keep-masked');
  });

  test('BgTasksApiError 精确区分 404(device not found vs route not found)/401/403，且调试日志保持零泄露', async () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const responses = [
      makeJsonResponse({ detail: 'device not found' }, 404),
      makeJsonResponse({ detail: 'Not Found' }, 404),
      makeJsonResponse({ detail: 'Authorization header or SSO cookie is required' }, 401),
      makeJsonResponse({ detail: 'forbidden' }, 403),
    ];
    let idx = 0;
    global.fetch = jest.fn(async () => responses[idx++]) as unknown as typeof fetch;

    const errDev404 = await getLocalExecutorBgTasks(SESSION, DEVICE_ID).catch((e) => e);
    expect(errDev404).toBeInstanceOf(BgTasksApiError);
    expect((errDev404 as BgTasksApiError).code).toBe('device_not_found');
    expect((errDev404 as BgTasksApiError).status).toBe(404);

    const errRoute404 = await getLocalExecutorBgTaskDetail(SESSION, DEVICE_ID, TASK_ID).catch((e) => e);
    expect(errRoute404).toBeInstanceOf(BgTasksApiError);
    expect((errRoute404 as BgTasksApiError).code).toBe('route_not_found');
    expect((errRoute404 as BgTasksApiError).status).toBe(404);

    const err401 = await getLocalExecutorDevices(SESSION).catch((e) => e);
    expect(err401).toBeInstanceOf(BgTasksApiError);
    expect((err401 as BgTasksApiError).code).toBe('unauthorized');

    const err403 = await getLocalExecutorBgTasks(SESSION, DEVICE_ID).catch((e) => e);
    expect(err403).toBeInstanceOf(BgTasksApiError);
    expect((err403 as BgTasksApiError).code).toBe('forbidden');

    const combined = [
      ...getHttpDebugLogLines(),
      ...consoleLogSpy.mock.calls.flat().map(String),
      ...consoleWarnSpy.mock.calls.flat().map(String),
    ].join('\n');
    for (const secret of [ATTRIBUTION_ID, PRIVATE_HOST, DEVICE_ID, TASK_ID, 'secret-token-xyz']) {
      expect(combined).not.toContain(secret);
    }
  });
});
