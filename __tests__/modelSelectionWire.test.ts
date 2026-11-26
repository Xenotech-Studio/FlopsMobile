import '../test-support/flopsRefsTestSetup';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
const PolyfillHeaders = require('react-native-fetch-api/src/Headers').default;
const nativeFetch = require('whatwg-fetch').fetch;

// Use the installed RN fetch's Request/Headers/body conversion. Only its native
// XMLHttpRequest bridge is replaced with a real loopback HTTP transport.
test('model selection survives the actual index fetch dispatcher and both Headers implementations', async () => {
  const records: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      records.push({ headers: req.headers, body: Buffer.concat(chunks).toString(), path: req.url });
      res.setHeader('Content-Type', 'application/json');
      res.end('{"selected_model":"owner:model","conversation_model":"owner:model"}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const saved = { fetch: global.fetch, Headers: global.Headers, XMLHttpRequest: global.XMLHttpRequest, original: (global as any).__rnOriginalFetch };
  const silent = jest.spyOn(console, 'log').mockImplementation(() => {});
  const streamingFetch = jest.fn(async () => new Response('{}'));
  class WireXHR {
    headers: Record<string, string> = {};
    method = ''; url = ''; status = 0; statusText = ''; responseText = '';
    onload = () => {}; onerror = () => {};
    open(method: string, url: string) { this.method = method; this.url = url; }
    setRequestHeader(name: string, value: string) { this.headers[name] = value; }
    getAllResponseHeaders() { return 'content-type: application/json\r\n'; }
    send(body: string) {
      const req = http.request(this.url, { method: this.method, headers: this.headers }, res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => { this.status = res.statusCode!; this.responseText = Buffer.concat(chunks).toString(); this.onload(); });
      });
      req.on('error', () => this.onerror()); req.end(body);
    }
  }
  try {
    global.XMLHttpRequest = WireXHR as any;
    global.fetch = nativeFetch as typeof fetch;
    jest.dontMock('../src/utils/httpDebugLog');
    jest.doMock('../App', () => ({ __esModule: true, default: () => null }));
    jest.doMock('react-native-polyfill-globals/auto', () => {
      global.Headers = PolyfillHeaders as typeof Headers;
      global.fetch = streamingFetch as typeof fetch;
      return {};
    });
    let api: typeof import('../src/api');
    let attribution: typeof import('../src/utils/deviceAttribution');
    jest.isolateModules(() => {
      require('../index');
      api = require('../src/api');
      attribution = require('../src/utils/deviceAttribution');
    });
    attribution!.registerDeviceApiOrigin(base);
    const session = { server_base_url: base, access_token: 'fixture-token' } as import('../src/api').Session;
    await api!.selectModel(session, 'owner:model', 'fixture-conversation');
    await api!.selectModel(session, 'owner:model');
    if (process.env.FLOPS_MODEL_WIRE_OUT) writeFileSync(process.env.FLOPS_MODEL_WIRE_OUT, JSON.stringify(records, null, 2));
    expect(records).toHaveLength(2);
    expect(streamingFetch).not.toHaveBeenCalled();
    for (const record of records) {
      expect(record.path).toBe('/api/models/select');
      expect(record.headers['content-type']).toBe('application/json');
      expect(record.headers.authorization).toBe('Bearer fixture-token');
      expect(record.headers['x-client-platform']).toBe('mobile');
      expect(record.headers['x-flops-device-id']).toBeTruthy();
      expect(record.headers.map).toBeUndefined();
      expect(typeof JSON.parse(record.body)).toBe('object');
    }
    expect(JSON.parse(records[0].body)).toEqual({ model: 'owner:model', conversation_id: 'fixture-conversation' });
    expect(JSON.parse(records[1].body)).toEqual({ model: 'owner:model' });
    // Direct fetch callers also pass through index attribution, without httpDebugLog.
    const body = JSON.stringify({ model: 'owner:model' });
    await global.fetch(`${base}api/models/select`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    expect(records[2].headers['content-type']).toBe('application/json');
    expect(records[2].headers['x-flops-device-id']).toBeTruthy();
    expect(records[2].body).toBe(body);
    const streamInit = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, reactNative: { textStreaming: true } };
    await global.fetch(`${base}api/stream`, streamInit);
    expect(streamingFetch).toHaveBeenCalledTimes(1);
    const forwarded = (streamingFetch.mock.calls as unknown as Array<[string, RequestInit]>)[0][1];
    expect(new PolyfillHeaders(forwarded.headers).get('content-type')).toBe('application/json');
    expect(forwarded.body).toBe(body);

  } finally {
    global.fetch = saved.fetch; global.Headers = saved.Headers; global.XMLHttpRequest = saved.XMLHttpRequest;
    (global as any).__rnOriginalFetch = saved.original;
    silent.mockRestore();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
