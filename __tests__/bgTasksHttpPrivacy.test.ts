/**
 * 后台任务列表/详情 API 网络调试日志隐私保护测试（覆盖 __DEV__=true）：
 * - 真实经过 fetchWithDebugLog（不 mock httpDebugLog），同时核查 console 与内存日志缓存；
 * - 实际发往 global.fetch 的 URL 必须原样保留（服务地址、deviceId、taskId、查询参数不变）；
 * - 全部日志路径（正常请求、非 2xx 响应、网络抛错 catch）均不得泄露服务地址、设备 ID、任务 ID、
 *   查询参数、认证 token、命令文本、路径（cwd/log_path）或日志尾部（log_tail），同时保留接口诊断形态。
 */
import {
  getLocalExecutorBgTaskDetail,
  getLocalExecutorBgTasks,
  getLocalExecutorDevices,
} from '../src/api';
import {
  clearHttpDebugLog,
  getHttpDebugLogLines,
} from '../src/utils/httpDebugLog';

jest.mock('react-native-argon2', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../src/utils/deviceAttribution', () => ({
  withDeviceAttribution: async (_input: unknown, init?: RequestInit) => init ?? {},
}));

const PRIVATE_ORIGIN = 'https://flops-private.internal:8443';
const DEVICE_ID = 'dev-macbook-9981';
const TASK_ID = 'task-secret-4422';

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

describe('Background tasks HTTP debug log privacy (__DEV__=true)', () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    clearHttpDebugLog();
  });

  afterEach(() => {
    global.fetch = origFetch;
    jest.restoreAllMocks();
  });

  test('正常响应与 500 响应：实际 fetch URL 不变，console 与内存日志均脱敏 URL 与正文且保留诊断信息', async () => {
    expect(__DEV__).toBe(true);
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchedUrls: string[] = [];

    const sensitiveCmd = 'cat /Users/steven/private_keys/secret.pem && deploy';
    const sensitiveCwd = '/Users/steven/ConfidentialRepo/prod';
    const sensitiveLogPath = '/var/tmp/flops_secret_task.log';
    const sensitiveLogTail = 'SECRET_API_KEY=sk-live-9876543210\nbuild ok';

    let detailCall = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input);
      fetchedUrls.push(url);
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

    const devices = await getLocalExecutorDevices(SESSION);
    expect(devices.devices).toHaveLength(1);

    const list = await getLocalExecutorBgTasks(SESSION, DEVICE_ID, { runningOnly: true });
    expect((list as { ok?: boolean }).ok).toBe(true);

    const detail = await getLocalExecutorBgTaskDetail(SESSION, DEVICE_ID, TASK_ID, { tailBytes: 4096 });
    expect((detail as { ok?: boolean }).ok).toBe(true);

    await expect(
      getLocalExecutorBgTaskDetail(SESSION, DEVICE_ID, TASK_ID, { tailBytes: 4096 }),
    ).rejects.toThrow('获取任务详情失败: 500');

    // 1) 实际请求 URL 与查询参数原样发出，未被脱敏逻辑破坏
    expect(fetchedUrls).toEqual([
      `${PRIVATE_ORIGIN}/api/local_executor/devices`,
      `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks?running_only=true`,
      `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks/${TASK_ID}?tail_bytes=4096`,
      `${PRIVATE_ORIGIN}/api/local_executor/${DEVICE_ID}/bg_tasks/${TASK_ID}?tail_bytes=4096`,
    ]);

    const inAppDump = getHttpDebugLogLines().join('\n');
    const consoleDump = [
      ...consoleLogSpy.mock.calls.flat(),
      ...consoleWarnSpy.mock.calls.flat(),
    ]
      .map(String)
      .join('\n');
    const combined = `${inAppDump}\n${consoleDump}`;

    // 2) 保留诊断形态（方法、脱敏端点、状态码、正文脱敏占位符）
    expect(inAppDump).toContain('GET <server>/api/local_executor/devices');
    expect(inAppDump).toContain('GET <server>/api/local_executor/<redacted>/bg_tasks');
    expect(inAppDump).toContain('GET <server>/api/local_executor/<redacted>/bg_tasks/<redacted>');
    expect(inAppDump).toContain('200 OK');
    expect(inAppDump).toContain('500 Internal Server Error');
    expect(inAppDump).toContain('[不打印正文]');

    // 3) console 与内存日志均不得出现服务地址、设备 ID、任务 ID、查询参数、正文/路径/token
    for (const secret of [
      PRIVATE_ORIGIN,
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

  test('网络异常 catch 路径：即使底层 fetch 抛错携带原始 URL/设备/任务 ID，日志也完成脱敏', async () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      throw new Error(`request to ${String(input)} failed for ${DEVICE_ID}/${TASK_ID}`);
    }) as unknown as typeof fetch;

    await expect(
      getLocalExecutorBgTaskDetail(SESSION, DEVICE_ID, TASK_ID, { tailBytes: 8192 }),
    ).rejects.toThrow();

    const combined = [
      ...getHttpDebugLogLines(),
      ...consoleLogSpy.mock.calls.flat().map(String),
      ...consoleWarnSpy.mock.calls.flat().map(String),
    ].join('\n');

    expect(combined).toContain('GET <server>/api/local_executor/<redacted>/bg_tasks/<redacted>');
    expect(combined).toContain('Error:');
    for (const secret of [PRIVATE_ORIGIN, 'flops-private.internal', DEVICE_ID, TASK_ID, 'tail_bytes=8192']) {
      expect(combined).not.toContain(secret);
    }
  });
});
