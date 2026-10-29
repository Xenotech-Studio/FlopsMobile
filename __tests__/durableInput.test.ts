import '../test-support/flopsRefsTestSetup';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getStoredKUser } from '../src/lib/kUserStorage';
import {
  retainInput,
  listInputs,
  acknowledgeInput,
  newInputId,
  cancellationOutcome,
  type InputRecord,
} from '../src/utils/inputOutbox';
import {
  startInputPresentation,
  projectInputs,
} from '../src/utils/inputPresentation';
import { rawMessagesToLocal } from '../src/utils/chatLocalMessages';
import {
  createRegenerateSnapshot,
  confirmedRegenerate,
} from '../src/utils/regenerateRequest';
import {
  streamChatV2Loop,
  deleteSendQueueItem,
  type Session,
  NonLatestRegenerateConfirmError,
} from '../src/api';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
const session: Session = {
  user_id: 'fixture',
  server_base_url: 'https://fixture.invalid/',
  access_token: 'fixture',
};
const content = [
  { type: 'text', text: 'hello @ref' },
  {
    type: 'flops_attachment',
    url: 'https://fixture/a.pdf',
    filename: 'a.pdf',
    mime_type: 'application/pdf',
  },
  { type: 'image_url', image_url: { url: 'https://fixture/image.png' } },
];
const record: InputRecord = {
  id: 'stable',
  conversationId: 'conv',
  message: content,
  flops_refs: [{ kind: 'external', key: 'ref' }],
  direct_input: true,
  createdAt: 1,
};
const request = fetchWithDebugLog as jest.MockedFunction<
  typeof fetchWithDebugLog
>;
const json = (body: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => body } as Response);
const stream = (frames: unknown[]) =>
  ({
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: jest
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(
              frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join(''),
            ),
          })
          .mockResolvedValue({ done: true }),
      }),
    },
  } as unknown as Response);
beforeEach(async () => {
  await AsyncStorage.clear();
  jest.clearAllMocks();
  request.mockReset();
  (getStoredKUser as jest.Mock).mockResolvedValue(
    Buffer.alloc(32, 1).toString('base64'),
  );
});

test('UUID v4 uses only getRandomValues, including non-secure contexts', () => {
  const before = global.crypto;
  Object.defineProperty(global, 'crypto', {
    value: { getRandomValues: before.getRandomValues.bind(before) },
    configurable: true,
  });
  try {
    const ids = new Set(Array.from({ length: 100 }, newInputId));
    expect(ids.size).toBe(100);
    for (const id of ids)
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
  } finally {
    Object.defineProperty(global, 'crypto', {
      value: before,
      configurable: true,
    });
  }
});
test('encrypted outbox survives reload, preserves first identity and only clears matching durable receipt', async () => {
  await Promise.all([
    retainInput(session, record),
    retainInput(session, { ...record, message: 'replacement' }),
  ]);
  expect((await listInputs(session, 'conv'))[0].message).toEqual(content);
  const raw = await AsyncStorage.multiGet(await AsyncStorage.getAllKeys());
  expect(JSON.stringify(raw)).not.toContain('hello @ref');
  await expect(
    acknowledgeInput(session, 'stable', {
      protocol: 2,
      receipt: { client_msg_id: 'other' },
    }),
  ).rejects.toThrow('尚未确认');
  (getStoredKUser as jest.Mock).mockResolvedValue(null);
  await expect(listInputs(session, 'conv')).rejects.toThrow('密钥');
  expect(await AsyncStorage.getAllKeys()).toHaveLength(1);
  (getStoredKUser as jest.Mock).mockResolvedValue(
    Buffer.alloc(32, 1).toString('base64'),
  );
  await acknowledgeInput(session, 'stable', {
    protocol: 2,
    receipt: { client_msg_id: 'stable' },
  });
  expect(await listInputs(session, 'conv')).toEqual([]);
});
test('new-conversation draft binds its identity without changing captured content', async () => {
  await retainInput(session, { ...record, conversationId: '' });
  await retainInput(session, { ...record, message: 'later draft' });
  expect(await listInputs(session, '')).toEqual([]);
  expect((await listInputs(session, 'conv'))[0].message).toEqual(content);
});
test.each([true, false])(
  'composer clears synchronously, full attachments and refs follow one presentation (direct=%s)',
  direct => {
    let draft = JSON.parse(JSON.stringify(content));
    let snapshot: InputRecord | undefined;
    startInputPresentation(
      { ...record, direct_input: direct, historyLength: 0 },
      () => {
        draft = [];
      },
      i => {
        snapshot = i;
      },
    );
    expect(draft).toEqual([]);
    expect(snapshot!.message).toEqual(content);
    expect(snapshot!.flops_refs).toEqual(record.flops_refs);
    const view = projectInputs([], [snapshot!], 'conv');
    expect(view).toHaveLength(direct ? 1 : 0);
    if (direct) {
      expect(view[0].role).toBe('user');
      expect((view[0] as any).attachments[0].filename).toBe('a.pdf');
    }
    const failed = { ...snapshot!, pending: false, local_pending: true };
    expect(failed.message).toEqual(content);
    const reply = { role: 'assistant' as const, content: 'reply' };
    if (direct)
      expect(projectInputs([reply], [failed], 'conv').map(m => m.role)).toEqual(
        ['user', 'assistant'],
      );
    const canonical = rawMessagesToLocal([
      { role: 'user', content: 'saved', metadata: { client_msg_id: 'stable' } },
    ]);
    expect(projectInputs(canonical, [failed], 'conv')).toHaveLength(1);
  },
);
test.each([
  [
    {
      protocol: 2,
      cancelled: true,
      receipt: { client_msg_id: 'stable', state: 'cancelled' },
    },
    true,
  ],
  [
    {
      protocol: 2,
      cancelled: false,
      receipt: { client_msg_id: 'stable', state: 'delivered' },
    },
    true,
  ],
  [
    {
      protocol: 2,
      cancelled: false,
      receipt: { client_msg_id: 'stable', state: 'processing' },
    },
    false,
  ],
  [{ protocol: 2, cancelled: false, receipt: null }, false],
])(
  'cancel outcome preserves ambiguous or processing input (%j)',
  (response, remove) => {
    expect(cancellationOutcome(response as any, 'stable').remove).toBe(remove);
  },
);
test('failure followed by retry uses the same client ID and clears outbox only on input_accepted', async () => {
  request.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/send_queue'))
      return json({ protocol: 2, items: [] });
    if (init?.method === 'POST') return json({ detail: 'offline' }, false, 503);
    throw Error('unexpected request');
  });
  const start = {
    tag: 'new_message' as const,
    client_msg_id: 'stable',
    message: content,
  };
  await expect(
    streamChatV2Loop(session, 'conv', start, jest.fn()),
  ).rejects.toThrow('offline');
  expect(await listInputs(session, 'conv')).toHaveLength(1);
  request.mockImplementation(async url =>
    String(url).endsWith('/send_queue')
      ? json({ protocol: 2, items: [] })
      : stream([
          {
            type: 'input_accepted',
            protocol: 2,
            receipt: { client_msg_id: 'stable' },
          },
          { done: true, accepted_only: true },
        ]),
  );
  const events = jest.fn();
  await streamChatV2Loop(session, 'conv', start, events);
  expect(await listInputs(session, 'conv')).toEqual([]);
  const bodies = request.mock.calls
    .filter(([url]) => String(url).endsWith('/chat_v2'))
    .map(([, init]) => JSON.parse(String(init?.body)));
  expect(bodies.map(b => b.client_msg_id)).toEqual(['stable', 'stable']);
  expect(bodies[1].message).toEqual(content);
});
test('legacy server fails closed before POST and retains input', async () => {
  request.mockResolvedValue(json({ items: [] }));
  await expect(
    streamChatV2Loop(
      session,
      'conv',
      { tag: 'new_message', client_msg_id: 'stable', message: 'hello' },
      jest.fn(),
    ),
  ).rejects.toThrow('升级服务端');
  expect(request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(
    false,
  );
  expect(await listInputs(session, 'conv')).toHaveLength(1);
});
test('queue cancellation uses explicit POST and preserves transport errors', async () => {
  request.mockResolvedValue(
    json({
      protocol: 2,
      cancelled: false,
      receipt: { client_msg_id: 'stable', state: 'delivered' },
    }),
  );
  expect(
    (await deleteSendQueueItem(session, 'conv', 'stable')).receipt?.state,
  ).toBe('delivered');
  expect(request.mock.calls[0][0]).toMatch(/\/send_queue\/stable\/cancel$/);
  expect(request.mock.calls[0][1]?.method).toBe('POST');
  request.mockRejectedValue(Error('offline'));
  await expect(deleteSendQueueItem(session, 'conv', 'stable')).rejects.toThrow(
    'offline',
  );
});
test('precise event identity and edited confirmation snapshot survive a replaced message window', async () => {
  const raw = [
    {
      role: 'user',
      _msg_id: 'event-first',
      kind: 'task_event',
      content: 'first',
      task_event: { task_id: 'same' },
    },
    {
      role: 'user',
      _msg_id: 'event-later',
      kind: 'task_event',
      content: 'later',
      task_event: { task_id: 'same' },
    },
  ];
  expect((rawMessagesToLocal(raw) as any[]).map(m => m._msg_id)).toEqual([
    'event-first',
    'event-later',
  ]);
  const snapshot = createRegenerateSnapshot(
    'conv',
    {reprocessMessageId: 'event-later'},
    undefined,
    [],
  );
  request
    .mockResolvedValueOnce(
      json(
        {
          detail: {
            error: 'non_latest_regenerate_requires_confirm',
            messages_to_drop: 3,
          },
        },
        false,
        409,
      ),
    )
    .mockResolvedValueOnce(stream([{ done: true }]));
  await expect(
    streamChatV2Loop(session, snapshot.convId, snapshot.start, jest.fn()),
  ).rejects.toBeInstanceOf(NonLatestRegenerateConfirmError);
  const retry = confirmedRegenerate(snapshot);
  await streamChatV2Loop(session, retry.convId, retry.start, jest.fn());
  const first = JSON.parse(String(request.mock.calls[0][1]?.body)),
    second = JSON.parse(String(request.mock.calls[1][1]?.body));
  expect(first).toMatchObject({
    regenerate_after_message_id: 'event-later',
    flops_refs: [],
  });
  expect(first).not.toHaveProperty('after_user_index');
  expect(first).not.toHaveProperty('regenerate_after_task_id');
  expect(second).toEqual({ ...first, confirm_non_latest_regenerate: true });
  expect(() => createRegenerateSnapshot('conv', {userMessageId: 'u', reprocessMessageId: 'event-later'})).toThrow(
    '历史身份',
  );
});
test('legacy ambiguous task error remains readable instead of becoming an active-run error', async () => {
  request.mockResolvedValue(
    json(
      {
        detail: {
          error: 'ambiguous_task_event',
          message: '同一任务有多条提醒，请使用消息 ID',
        },
      },
      false,
      409,
    ),
  );
  await expect(
    streamChatV2Loop(
      session,
      'conv',
      { tag: 'regenerate', regenerate_after_task_id: 'same' },
      jest.fn(),
    ),
  ).rejects.toThrow('多条提醒');
});

test('identical text from independent inputs is never deduplicated by content', async () => {
  await retainInput(session, record);
  await retainInput(session, { ...record, id: 'second-device' });
  expect((await listInputs(session, 'conv')).map(i => i.id)).toEqual([
    'stable',
    'second-device',
  ]);
  await expect(
    retainInput(session, { ...record, conversationId: 'other' }),
  ).rejects.toThrow('另一对话');
});
test('production admission code never requires secure-context UUID or subtle APIs', () => {
  const fs = require('node:fs'),
    path = require('node:path');
  for (const name of [
    'src/api.ts',
    'src/utils/inputOutbox.ts',
    'src/utils/inputPresentation.ts',
  ]) {
    expect(
      fs.readFileSync(path.join(__dirname, '..', name), 'utf8'),
    ).not.toMatch(/crypto\s*\.\s*(randomUUID|subtle)\b/);
  }
});
