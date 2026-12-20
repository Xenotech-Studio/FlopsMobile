/**
 * 对话页右上角「后台任务」入口按钮 + BackgroundTasksSheet + inbox SSE 真实数据流测试：
 * - 任务出现 / 数量递增 / 部分完成 / 全部完成消失（含云端任务与执行端任务）
 * - 快照仅有 ID 或无服务端时间时，绝不捏造客户端收到时间作为 startedAt
 * - 角标数字封顶（99+）、右下角定位、无 emoji、无障碍说明
 * - 角标与面板严格 1:1 一致（以权威 inbox runningTasks 为唯一条目集，不平白增加额外项）
 * - 读取失败明确标为错误/状态未知，清空旧快照，绝不把旧列表/旧详情当成当前状态
 * - 请求竞态隔离与 AbortController：切换选中任务 A→B、切换同账号会话、账号登出/切号、关闭重开，
 *   晚到的旧列表/旧详情响应绝不覆盖新上下文
 * - 编辑器（协同工作区）存在 / 不存在时的按钮数量（3 按钮 vs 2 按钮 vs 1 按钮）、长标题与窄屏、iOS/Android
 */
import React from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  CLOUD_KIND,
  formatBackgroundTaskBadgeCount,
  reconcileConversationBackgroundTasks,
  reduceInboxBackgroundTasks,
} from '../src/utils/backgroundTasks';
import { ChatBackgroundTasksButton } from '../src/components/ChatBackgroundTasksButton';
import { BackgroundTasksSheet } from '../src/components/BackgroundTasksSheet';

let mockIsDark = false;
const mockPresent = jest.fn();
const mockDismiss = jest.fn();
const mockGetDevices = jest.fn();
const mockGetBgTasks = jest.fn();
const mockGetBgTaskDetail = jest.fn();

jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  return function MockIonicons(props: Record<string, unknown>) {
    return ReactLib.createElement('Ionicons', props);
  };
});

jest.mock('../src/components/AnimatedCircleButton', () => {
  const ReactLib = require('react');
  const { TouchableOpacity: TO } = require('react-native');
  return {
    IS_IOS_LIQUID_GLASS: false,
    AnimatedCircleButton: ({ children, onPress, style, iosSfSymbol }: any) =>
      ReactLib.createElement(
        TO,
        { testID: 'mock-animated-circle-btn', onPress, style, iosSfSymbol },
        children,
      ),
  };
});

jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return { colors: mockIsDark ? appColors.darkColors : appColors.lightColors, isDark: mockIsDark };
  },
}));

jest.mock('@gorhom/bottom-sheet', () => {
  const ReactLib = require('react');
  const { View: RNView, ScrollView } = require('react-native');
  return {
    BottomSheetModal: ReactLib.forwardRef(function MockBottomSheetModal(
      { children }: any,
      ref: any,
    ) {
      ReactLib.useImperativeHandle(ref, () => ({
        present: mockPresent,
        dismiss: mockDismiss,
      }));
      return ReactLib.createElement(RNView, { testID: 'mock-bottom-sheet-modal' }, children);
    }),
    BottomSheetScrollView: ({ children, contentContainerStyle }: any) =>
      ReactLib.createElement(ScrollView, { contentContainerStyle }, children),
    BottomSheetBackdrop: () => null,
  };
});

jest.mock('../src/api', () => ({
  getLocalExecutorDevices: (...args: unknown[]) => mockGetDevices(...args),
  getLocalExecutorBgTasks: (...args: unknown[]) => mockGetBgTasks(...args),
  getLocalExecutorBgTaskDetail: (...args: unknown[]) => mockGetBgTaskDetail(...args),
}));

const SESSION_U1 = { user_id: 'u1', server_base_url: 'https://flops.test/', access_token: 'tok-u1' };
const SESSION_U2 = { user_id: 'u2', server_base_url: 'https://flops.test/', access_token: 'tok-u2' };
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function findHostByTestId(tree: TestRenderer.ReactTestRenderer, testID: string) {
  return tree.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === testID);
}

function pressByTestId(tree: TestRenderer.ReactTestRenderer, testID: string) {
  const node = tree.root.findAll(
    (n) => n.props?.testID === testID && typeof n.props?.onPress === 'function',
  )[0];
  if (!node) throw new Error(`No pressable node with testID=${testID}`);
  node.props.onPress();
}

function collectAllText(tree: TestRenderer.ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? '')))
    .join(' ');
}

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('backgroundTasks reducer, reconciliation & badge formatting', () => {
  test('任务出现、递增、部分完成、全部完成消失，且无服务端 started_at 时绝不捏造客户端时间', () => {
    let state = reduceInboxBackgroundTasks({}, {
      type: 'inbox_snapshot',
      tasks: { c1: ['t1'] },
      cloud_revision: '10',
      cloud_tasks: {
        c1: { 'flops:sub1': { kind: CLOUD_KIND, status: 'running', title: '子研究' } },
      },
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(2);
    expect(state.c1?.t1?.startedAt).toBeUndefined();

    // task_status 不带 started_at → 不得填入客户端收到时间
    state = reduceInboxBackgroundTasks(state, {
      type: 'task_status',
      conversation_id: 'c1',
      task_id: 't2',
      status: 'running',
      device_id: 'dev-mac',
      description: '运行编译',
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(3);
    expect(state.c1?.t2?.description).toBe('运行编译');
    expect(state.c1?.t2?.deviceId).toBe('dev-mac');
    expect(state.c1?.t2?.startedAt).toBeUndefined();

    // 若服务端确实下发 started_at，则忠实保留
    state = reduceInboxBackgroundTasks(state, {
      type: 'task_status',
      conversation_id: 'c1',
      task_id: 't3',
      status: 'running',
      started_at: '2026-12-20T08:00:00Z',
    });
    expect(state.c1?.t3?.startedAt).toBe('2026-12-20T08:00:00Z');

    // 单域 cloud_tasks=null 不覆盖既有云端任务
    state = reduceInboxBackgroundTasks(state, {
      type: 'inbox_snapshot',
      tasks: { c1: ['t1', 't2'] },
      cloud_tasks: null,
      cloud_revision: '10',
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(3);

    // 过期 cloud_revision 被忽略
    state = reduceInboxBackgroundTasks(state, {
      type: 'cloud_background',
      cloud_revision: '09',
      cloud_tasks: {},
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(3);

    // 全部结束后清零
    state = reduceInboxBackgroundTasks(state, {
      type: 'task_status',
      conversation_id: 'c1',
      task_id: 't1',
      status: 'exited',
    });
    state = reduceInboxBackgroundTasks(state, {
      type: 'task_status',
      conversation_id: 'c1',
      task_id: 't2',
      status: 'killed',
    });
    state = reduceInboxBackgroundTasks(state, {
      type: 'cloud_background',
      cloud_revision: '11',
      cloud_tasks: {},
    });
    expect(state.c1).toBeUndefined();
  });

  test('权威 inbox 对账：角标与面板严格 1:1，不凭执行端返回平白增加额外项，失败时标为读取失败/状态未知', () => {
    const runningTasks = {
      'exec-1': { kind: 'executor_task', deviceId: 'dev-1', description: '权威任务 1' },
    };
    const extraExecutorRows = [
      {
        deviceId: 'dev-1',
        deviceName: 'Mac',
        task: { task_id: 'exec-1', conversation_id: 'c1', description: '权威任务 1', status: 'running' },
      },
      {
        deviceId: 'dev-1',
        deviceName: 'Mac',
        task: { task_id: 'orphan-extra', conversation_id: 'c1', description: '未在 inbox 的游离任务', status: 'running' },
      },
    ];

    const reconciled = reconcileConversationBackgroundTasks(runningTasks, extraExecutorRows, {
      convId: 'c1',
      onlineIds: ['dev-1'],
      stateByDev: { 'dev-1': { data: { ok: true, tasks: [] }, error: null, loading: false } },
    });
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].inboxTaskId).toBe('exec-1');

    // 设备读取失败时，不把旧数据当当前状态，明确标 error / 读取失败 / 状态未知
    const failed = reconcileConversationBackgroundTasks(runningTasks, extraExecutorRows, {
      convId: 'c1',
      onlineIds: ['dev-1'],
      stateByDev: { 'dev-1': { data: null, error: 'rpc timeout', loading: false } },
    });
    expect(failed).toHaveLength(1);
    expect(failed[0].kind).toBe('inbox_fallback');
    if (failed[0].kind === 'inbox_fallback') {
      expect(failed[0].fallbackState).toBe('error');
      expect(failed[0].statusLabel).toBe('读取失败');
      expect(failed[0].tagLabel).toBe('状态未知');
      expect(failed[0].task.started_at).toBe('');
    }
  });

  test('角标数字封顶：0/负数为空，1..99 原样，>=100 封顶 99+', () => {
    expect(formatBackgroundTaskBadgeCount(0)).toBe('');
    expect(formatBackgroundTaskBadgeCount(-3)).toBe('');
    expect(formatBackgroundTaskBadgeCount(1)).toBe('1');
    expect(formatBackgroundTaskBadgeCount(99)).toBe('99');
    expect(formatBackgroundTaskBadgeCount(100)).toBe('99+');
  });
});

describe('ChatBackgroundTasksButton', () => {
  beforeEach(() => {
    mockIsDark = false;
  });

  test('数量为 0 不渲染，>0 渲染时钟+右下角清晰角标+无障碍+无 emoji，增减与封顶同步', () => {
    const onPress = jest.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<ChatBackgroundTasksButton count={0} onPress={onPress} />);
    });
    expect(tree.toJSON()).toBeNull();

    act(() => {
      tree.update(<ChatBackgroundTasksButton count={3} onPress={onPress} />);
    });
    const slot = tree.root.findByProps({ testID: 'chat-bg-tasks-button-slot' });
    expect(slot.props.accessibilityRole).toBe('button');
    expect(slot.props.accessibilityLabel).toBe('后台任务，3 个运行中');
    expect(slot.props.accessibilityValue).toEqual({ text: '3' });

    const badge = tree.root.findByProps({ testID: 'chat-bg-tasks-badge' });
    const badgeStyle = StyleSheet.flatten(badge.props.style);
    expect(badgeStyle.position).toBe('absolute');
    expect(typeof badgeStyle.bottom).toBe('number');
    expect(typeof badgeStyle.right).toBe('number');
    expect(badge.props.pointerEvents).toBe('none');
    expect(EMOJI_RE.test(collectAllText(tree))).toBe(false);

    act(() => {
      tree.root.findByProps({ testID: 'mock-animated-circle-btn' }).props.onPress();
    });
    expect(onPress).toHaveBeenCalledTimes(1);

    act(() => {
      tree.update(<ChatBackgroundTasksButton count={120} onPress={onPress} />);
    });
    expect(collectAllText(tree)).toContain('99+');

    act(() => {
      tree.update(<ChatBackgroundTasksButton count={0} onPress={onPress} />);
    });
    expect(tree.toJSON()).toBeNull();
  });

  test('顶栏组合：有编辑器(3 按钮) / 无编辑器(2 按钮) / 0 任务(原按钮) 及长标题窄屏', () => {
    const onOpenBg = jest.fn();
    const onOpenEditor = jest.fn();
    const onOpenMenu = jest.fn();

    function MockChatHeader({ hasEditor, bgCount, title }: { hasEditor: boolean; bgCount: number; title: string }) {
      return (
        <View testID="top-bar" style={{ flexDirection: 'row', alignItems: 'center', width: 320 }}>
          <View style={{ width: 48, height: 48 }} />
          <View testID="chat-header-title" style={{ flex: 1, minWidth: 0 }}>
            <Text testID="chat-header-title-text" numberOfLines={1} ellipsizeMode="tail">
              {title}
            </Text>
          </View>
          <View testID="chat-header-right-actions" style={{ flexDirection: 'row', gap: 8, flexShrink: 0 }}>
            {bgCount > 0 ? <ChatBackgroundTasksButton count={bgCount} onPress={onOpenBg} /> : null}
            {hasEditor ? <TouchableOpacity testID="editor-entry-btn" onPress={onOpenEditor} /> : null}
            <TouchableOpacity testID="conv-menu-btn" onPress={onOpenMenu} />
          </View>
        </View>
      );
    }

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <MockChatHeader hasEditor bgCount={2} title="非常非常长的对话标题验证窄屏下不与三按钮碰撞" />,
      );
    });
    expect(findHostByTestId(tree, 'chat-bg-tasks-button-slot')).toHaveLength(1);
    expect(findHostByTestId(tree, 'editor-entry-btn')).toHaveLength(1);
    expect(findHostByTestId(tree, 'conv-menu-btn')).toHaveLength(1);
    expect(StyleSheet.flatten(findHostByTestId(tree, 'chat-header-title')[0].props.style)).toMatchObject({
      flex: 1,
      minWidth: 0,
    });

    act(() => {
      pressByTestId(tree, 'mock-animated-circle-btn');
      pressByTestId(tree, 'editor-entry-btn');
      pressByTestId(tree, 'conv-menu-btn');
    });
    expect(onOpenBg).toHaveBeenCalledTimes(1);
    expect(onOpenEditor).toHaveBeenCalledTimes(1);
    expect(onOpenMenu).toHaveBeenCalledTimes(1);

    act(() => {
      tree.update(<MockChatHeader hasEditor={false} bgCount={1} title="普通对话" />);
    });
    expect(findHostByTestId(tree, 'chat-bg-tasks-button-slot')).toHaveLength(1);
    expect(findHostByTestId(tree, 'editor-entry-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'conv-menu-btn')).toHaveLength(1);

    act(() => {
      tree.update(<MockChatHeader hasEditor bgCount={0} title="普通对话" />);
    });
    expect(findHostByTestId(tree, 'chat-bg-tasks-button-slot')).toHaveLength(0);
    expect(findHostByTestId(tree, 'editor-entry-btn')).toHaveLength(1);
  });
});

describe('BackgroundTasksSheet 真实状态、失败态与竞态隔离', () => {
  const origOS = Platform.OS;

  beforeEach(() => {
    mockPresent.mockReset();
    mockDismiss.mockReset();
    mockGetDevices.mockReset();
    mockGetBgTasks.mockReset();
    mockGetBgTaskDetail.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: origOS });
  });

  test('先选任务 A，切会话后选任务 B，A 晚到的旧详情被中止且绝不覆盖 B', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    const detailA = createDeferred<Record<string, unknown>>();
    const detailB = createDeferred<Record<string, unknown>>();
    let signalA: AbortSignal | undefined;
    let signalB: AbortSignal | undefined;

    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'Mac Studio', online: true }],
    });
    mockGetBgTasks.mockImplementation(async () => ({
      ok: true,
      device_id: 'dev-1',
      device_name: 'Mac Studio',
      online: true,
      tasks: [
        { task_id: 'task-A', conversation_id: 'conv-1', description: '任务A', command: 'cmd-A', status: 'running' },
        { task_id: 'task-B', conversation_id: 'conv-2', description: '任务B', command: 'cmd-B', status: 'running' },
      ],
    }));
    mockGetBgTaskDetail.mockImplementation(async (_s: unknown, _d: string, tid: string, opts?: { signal?: AbortSignal }) => {
      if (tid === 'task-A') {
        signalA = opts?.signal;
        return detailA.promise;
      }
      signalB = opts?.signal;
      return detailB.promise;
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={SESSION_U1}
          conversationId="conv-1"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{ 'task-A': { kind: 'executor_task', deviceId: 'dev-1', description: '任务A' } }}
        />,
      );
      await flushMicrotasks();
    });

    // 1) 在 conv-1 选中任务 A（请求在途未返回）
    await act(async () => {
      pressByTestId(tree, 'background-task-row-task-A');
      await flushMicrotasks();
    });
    expect(signalA).toBeDefined();
    expect(signalA?.aborted).toBe(false);

    // 2) 切换到同账号下的 conv-2 → A 的请求被立刻 abort，视图回到 conv-2 列表
    await act(async () => {
      tree.update(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={SESSION_U1}
          conversationId="conv-2"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{ 'task-B': { kind: 'executor_task', deviceId: 'dev-1', description: '任务B' } }}
        />,
      );
      await flushMicrotasks();
    });
    expect(signalA?.aborted).toBe(true);
    expect(findHostByTestId(tree, 'background-task-detail-view')).toHaveLength(0);

    // 3) 在 conv-2 选中任务 B 并返回 B 的详情
    await act(async () => {
      pressByTestId(tree, 'background-task-row-task-B');
      await flushMicrotasks();
    });
    expect(signalB?.aborted).toBe(false);

    await act(async () => {
      detailB.resolve({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac Studio',
        online: true,
        log_tail_supported: true,
        task: { task_id: 'task-B', description: '任务B', command: 'cmd-B', status: 'running', log_tail: 'LOG_FROM_B' },
      });
      await flushMicrotasks();
    });
    expect(collectAllText(tree)).toContain('LOG_FROM_B');
    expect(collectAllText(tree)).toContain('cmd-B');

    // 4) 此时旧请求 A 晚到返回 → 绝不覆盖当前任务 B！
    await act(async () => {
      detailA.resolve({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac Studio',
        online: true,
        log_tail_supported: true,
        task: { task_id: 'task-A', description: '任务A', command: 'cmd-A', status: 'running', log_tail: 'STALE_LOG_FROM_A' },
      });
      await flushMicrotasks();
    });
    const finalText = collectAllText(tree);
    expect(finalText).toContain('LOG_FROM_B');
    expect(finalText).toContain('cmd-B');
    expect(finalText).not.toContain('STALE_LOG_FROM_A');
    expect(finalText).not.toContain('cmd-A');

    await act(async () => {
      tree.unmount();
    });
  });

  test('账号退出/切换 与 关闭重开：旧账号/旧打开轮次晚到的列表响应被中止且绝不写入新上下文', async () => {
    const oldListDeferred = createDeferred<Record<string, unknown>>();
    const newListDeferred = createDeferred<Record<string, unknown>>();
    let oldListSignal: AbortSignal | undefined;
    let callCount = 0;

    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'Mac', online: true }],
    });
    mockGetBgTasks.mockImplementation(async (_s: unknown, _d: string, opts?: { signal?: AbortSignal }) => {
      callCount += 1;
      if (callCount === 1) {
        oldListSignal = opts?.signal;
        return oldListDeferred.promise;
      }
      return newListDeferred.promise;
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={SESSION_U1}
          conversationId="conv-1"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{ 'u1-task': { kind: 'executor_task', deviceId: 'dev-1', description: 'U1占位' } }}
        />,
      );
      await flushMicrotasks();
    });
    expect(oldListSignal?.aborted).toBe(false);

    // 账号退出（session=null）→ 立刻中止旧请求
    await act(async () => {
      tree.update(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={null}
          conversationId=""
          runningTasks={{}}
        />,
      );
      await flushMicrotasks();
    });
    expect(oldListSignal?.aborted).toBe(true);

    // 切到新账号 U2 并关闭后重开
    await act(async () => {
      tree.update(
        <BackgroundTasksSheet
          visible={false}
          onClose={jest.fn()}
          session={SESSION_U2}
          conversationId="conv-u2"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{ 'u2-task': { kind: 'executor_task', deviceId: 'dev-1', description: 'U2任务' } }}
        />,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      tree.update(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={SESSION_U2}
          conversationId="conv-u2"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{ 'u2-task': { kind: 'executor_task', deviceId: 'dev-1', description: 'U2任务' } }}
        />,
      );
      await flushMicrotasks();
    });

    // 先让 U2 新请求落地，再让 U1 旧请求晚到返回 → 绝不覆盖 U2
    await act(async () => {
      newListDeferred.resolve({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        tasks: [{ task_id: 'u2-task', conversation_id: 'conv-u2', description: 'U2实况', status: 'running' }],
      });
      await flushMicrotasks();
    });
    await act(async () => {
      oldListDeferred.resolve({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        tasks: [{ task_id: 'u2-task', conversation_id: 'conv-u2', description: '来自U1的脏数据', status: 'running' }],
      });
      await flushMicrotasks();
    });
    const txt = collectAllText(tree);
    expect(txt).toContain('U2实况');
    expect(txt).not.toContain('来自U1的脏数据');

    await act(async () => {
      tree.unmount();
    });
  });

  test('读取失败明确标错误/状态未知，清空旧列表与旧详情，绝不把过时状态说成当前状态；角标与列表条数严格一致', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'MacBook Pro', online: true }],
    });
    mockGetBgTasks.mockResolvedValueOnce({
      ok: true,
      device_id: 'dev-1',
      device_name: 'MacBook Pro',
      online: true,
      tasks: [
        {
          task_id: 'exec-1',
          conversation_id: 'conv-1',
          description: '跑全量单测',
          command: 'npm test',
          status: 'running',
          runtime_seconds: 75,
        },
        // 即使执行端额外返回未在权威 inbox 里的任务，也不得平白增加额外项
        {
          task_id: 'extra-not-in-inbox',
          conversation_id: 'conv-1',
          description: '游离任务不应出现',
          status: 'running',
        },
      ],
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={SESSION_U1}
          conversationId="conv-1"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{
            'exec-1': { kind: 'executor_task', deviceId: 'dev-1', description: '跑全量单测' },
            'flops:child-1': { kind: CLOUD_KIND, status: 'running', title: '子对话调研' },
          }}
        />,
      );
      await flushMicrotasks();
    });

    const initialText = collectAllText(tree);
    expect(initialText).toContain('后台任务 (2)');
    expect(initialText).toContain('跑全量单测');
    expect(initialText).toContain('子对话调研');
    expect(initialText).not.toContain('游离任务不应出现');
    expect(initialText).toContain('已跑 1m15s');

    // 下一次刷新失败 → 清掉旧列表快照，显示错误横幅并把 exec-1 标为读取失败/状态未知（不再假称「已跑 1m15s / 运行中」）
    mockGetBgTasks.mockRejectedValueOnce(new Error('network down'));
    await act(async () => {
      pressByTestId(tree, 'background-tasks-refresh-button');
      await flushMicrotasks();
    });
    expect(findHostByTestId(tree, 'background-tasks-error-banner')).toHaveLength(1);
    const errListText = collectAllText(tree);
    expect(errListText).toContain('读取失败');
    expect(errListText).toContain('状态未知');
    expect(errListText).not.toContain('已跑 1m15s');

    // 恢复正常后再进入详情，模拟详情第一次成功、第二次刷新失败 → 不得残留旧日志冒充当前输出
    mockGetBgTasks.mockResolvedValueOnce({
      ok: true,
      device_id: 'dev-1',
      device_name: 'MacBook Pro',
      online: true,
      tasks: [
        { task_id: 'exec-1', conversation_id: 'conv-1', description: '跑全量单测', command: 'npm test', status: 'running' },
      ],
    });
    await act(async () => {
      pressByTestId(tree, 'background-tasks-refresh-button');
      await flushMicrotasks();
    });
    mockGetBgTaskDetail.mockResolvedValueOnce({
      ok: true,
      device_id: 'dev-1',
      device_name: 'MacBook Pro',
      online: true,
      log_tail_supported: true,
      task: { task_id: 'exec-1', description: '跑全量单测', command: 'npm test', status: 'running', log_tail: 'OLD_FRESH_LOG' },
    });
    await act(async () => {
      pressByTestId(tree, 'background-task-row-exec-1');
      await flushMicrotasks();
    });
    expect(collectAllText(tree)).toContain('OLD_FRESH_LOG');

    mockGetBgTaskDetail.mockRejectedValueOnce(new Error('detail rpc timeout'));
    await act(async () => {
      pressByTestId(tree, 'background-tasks-refresh-button');
      await flushMicrotasks();
    });
    expect(findHostByTestId(tree, 'background-task-detail-error')).toHaveLength(1);
    const errDetailText = collectAllText(tree);
    expect(errDetailText).toContain('状态未知');
    expect(errDetailText).toContain('detail rpc timeout');
    expect(errDetailText).not.toContain('OLD_FRESH_LOG');

    await act(async () => {
      tree.unmount();
    });
  });
});
