jest.mock('../src/utils/httpDebugLog', () => ({
  fetchWithDebugLog: jest.fn(),
}));

import { fetchTasks } from '../src/taskApi';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';

const mockedFetch = fetchWithDebugLog as jest.MockedFunction<typeof fetchWithDebugLog>;

describe('FlowTask authenticated timezone transport', () => {
  beforeEach(() => mockedFetch.mockReset());

  test('sends bearer identity and IANA timezone on the real task-list client path', async () => {
    mockedFetch.mockResolvedValue({
      ok: true,
      json: async () => [],
    } as Response);

    await fetchTasks(
      { userId: 'alice', accessToken: 'test-token', timeZone: 'America/Los_Angeles' },
      { projectId: 'project', onlyMine: false },
    );

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockedFetch.mock.calls[0];
    expect(url).toContain('/api/tasks?project_id=project');
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer test-token',
      'X-Flops-Time-Zone': 'America/Los_Angeles',
    });
  });
});
