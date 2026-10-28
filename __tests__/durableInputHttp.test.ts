import '../test-support/flopsRefsTestSetup';
import AsyncStorage from '@react-native-async-storage/async-storage';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { getStoredKUser } from '../src/lib/kUserStorage';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
import {
  enqueueSendQueue,
  streamChatV2Loop,
  getSendQueue,
  deleteSendQueueItem,
  type Session,
} from '../src/api';
import {
  listInputs,
  cancellationOutcome,
  type InputRecord,
} from '../src/utils/inputOutbox';
import {
  startInputPresentation,
  projectInputs,
} from '../src/utils/inputPresentation';
import wire from '../test-support/flops-refs-wire.json';
const run = process.env.FLOPS_MOBILE_PROBE_URL ? test : test.skip;
function loopback(url: string, init?: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: init?.method || 'GET',
        headers: init?.headers as Record<string, string>,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let read = false;
          resolve({
            ok: (res.statusCode || 500) < 400,
            status: res.statusCode,
            json: async () => JSON.parse(buffer.toString()),
            body: {
              getReader: () => ({
                read: async () => {
                  if (read) return { done: true };
                  read = true;
                  return { done: false, value: buffer };
                },
              }),
            },
          } as unknown as Response);
        });
      },
    );
    req.on('error', reject);
    req.end(init?.body as string | undefined);
  });
}
run(
  'real loopback admission, retry, hydrate and cancellation with encrypted local storage',
  async () => {
    await AsyncStorage.clear();
    (getStoredKUser as jest.Mock).mockResolvedValue(
      Buffer.alloc(32, 3).toString('base64'),
    );
    const session: Session = {
      user_id: 'fixture',
      server_base_url: process.env.FLOPS_MOBILE_PROBE_URL!,
      access_token: 'fixture',
    };
    const cids = JSON.parse(process.env.FLOPS_MOBILE_PROBE_CIDS!);
    const traces: unknown[] = [];
    (fetchWithDebugLog as jest.Mock).mockImplementation(loopback);
    const content = [
      { type: 'text', text: 'hello @标题[1]' },
      {
        type: 'image_url',
        image_url: { url: 'https://example.test/image.png' },
      },
      {
        type: 'flops_attachment',
        url: 'https://example.test/report.pdf',
        filename: 'report.pdf',
        mime_type: 'application/pdf',
      },
    ];
    for (const mode of ['idle', 'busy', 'failure', 'cancel', 'delivered']) {
      let composer = 'hello @标题[1]';
      let snapshot: InputRecord | undefined;
      const direct = mode === 'idle' || mode === 'failure';
      startInputPresentation(
        {
          id: mode,
          conversationId: cids[mode],
          message: content,
          flops_refs: wire.plain.metadata.flops_refs,
          direct_input: direct,
          createdAt: Date.now(),
          historyLength: 0,
        },
        () => {
          composer = '';
        },
        i => {
          snapshot = i;
        },
      );
      expect(composer).toBe('');
      const view = projectInputs([], [snapshot!], cids[mode]);
      expect(view.length).toBe(direct ? 1 : 0);
      traces.push({
        mode,
        phase: 'click-before-network',
        composer,
        flow: view.length,
        queue: direct ? 0 : 1,
      });
      composer = 'next draft';
      const send = () =>
        direct
          ? streamChatV2Loop(
              session,
              cids[mode],
              {
                tag: 'new_message',
                client_msg_id: mode,
                message: content,
                flops_refs: snapshot!.flops_refs,
              },
              () => {},
            )
          : enqueueSendQueue(
              session,
              cids[mode],
              content,
              snapshot!.flops_refs,
              mode,
            );
      if (mode === 'failure') {
        await expect(send()).rejects.toThrow('fixture admission refusal');
        const retained = await listInputs(session, cids[mode]);
        expect(retained[0].message).toEqual(content);
        expect(retained[0].flops_refs).toEqual(snapshot!.flops_refs);
        expect((await getSendQueue(session, cids[mode]))[0].direct_input).toBe(
          true,
        );
        traces.push({
          mode,
          phase: 'failed',
          flow: 1,
          queue: 0,
          retry: true,
          composer,
        });
      }
      await send();
      await send();
      expect(await listInputs(session, cids[mode])).toEqual([]);
      expect(composer).toBe('next draft');
      traces.push({
        mode,
        phase: 'accepted',
        composer,
        flow: direct ? 1 : 0,
        queue: direct ? 0 : 1,
      });
      if (mode === 'delivered')
        await loopback(session.server_base_url + 'fixture/deliver', {
          method: 'POST',
        });
      if (mode === 'cancel' || mode === 'delivered') {
        const result = await deleteSendQueueItem(session, cids[mode], mode),
          outcome = cancellationOutcome(result, mode);
        expect(outcome.remove).toBe(true);
        expect(await getSendQueue(session, cids[mode])).toEqual([]);
        traces.push({
          mode,
          phase: 'cancel-result',
          state: result.receipt?.state,
          message: outcome.message,
          queue: 0,
        });
      }
    }
    writeFileSync(
      process.env.FLOPS_MOBILE_PROBE_EVIDENCE!,
      JSON.stringify(traces, null, 2),
    );
  },
  60000,
);
