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

function makeJsonResponse(body: Record<string, unknown>, status = 200): Response {
  const text = JSON.stringify(body);
  const headers = new Headers({ 'content-type': 'application/json' });
  const res = {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Internal Server Error',
    headers,
    json: async () => JSON.parse(text),
    text: async () => text,
    clone: () => makeJsonResponse(body, status),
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

    let detailCall = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      capturedRequests.push({
        url,
        headers: (init?.headers as Record<string, string>) ?? {},
      });
      if (url.includes(`/bg_tasks/${TASK_ID}`)) {
        detailCall += 1;
        if (detailCall === 2) {
          return makeJsonResponse(
            { ok: false, detail: `crash in ${sensitiveCwd} reading ${sensitiveLogPath}` },
            500,
          );
        }
        return makeJsonResponse({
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
        });
      }
      if (url.includes('/bg_tasks')) {
        return makeJsonResponse({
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
        });
      }
      return makeJsonResponse({
        devices: [{ device_id: DEVICE_ID, device_name: 'Private Mac', online: true }],
      });
    }) as unknown as typeof fetch;

    await getLocalExecutorDevices(SESSION);
    await getLocalExecutorBgTasks(SESSION, DEVICE_ID, { runningOnly: true });
    await getLocalExecutorBgTaskDetail(SESSION, DEVICE_ID, TASK_ID, { tailBytes: 4096 });
    await expect(
      getLocalExecutorBgTaskDetail(SESSION, DEVICE_ID, TASK_ID, { tailBytes: 4096 }),
    ).rejects.toThrow('获取任务详情失败: 500');

    // 1) 实际发出请求未受脱敏影响：URL、参数与真实归因头 X-Flops-Device-Id 均原样发送
    expect(capturedRequests.map((r) => r.url)).toEqual([
      `${PRIVATE_ORIGIN}/api/local_executor/devices`,
      `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks?running_only=true`,
      `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks/${TASK_ID}?tail_bytes=4096`,
      `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks/${TASK_ID}?tail_bytes=4096`,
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

    // 2) 保留诊断信息（脱敏 URL、状态码、脱敏占位符）
    expect(inAppDump).toContain('GET <server>/api/local_executor/devices');
    expect(inAppDump).toContain('GET <server>/api/local_executor/<redacted>/bg_tasks');
    expect(inAppDump).toContain('GET <server>/api/local_executor/<redacted>/bg_tasks/<redacted>');
    expect(inAppDump).toContain('200 OK');
    expect(inAppDump).toContain('500 Internal Server Error');
    expect(inAppDump).toContain('[不打印正文]');
    expect(inAppDump).toContain('<redacted>');

    // 3) console 与内存日志绝不泄露真实归因头值、服务地址/host、设备/任务 ID、参数或正文
    for (const secret of [
      ATTRIBUTION_ID,
      PRIVATE_ORIGIN,
      PRIVATE_HOST,
      'flops-private.internal',
      DEVICE_ID,
      TASK_ID,
      'running_only=true',
      'tail_bytes=4096',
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

  test('仅对启用 redactUrl 的敏感 API 脱敏，普通 API 保留既有日志行为', async () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    global.fetch = jest.fn(async () => {
      throw new Error('normal-api-failure-detail');
    }) as unknown as typeof fetch;

    await expect(
      fetchWithDebugLog(`${PRIVATE_ORIGIN}/api/health`, { method: 'GET' }),
    ).rejects.toThrow('normal-api-failure-detail');

    const combined = [
      ...getHttpDebugLogLines(),
      ...consoleLogSpy.mock.calls.flat().map(String),
      ...consoleWarnSpy.mock.calls.flat().map(String),
    ].join('\n');

    expect(combined).toContain(`${PRIVATE_ORIGIN}/api/health`);
    expect(combined).toContain('normal-api-failure-detail');
  });
});
