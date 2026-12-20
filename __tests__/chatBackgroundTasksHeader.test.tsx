/**
 * 对话页右上角「后台任务」入口按钮 + BackgroundTasksSheet + inbox SSE 真实数据流测试：
 * - 任务出现 / 数量递增 / 部分完成 / 全部完成消失（含云端任务与执行端任务）
 * - 角标数字封顶（99+）、右下角定位、无 emoji、无障碍说明
 * - 点击打开 BackgroundTasksSheet，拉取真实执行端任务/云端任务/兜底任务，点进详情查看日志尾部
 * - 编辑器（协同工作区）存在 / 不存在时的按钮数量（3 按钮 vs 2 按钮 vs 1 按钮）、长标题与窄屏、iOS/Android
 */
import React from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  CLOUD_KIND,
  formatBackgroundTaskBadgeCount,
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

const SESSION = { user_id: 'u1', server_base_url: 'https://flops.test/', access_token: 'tok' };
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

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function collectAllText(tree: TestRenderer.ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? '')))
    .join(' ');
}

describe('backgroundTasks reducer & badge formatting', () => {
  test('任务出现、数量递增、部分完成、全部完成消失（含 cloud_background 与单域 null 容错）', () => {
    let state = reduceInboxBackgroundTasks({}, {
      type: 'inbox_snapshot',
      tasks: { c1: ['t1'] },
      cloud_revision: '10',
      cloud_tasks: {
        c1: { 'flops:sub1': { kind: CLOUD_KIND, status: 'running', title: '子研究' } },
      },
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(2);

    // 新增一个执行端任务 → 3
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

    // 单域 cloud_tasks=null 不覆盖既有云端任务，也不误清空执行端任务
    state = reduceInboxBackgroundTasks(state, {
      type: 'inbox_snapshot',
      tasks: { c1: ['t1', 't2'] },
      cloud_tasks: null,
      cloud_revision: '10',
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(3);
    expect(state.c1?.t2?.description).toBe('运行编译');

    // 过期 cloud_revision 被忽略
    state = reduceInboxBackgroundTasks(state, {
      type: 'cloud_background',
      cloud_revision: '09',
      cloud_tasks: {},
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(3);

    // 执行端任务 t1 退出 → 2
    state = reduceInboxBackgroundTasks(state, {
      type: 'task_status',
      conversation_id: 'c1',
      task_id: 't1',
      status: 'exited',
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(2);

    // 云端任务完成（高 revision 空表）+ t2 被终止 → 0（整桶清除）
    state = reduceInboxBackgroundTasks(state, {
      type: 'cloud_background',
      cloud_revision: '11',
      cloud_tasks: {},
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(1);
    state = reduceInboxBackgroundTasks(state, {
      type: 'task_status',
      conversation_id: 'c1',
      task_id: 't2',
      status: 'killed',
    });
    expect(state.c1).toBeUndefined();
  });

  test('角标数字封顶：0/负数为空，1..99 原样，>=100 封顶 99+', () => {
    expect(formatBackgroundTaskBadgeCount(0)).toBe('');
    expect(formatBackgroundTaskBadgeCount(-3)).toBe('');
    expect(formatBackgroundTaskBadgeCount(1)).toBe('1');
    expect(formatBackgroundTaskBadgeCount(9)).toBe('9');
    expect(formatBackgroundTaskBadgeCount(99)).toBe('99');
    expect(formatBackgroundTaskBadgeCount(100)).toBe('99+');
    expect(formatBackgroundTaskBadgeCount(420)).toBe('99+');
  });
});

describe('ChatBackgroundTasksButton', () => {
  beforeEach(() => {
    mockIsDark = false;
  });

  test('数量为 0 时不渲染按钮', () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<ChatBackgroundTasksButton count={0} onPress={jest.fn()} />);
    });
    expect(tree.toJSON()).toBeNull();
  });

  test('数量 > 0 时渲染时钟图标 + 右下角清晰角标 + 无障碍说明 + 无 emoji，点击回调触发', () => {
    const onPress = jest.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<ChatBackgroundTasksButton count={3} onPress={onPress} />);
    });

    const slot = tree.root.findByProps({ testID: 'chat-bg-tasks-button-slot' });
    expect(slot.props.accessibilityRole).toBe('button');
    expect(slot.props.accessibilityLabel).toBe('后台任务，3 个运行中');
    expect(slot.props.accessibilityHint).toBe('点按查看当前对话的后台任务');
    expect(slot.props.accessibilityValue).toEqual({ text: '3' });

    const badge = tree.root.findByProps({ testID: 'chat-bg-tasks-badge' });
    expect(badge.props.pointerEvents).toBe('none');
    expect(badge.props.accessibilityElementsHidden).toBe(true);
    expect(badge.props.importantForAccessibility).toBe('no-hide-descendants');
    const badgeStyle = StyleSheet.flatten(badge.props.style);
    expect(badgeStyle.position).toBe('absolute');
    expect(typeof badgeStyle.bottom).toBe('number');
    expect(typeof badgeStyle.right).toBe('number');
    expect(badgeStyle.top).toBeUndefined();

    const text = collectAllText(tree);
    expect(text).toContain('3');
    expect(EMOJI_RE.test(text)).toBe(false);

    const btn = tree.root.findByProps({ testID: 'mock-animated-circle-btn' });
    expect(btn.props.iosSfSymbol?.name).toBe('clock');
    act(() => {
      btn.props.onPress();
    });
    expect(onPress).toHaveBeenCalledTimes(1);

    // 数量增至 120 → 封顶 99+；回到 0 → 卸载消失
    act(() => {
      tree.update(<ChatBackgroundTasksButton count={120} onPress={onPress} />);
    });
    expect(collectAllText(tree)).toContain('99+');
    expect(tree.root.findByProps({ testID: 'chat-bg-tasks-button-slot' }).props.accessibilityLabel).toBe(
      '后台任务，120 个运行中',
    );

    act(() => {
      tree.update(<ChatBackgroundTasksButton count={0} onPress={onPress} />);
    });
    expect(tree.toJSON()).toBeNull();
  });

  test('模拟对话页顶栏：编辑器存在(3 按钮) / 不存在(2 按钮) / 0 任务(保留原按钮) 及长标题窄屏防挤压', () => {
    const onOpenBg = jest.fn();
    const onOpenEditor = jest.fn();
    const onOpenMenu = jest.fn();

    function MockChatHeader({
      hasEditor,
      bgCount,
      title,
    }: {
      hasEditor: boolean;
      bgCount: number;
      title: string;
    }) {
      return (
        <View testID="top-bar" style={{ flexDirection: 'row', alignItems: 'center', width: 320 }}>
          <View testID="left-btn" style={{ width: 48, height: 48 }} />
          <View testID="chat-header-title" style={{ flex: 1, minWidth: 0 }}>
            <Text testID="chat-header-title-text" numberOfLines={1} ellipsizeMode="tail">
              {title}
            </Text>
          </View>
          <View
            testID="chat-header-right-actions"
            style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}
          >
            {bgCount > 0 ? <ChatBackgroundTasksButton count={bgCount} onPress={onOpenBg} /> : null}
            {hasEditor ? (
              <TouchableOpacity testID="editor-entry-btn" onPress={onOpenEditor} />
            ) : null}
            <TouchableOpacity testID="conv-menu-btn" onPress={onOpenMenu} />
          </View>
        </View>
      );
    }

    let tree!: TestRenderer.ReactTestRenderer;
    // 1) 有编辑器 + 有后台任务 → 3 个独立可点按钮
    act(() => {
      tree = TestRenderer.create(
        <MockChatHeader
          hasEditor
          bgCount={2}
          title="这是一个非常非常长的移动端对话标题用于验证窄屏下不会遮挡右上角三个按钮"
        />,
      );
    });
    expect(findHostByTestId(tree, 'chat-bg-tasks-button-slot')).toHaveLength(1);
    expect(findHostByTestId(tree, 'editor-entry-btn')).toHaveLength(1);
    expect(findHostByTestId(tree, 'conv-menu-btn')).toHaveLength(1);
    const titleWrap = findHostByTestId(tree, 'chat-header-title')[0];
    expect(StyleSheet.flatten(titleWrap.props.style)).toMatchObject({ flex: 1, minWidth: 0 });
    const titleText = findHostByTestId(tree, 'chat-header-title-text')[0];
    expect(titleText.props.numberOfLines).toBe(1);
    expect(titleText.props.ellipsizeMode).toBe('tail');
    const rightSlot = findHostByTestId(tree, 'chat-header-right-actions')[0];
    expect(StyleSheet.flatten(rightSlot.props.style)).toMatchObject({ flexShrink: 0 });

    // 三个按钮各自触摸互不干扰
    act(() => {
      pressByTestId(tree, 'mock-animated-circle-btn');
      pressByTestId(tree, 'editor-entry-btn');
      pressByTestId(tree, 'conv-menu-btn');
    });
    expect(onOpenBg).toHaveBeenCalledTimes(1);
    expect(onOpenEditor).toHaveBeenCalledTimes(1);
    expect(onOpenMenu).toHaveBeenCalledTimes(1);

    // 2) 无编辑器 + 有后台任务 → 2 个按钮（后台任务 + 菜单）
    act(() => {
      tree.update(<MockChatHeader hasEditor={false} bgCount={1} title="普通对话" />);
    });
    expect(findHostByTestId(tree, 'chat-bg-tasks-button-slot')).toHaveLength(1);
    expect(findHostByTestId(tree, 'editor-entry-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'conv-menu-btn')).toHaveLength(1);

    // 3) 有编辑器 + 0 后台任务 → 仅既有 2 按钮，后台任务按钮消失
    act(() => {
      tree.update(<MockChatHeader hasEditor bgCount={0} title="普通对话" />);
    });
    expect(findHostByTestId(tree, 'chat-bg-tasks-button-slot')).toHaveLength(0);
    expect(findHostByTestId(tree, 'editor-entry-btn')).toHaveLength(1);
    expect(findHostByTestId(tree, 'conv-menu-btn')).toHaveLength(1);
  });
});

describe('BackgroundTasksSheet', () => {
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

  test('打开面板拉取本对话执行端任务 + 云端任务 + 外部等待兜底，点击进入详情看日志尾部，完成后转空态（iOS/Android）', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'MacBook Pro', online: true }],
    });
    mockGetBgTasks.mockResolvedValue({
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
          cwd: '/repo',
          status: 'running',
          runtime_seconds: 75,
        },
        {
          task_id: 'exec-other',
          conversation_id: 'conv-other',
          description: '其它对话任务',
          status: 'running',
        },
      ],
    });
    mockGetBgTaskDetail.mockResolvedValue({
      ok: true,
      device_id: 'dev-1',
      device_name: 'MacBook Pro',
      online: true,
      log_tail_supported: true,
      task: {
        task_id: 'exec-1',
        conversation_id: 'conv-1',
        description: '跑全量单测',
        command: 'npm test',
        cwd: '/repo',
        status: 'running',
        runtime_seconds: 80,
        log_tail: 'PASS __tests__/a.test.ts\nPASS __tests__/b.test.ts',
      },
    });

    const onClose = jest.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BackgroundTasksSheet
          visible
          onClose={onClose}
          session={SESSION}
          conversationId="conv-1"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{
            'exec-1': { kind: 'executor_task', deviceId: 'dev-1', description: '跑全量单测' },
            'flops:child-1': { kind: CLOUD_KIND, status: 'running', title: '子对话调研' },
            xw_wait_9: { kind: 'executor_task', description: '等待网页回调' },
          }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockPresent).toHaveBeenCalledTimes(1);
    expect(mockGetDevices).toHaveBeenCalledWith(SESSION);
    expect(mockGetBgTasks).toHaveBeenCalledWith(SESSION, 'dev-1', { runningOnly: true });

    // 本对话执行端任务 + 云端任务 + 外部等待均展示，其它对话任务被过滤掉
    const listText = collectAllText(tree);
    expect(listText).toContain('后台任务 (3)');
    expect(listText).toContain('跑全量单测');
    expect(listText).toContain('子对话调研');
    expect(listText).toContain('等待网页回调');
    expect(listText).not.toContain('其它对话任务');
    expect(listText).toContain('关闭'); // Android 文案
    expect(EMOJI_RE.test(listText)).toBe(false);

    // 点击执行端任务 → 进入详情页并读取日志尾部
    const execRow = tree.root.findByProps({ testID: 'background-task-row-exec-1' });
    await act(async () => {
      execRow.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledWith(SESSION, 'dev-1', 'exec-1', { tailBytes: 16384 });
    expect(findHostByTestId(tree, 'background-task-detail-view')).toHaveLength(1);
    const detailText = collectAllText(tree);
    expect(detailText).toContain('npm test');
    expect(detailText).toContain('PASS __tests__/b.test.ts');

    // 返回列表
    await act(async () => {
      pressByTestId(tree, 'background-tasks-back-button');
    });
    expect(findHostByTestId(tree, 'background-task-detail-view')).toHaveLength(0);

    // 所有任务完成后列表平滑切到空态
    mockGetBgTasks.mockResolvedValue({
      ok: true,
      device_id: 'dev-1',
      device_name: 'MacBook Pro',
      online: true,
      tasks: [],
    });
    await act(async () => {
      tree.update(
        <BackgroundTasksSheet
          visible
          onClose={onClose}
          session={SESSION}
          conversationId="conv-1"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{}}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(findHostByTestId(tree, 'background-tasks-empty')).toHaveLength(1);
    expect(collectAllText(tree)).toContain('当前对话暂无运行中的后台任务');

    await act(async () => {
      tree.unmount();
    });
  });

  test('iOS 平台关闭按钮文案为「完成」，且关闭回调正常工作', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    mockGetDevices.mockResolvedValue({ devices: [] });
    const onClose = jest.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BackgroundTasksSheet
          visible
          onClose={onClose}
          session={SESSION}
          conversationId="conv-1"
          runningTasks={{}}
        />,
      );
      await Promise.resolve();
    });
    expect(collectAllText(tree)).toContain('完成');
    act(() => {
      pressByTestId(tree, 'background-tasks-close-button');
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      tree.unmount();
    });
  });
});
