import '../test-support/flopsRefsTestSetup';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { getConversation, runInboxStream, streamChatV2Loop } from '../src/api';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';

test('inbox discovers a run and the chat stream waits for history before exposing its output', async () => {
  const trace: string[] = [];
  const server = createServer((request, response) => {
    if (request.url?.endsWith('/inbox/stream')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"type":"conversation_run","conversation_id":"test","run_id":"run","running":true}\n\n');
      response.write(': heartbeat\n\n');
      response.end('data: {"type":"conversation_history_changed","conversation_id":"test"}\n\n');
    } else if (request.url?.endsWith('/chat_v2')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(
        'data: {"type":"history_revision","before_output":true}\n\n' +
        'data: {"content":"synthetic","_replay_from":2}\n\n' +
        'data: {"done":true}\n\n',
      );
    } else {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ id: 'test', messages: [
        { role: 'user', _msg_id: 'committed-input', content: 'synthetic input' },
      ] }));
    }
  });
  (fetchWithDebugLog as jest.Mock).mockImplementation((url: string, init?: RequestInit) =>
    new Promise((resolve, reject) => {
      const outgoing = request(url, { method: init?.method, headers: init?.headers as Record<string, string> },
        incoming => {
          const body = Readable.toWeb(incoming);
          resolve({
            ok: incoming.statusCode === 200,
            status: incoming.statusCode,
            body,
            json: async () => {
              const reader = body.getReader();
              const parts: Uint8Array[] = [];
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                parts.push(value);
              }
              return JSON.parse(Buffer.concat(parts).toString('utf8'));
            },
          });
        });
      outgoing.on('error', reject);
      outgoing.end(init?.body as string | undefined);
    }),
  );
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/';
  try {
    const session = { user_id: 'test', access_token: 'synthetic', server_base_url: base };
    let runId = '';
    let invalidatedId = '';
    let activity = 0;
    await runInboxStream(session, new AbortController().signal, event => {
      if (event.type === 'conversation_run' && event.running) runId = String(event.run_id);
      if (event.type === 'conversation_history_changed') invalidatedId = String(event.conversation_id);
    }, () => { activity += 1; });
    expect(runId).toBe('run');
    expect(invalidatedId).toBe('test');
    expect(activity).toBeGreaterThanOrEqual(2);
    const { conversation } = await getConversation(session, invalidatedId, 40, false);
    expect(conversation.messages?.map(message => message._msg_id)).toEqual(['committed-input']);
    expect(trace).toEqual([]);
    await streamChatV2Loop(session, 'test', { tag: 'resume', run_id: runId }, event => {
      if ('type' in event && event.type === 'history_revision') {
        return fetchWithDebugLog(base + 'api/conversations/test').then(() => { trace.push('history'); });
      }
      if ('content' in event) trace.push('output');
    });
    expect(trace).toEqual(['history', 'output']);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});
