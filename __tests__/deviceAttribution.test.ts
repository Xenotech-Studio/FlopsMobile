import http from 'node:http';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as identity from '../src/utils/clientInstanceId';
import { attributedWebSocketUrl, withDeviceAttribution } from '../src/utils/deviceAttribution';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
import { deleteTask, updateTask, type TaskItem } from '../src/taskApi';

jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));

test('actual task API and generic HTTP reuse the persisted identity, not session or target', async () => {
  await AsyncStorage.setItem('@FlopsMobile/flowtask_client_instance_id', 'fixture-install');
  const expected = await identity.getBeaconDeviceId();
  const records: Array<{ path: string; device?: string; body: string }> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      records.push({ path: request.url!, device: request.headers['x-flops-device-id'] as string | undefined, body: Buffer.concat(chunks).toString() });
      response.setHeader('Content-Type', 'application/json');
      response.end('{"ok":true}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const originalFetch = global.fetch;
  const silent = jest.spyOn(console, 'log').mockImplementation(() => {});
  global.fetch = ((input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const source = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const request = http.request({ host: '127.0.0.1', port: address.port, path: source.pathname, method: init?.method, headers }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve(new Response(Buffer.concat(chunks).toString(), { status: response.statusCode, headers: { 'Content-Type': 'application/json' } })));
    });
    request.on('error', reject);
    request.end(init?.body as string | undefined);
  })) as typeof fetch;
  try {
    await updateTask(null, { id: 'fixture', title: 'test', device_id: 'target-B' } as unknown as TaskItem);
    await deleteTask(null, 'fixture');
    await fetchWithDebugLog('https://flops.xenotech.studio/api/flowdoc/tx/item', { method: 'POST', headers: { 'X-Flops-Device-Id': 'stale-session' }, body: '{}' });
    assertRecords();
    const foreign = { method: 'POST' };
    expect(await withDeviceAttribution('https://third-party.test/api/write', foreign)).toBe(foreign);
    const first = new URL(await attributedWebSocketUrl('wss://task.xenotech.studio/api/ws/project/fixture?device_id=target-B'));
    expect(first.searchParams.get('origin_device_id')).toBe(expected);
    expect(first.searchParams.get('device_id')).toBe('target-B');
    const source = jest.spyOn(identity, 'getBeaconDeviceId').mockResolvedValueOnce('web_fresh\n');
    const reconnected = new URL(await attributedWebSocketUrl(first.toString()));
    expect(reconnected.searchParams.get('origin_device_id')).toBe('web_fresh');
    source.mockRejectedValueOnce(Error('identity unavailable'));
    const missing = await withDeviceAttribution('https://flops.xenotech.studio/api/write', { headers: { 'X-Flops-Device-Id': 'stale' } });
    expect(new Headers(missing?.headers).has('X-Flops-Device-Id')).toBe(false);
    source.mockRestore();
  } finally {
    global.fetch = originalFetch;
    silent.mockRestore();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  function assertRecords() {
    expect(records.map(record => record.device)).toEqual([expected, expected, expected]);
    expect(records.map(record => record.path)).toEqual(['/api/update_tasks', '/api/delete_task', '/api/flowdoc/tx/item']);
    expect(JSON.parse(records[0].body).device_id).toBe('target-B');
  }
});
