/**
 * 后台任务列表/详情 API 网络调试日志隐私保护测试（覆盖 __DEV__=true）：
 * - 验证 getLocalExecutorDevices / getLocalExecutorBgTasks / getLocalExecutorBgTaskDetail
 *   经过真实 fetchWithDebugLog 时，绝不在 console 或应用内日志缓存中记录响应体、
 *   命令文本、目录路径（cwd/log_path）或日志尾部（log_tail）。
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

const SESSION = {
  user_id: 'u-priv',
  server_base_url: 'https://flops.test/',
  access_token: 'secret-token-xyz',
};

function makeJsonResponse(body: Record<string, unknown>, status = 200): Response {
  const text = JSON.stringify(body);
  const headers = new Headers({ 'content-type': 'application/json' });
  const res = {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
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

  test('开发模式下不记录后台任务列表、详情与设备列表响应体/命令/路径/日志尾部', async () => {
    expect(__DEV__).toBe(true);
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const sensitiveCmd = 'cat /Users/steven/private_keys/secret.pem && deploy';
    const sensitiveCwd = '/Users/steven/ConfidentialRepo/prod';
    const sensitiveLogPath = '/var/tmp/flops_secret_task.log';
    const sensitiveLogTail = 'SECRET_API_KEY=sk-live-9876543210\nbuild ok';

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/bg_tasks/task-1')) {
        return makeJsonResponse({
          ok: true,
          device_id: 'dev-1',
          device_name: 'Private Mac',
          online: true,
          log_tail_supported: true,
          task: {
            task_id: 'task-1',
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
          device_id: 'dev-1',
          device_name: 'Private Mac',
          online: true,
          tasks: [
            {
              task_id: 'task-1',
              command: sensitiveCmd,
              cwd: sensitiveCwd,
              log_path: sensitiveLogPath,
              status: 'running',
            },
          ],
        });
      }
      return makeJsonResponse({
        devices: [{ device_id: 'dev-1', device_name: 'Private Mac', online: true }],
      });
    }) as unknown as typeof fetch;

    const devices = await getLocalExecutorDevices(SESSION);
    expect(devices.devices).toHaveLength(1);

    const list = await getLocalExecutorBgTasks(SESSION, 'dev-1', { runningOnly: true });
    expect((list as { ok?: boolean }).ok).toBe(true);

    const detail = await getLocalExecutorBgTaskDetail(SESSION, 'dev-1', 'task-1', { tailBytes: 4096 });
    expect((detail as { ok?: boolean }).ok).toBe(true);

    const inAppDump = getHttpDebugLogLines().join('\n');
    const consoleDump = [
      ...consoleLogSpy.mock.calls.flat(),
      ...consoleWarnSpy.mock.calls.flat(),
    ]
      .map(String)
      .join('\n');
    const combined = `${inAppDump}\n${consoleDump}`;

    // 响应体明确走既有隐私机制打成 [不打印正文]
    expect(inAppDump).toContain('[不打印正文]');
    // 绝不泄露任何敏感字段或认证 token
    for (const secret of [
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
});
