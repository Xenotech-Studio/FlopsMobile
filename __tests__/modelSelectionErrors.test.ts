import '../test-support/flopsRefsTestSetup';
import { ApiHttpError, selectModel, sendSmsCode, type Session } from '../src/api';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
import { httpErrorMessage } from '../src/utils/httpErrorMessage';

const session = { server_base_url: 'https://example.test/', access_token: 'fixture-secret-token' } as Session;
const fetchMock = fetchWithDebugLog as jest.Mock;
beforeEach(() => fetchMock.mockReset());

it.each([
  [{ detail: 'Not allowed' }, 'Not allowed'],
  [{ detail: { code: 'model_unavailable', message: '模型当前不可用' } }, '模型当前不可用 (model_unavailable)'],
  [{ detail: [{ loc: ['body', 'model'], msg: 'Field required', input: 'PRIVATE', ctx: { token: 'PRIVATE' } }, { msg: 'Invalid value' }] }, 'Field required\nInvalid value'],
  [{ detail: { error: { message: 'Nested error' } } }, 'Nested error'],
  [{ detail: { code: 'not_allowed' } }, 'not_allowed'],
  [{ detail: {}, message: 'Fallback message' }, 'Fallback message'],
  [{ detail: { input: 'PRIVATE', token: 'PRIVATE' } }, ''],
  [null, ''],
  [{ detail: '[object Object]' }, ''],
])('extracts display fields without coercing unknown objects: %j', (body, expected) => {
  expect(httpErrorMessage(body)).toBe(expected);
});

it('redacts echoed credentials and bounds recursive/large errors', () => {
  const body = { detail: { message: 'fixture-secret-token Bearer opaque-token api_key="PRIVATE" password=PRIVATE', input: 'PRIVATE' } };
  const message = httpErrorMessage(body, [session.access_token]);
  expect(message).not.toMatch(/fixture-secret-token|opaque-token|PRIVATE/);
  const cycle: { detail?: unknown } = {}; cycle.detail = cycle;
  expect(httpErrorMessage(cycle)).toBe('');
  expect(httpErrorMessage({ detail: 'x'.repeat(1000) })).toHaveLength(601);
});

it('actual selectModel rejects an object detail with HTTP status and safe message', async () => {
  fetchMock.mockResolvedValue({ ok: false, status: 409, json: async () => ({ detail: { code: 'blocked', message: `Denied ${session.access_token}`, input: 'PRIVATE' } }) });
  const error = await selectModel(session, ' owner:model ', ' conversation ').catch(e => e);
  expect(error).toBeInstanceOf(ApiHttpError);
  expect(error.status).toBe(409);
  expect(error.message).toBe('HTTP 409: Denied [redacted] (blocked)');
  expect(error.detail).toBe('Denied [redacted] (blocked)');
  expect(fetchMock).toHaveBeenCalledWith('https://example.test/api/models/select', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ model: 'owner:model', conversation_id: 'conversation' }),
  }));
});

it('actual selectModel handles FastAPI validation arrays and invalid JSON', async () => {
  fetchMock.mockResolvedValueOnce({ ok: false, status: 422, json: async () => ({ detail: [{ msg: 'Field required', input: { access_token: 'PRIVATE' } }] }) });
  await expect(selectModel(session, 'owner:model')).rejects.toThrow('HTTP 422: Field required');
  fetchMock.mockResolvedValueOnce({ ok: false, status: 502, json: async () => { throw new SyntaxError('HTML'); } });
  await expect(selectModel(session, 'owner:model')).rejects.toThrow('切换模型失败: 502');
});

it('keeps the successful default-model request and response unchanged', async () => {
  const payload = { selected_model: 'owner:model' };
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => payload });
  await expect(selectModel(session, 'owner:model')).resolves.toBe(payload);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ model: 'owner:model' });
});

it('preserves the shared HTTP helper string detail/status contract for existing callers', async () => {
  fetchMock.mockResolvedValue({ ok: false, status: 429, json: async () => ({ detail: '请稍后重试' }) });
  const error = await sendSmsCode(session, '+10000000000').catch(e => e);
  expect(error).toBeInstanceOf(ApiHttpError);
  expect(error.status).toBe(429);
  expect(error.message).toBe('请稍后重试');
  expect(error.detail).toBe('请稍后重试');
});
