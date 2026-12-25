/**
 * 对话页右上角「后台任务」入口按钮 + BackgroundTasksSheet + inbox SSE 真实数据流测试：
 * - 任务出现 / 数量递增 / 部分完成 / 全部完成消失（含云端任务与执行端任务）
 * - 快照仅有 ID 或无服务端时间时，绝不捏造客户端收到时间作为 startedAt
 * - 角标数字封顶（99+）、右下角定位、无 emoji、无障碍说明
 * - 角标与面板严格 1:1 一致（以权威 inbox runningTasks 为唯一条目集，不平白增加额外项）
 * - 读取失败明确标为错误/状态未知，清空旧快照，绝不把旧列表/旧详情当成当前状态
 * - 假时钟生命周期与竞态验证：
 *   1) 手动刷新列表后单轮询链持续恢复，绝不停摆也不产生双定时器；
 *   2) 详情连续 ok:false / 抛错 2+ 次后按指数退避继续重试，恢复后回到 3s 正常轮询，终态停止；
 *   3) 列表连续失败按退避重试并在恢复后回到 10s；
 *   4) 切 session 时绝不用新 session 向旧选中任务多发详情请求；
 *   5) 切会话/退出/关闭重开/并发手动刷新均立即 abort 并清理全部定时器（无定时器泄漏）。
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
import {
  BackgroundTasksSheet,
  DETAIL_POLL_MS,
  LIST_POLL_MS,
  REQUEST_TIMEOUT_MS,
  detailBackoffDelayMs,
  listBackoffDelayMs,
} from '../src/components/BackgroundTasksSheet';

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
    AnimatedCircleButton: ({ children, onPress, style, iosSfSymbol, iosForceWorklet, pressOpacity }: any) =>
      ReactLib.createElement(
        TO,
        { testID: 'mock-animated-circle-btn', onPress, style, iosSfSymbol, iosForceWorklet, pressOpacity },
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
  for (let i = 0; i < 8; i += 1) {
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

    state = reduceInboxBackgroundTasks(state, {
      type: 'task_status',
      conversation_id: 'c1',
      task_id: 't2',
      status: 'running',
      device_id: 'dev-mac',
      description: '运行编译',
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(3);
    expect(state.c1?.t2?.startedAt).toBeUndefined();

    state = reduceInboxBackgroundTasks(state, {
      type: 'task_status',
      conversation_id: 'c1',
      task_id: 't3',
      status: 'running',
      started_at: '2026-12-20T08:00:00Z',
    });
    expect(state.c1?.t3?.startedAt).toBe('2026-12-20T08:00:00Z');

    state = reduceInboxBackgroundTasks(state, {
      type: 'inbox_snapshot',
      tasks: { c1: ['t1', 't2'] },
      cloud_tasks: null,
      cloud_revision: '10',
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(3);

    state = reduceInboxBackgroundTasks(state, {
      type: 'cloud_background',
      cloud_revision: '09',
      cloud_tasks: {},
    });
    expect(Object.keys(state.c1 || {})).toHaveLength(3);

    state = reduceInboxBackgroundTasks(state, { type: 'task_status', conversation_id: 'c1', task_id: 't1', status: 'exited' });
    state = reduceInboxBackgroundTasks(state, { type: 'task_status', conversation_id: 'c1', task_id: 't2', status: 'killed' });
    state = reduceInboxBackgroundTasks(state, { type: 'cloud_background', cloud_revision: '11', cloud_tasks: {} });
    expect(state.c1).toBeUndefined();
  });

  test('权威 inbox 对账：角标与面板严格 1:1，失败标为读取失败/状态未知', () => {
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
        task: { task_id: 'orphan-extra', conversation_id: 'c1', description: '游离任务', status: 'running' },
      },
    ];

    const reconciled = reconcileConversationBackgroundTasks(runningTasks, extraExecutorRows, {
      convId: 'c1',
      onlineIds: ['dev-1'],
      stateByDev: { 'dev-1': { data: { ok: true, tasks: [] }, error: null, loading: false } },
    });
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].inboxTaskId).toBe('exec-1');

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

  test('胶囊内默认形态：统一 44×48 触摸区+左补 4pt 圆心对齐+中性纯文字数量（1位/2位/99+）+按压变浅(0.52)，覆盖浅/暗主题与 iOS26/旧iOS/Android', () => {
    const appColors = require('../src/theme/appColors');
    const { HEADER_CAPSULE_ICON_PRESS_OPACITY } = require('../src/theme/layout');
    expect(HEADER_CAPSULE_ICON_PRESS_OPACITY).toBe(0.52);
    const onPress = jest.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<ChatBackgroundTasksButton count={0} onPress={onPress} />);
    });
    expect(tree.toJSON()).toBeNull();

    // 1) 浅色主题 + 旧 iOS / Android 胶囊内格（统一 44×48，外层无 paddingLeft 避免与内层双倍叠加，传 pressOpacity=0.52）
    act(() => {
      tree.update(<ChatBackgroundTasksButton count={3} onPress={onPress} />);
    });
    const slot = tree.root.findByProps({ testID: 'chat-bg-tasks-button-slot' });
    expect(slot.props.accessible).toBeUndefined();
    const btn = tree.root.findByProps({ testID: 'chat-bg-tasks-button' });
    expect(btn.props.accessibilityRole).toBe('button');
    expect(btn.props.accessibilityLabel).toBe('后台任务，3 个运行中');
    expect(btn.props.accessibilityHint).toBe('点按查看当前对话的后台任务');
    expect(btn.props.accessibilityValue).toEqual({ text: '3' });

    const circleBtn = tree.root.findByProps({ testID: 'mock-animated-circle-btn' });
    expect(circleBtn.props.iosForceWorklet).toBe(true);
    expect(circleBtn.props.pressOpacity).toBe(HEADER_CAPSULE_ICON_PRESS_OPACITY);
    const segStyle = StyleSheet.flatten(circleBtn.props.style);
    expect(segStyle.width).toBe(44);
    expect(segStyle.height).toBe(48);
    expect(segStyle.paddingLeft).toBeUndefined();
    expect(segStyle.backgroundColor).toBeUndefined();
    expect(segStyle.shadowOpacity).toBeUndefined();
    expect(segStyle.borderRadius).toBeUndefined();
    const innerBtnStyle = StyleSheet.flatten(btn.props.style);
    expect(innerBtnStyle.width).toBe(44);
    expect(innerBtnStyle.paddingLeft).toBe(4);

    // 数量锚定在 20×20 图标定位盒内部（紧贴时钟右下外沿，随图标同步按压变浅与缩放，且无圆圈背景/描边）
    const cluster = tree.root.findByProps({ testID: 'chat-bg-tasks-icon-cluster' });
    expect(StyleSheet.flatten(cluster.props.style)).toMatchObject({
      position: 'relative',
      width: 20,
      height: 20,
    });
    const icon = cluster.findByType('Ionicons' as any);
    expect(icon.props.color).toBe(appColors.lightColors.textSecondary);
    const badge = cluster.findByProps({ testID: 'chat-bg-tasks-badge' });
    const badgeStyle = StyleSheet.flatten(badge.props.style);
    expect(badgeStyle.position).toBe('absolute');
    expect(badgeStyle.left).toBe(17);
    expect(badgeStyle.bottom).toBe(-4);
    expect(badgeStyle.backgroundColor).toBeUndefined();
    expect(badgeStyle.borderRadius).toBeUndefined();
    expect(badgeStyle.borderWidth).toBeUndefined();
    expect(badge.props.pointerEvents).toBe('none');
    expect(badge.props.accessibilityElementsHidden).toBe(true);
    const badgeText = tree.root.findByProps({ testID: 'chat-bg-tasks-badge-text' });
    expect(StyleSheet.flatten(badgeText.props.style).color).toBe(
      appColors.lightColors.textSecondary,
    );
    expect(EMOJI_RE.test(collectAllText(tree))).toBe(false);

    act(() => {
      circleBtn.props.onPress();
    });
    expect(onPress).toHaveBeenCalledTimes(1);

    // 2) 两位数（12）：left=16, bottom=-5，保持在 44×48 格内且不压时钟笔画
    act(() => {
      tree.update(<ChatBackgroundTasksButton count={12} onPress={onPress} useSystemPress />);
    });
    const twoDigitStyle = StyleSheet.flatten(
      tree.root.findByProps({ testID: 'chat-bg-tasks-badge' }).props.style,
    );
    expect(twoDigitStyle.left).toBe(16);
    expect(twoDigitStyle.bottom).toBe(-5);
    expect(collectAllText(tree)).toContain('12');

    // 3) 暗色主题 + iOS 26 Liquid Glass + 99+ 封顶（Pressable 按下变浅至 0.52，松开恢复，时钟与数量同步）
    mockIsDark = true;
    act(() => {
      tree.update(<ChatBackgroundTasksButton count={120} onPress={onPress} useSystemPress />);
    });
    expect(tree.root.findAllByProps({ testID: 'mock-animated-circle-btn' })).toHaveLength(0);
    const glassBtn = tree.root.findByProps({ testID: 'chat-bg-tasks-button' });
    expect(glassBtn.props.accessibilityRole).toBe('button');
    expect(glassBtn.props.accessibilityLabel).toBe('后台任务，120 个运行中');
    expect(glassBtn.props.accessibilityValue).toEqual({ text: '120' });
    const pressableInst = tree.root.findAll(
      (n) => n.props?.testID === 'chat-bg-tasks-button' && typeof n.props?.style === 'function',
    )[0];
    expect(pressableInst).toBeDefined();
    const restStyle = StyleSheet.flatten(pressableInst.props.style({ pressed: false }));
    const pressedStyle = StyleSheet.flatten(pressableInst.props.style({ pressed: true }));
    expect(restStyle.width).toBe(44);
    expect(restStyle.height).toBe(48);
    expect(restStyle.paddingLeft).toBe(4);
    expect(restStyle.backgroundColor).toBeUndefined();
    expect(restStyle.opacity).toBeUndefined();
    expect(pressedStyle.width).toBe(44);
    expect(pressedStyle.height).toBe(48);
    expect(pressedStyle.opacity).toBe(HEADER_CAPSULE_ICON_PRESS_OPACITY);
    expect(pressedStyle.backgroundColor).toBeUndefined();
    const hostGlassBtn = findHostByTestId(tree, 'chat-bg-tasks-button')[0];
    expect(StyleSheet.flatten(hostGlassBtn.props.style).opacity).toBeUndefined();
    expect(tree.root.findByType('Ionicons' as any).props.color).toBe(
      appColors.darkColors.textSecondary,
    );
    const darkBadge = tree.root.findByProps({ testID: 'chat-bg-tasks-badge' });
    const darkBadgeStyle = StyleSheet.flatten(darkBadge.props.style);
    expect(darkBadgeStyle.backgroundColor).toBeUndefined();
    expect(darkBadgeStyle.borderRadius).toBeUndefined();
    expect(darkBadgeStyle.left).toBe(15);
    expect(darkBadgeStyle.bottom).toBe(-6);
    const darkBadgeTextStyle = StyleSheet.flatten(
      tree.root.findByProps({ testID: 'chat-bg-tasks-badge-text' }).props.style,
    );
    expect(darkBadgeTextStyle.color).toBe(appColors.darkColors.textSecondary);
    expect(darkBadgeTextStyle.fontSize).toBe(9.5);
    expect(collectAllText(tree)).toContain('99+');
    act(() => {
      glassBtn.props.onPress();
    });
    expect(onPress).toHaveBeenCalledTimes(2);

    // 4) 独立圆钮变体（variant="circle"）维持 48×48 且不启用胶囊 pressOpacity
    act(() => {
      tree.update(<ChatBackgroundTasksButton count={2} onPress={onPress} variant="circle" />);
    });
    const standaloneCircle = tree.root.findByProps({ testID: 'mock-animated-circle-btn' });
    expect(standaloneCircle.props.pressOpacity).toBeUndefined();
    expect(StyleSheet.flatten(standaloneCircle.props.style).width).toBe(48);

    act(() => {
      tree.update(<ChatBackgroundTasksButton count={0} onPress={onPress} useSystemPress />);
    });
    expect(tree.toJSON()).toBeNull();
  });

  test('ChatScreen 右上角胶囊视觉等距与交互契约：3格严格等距(42/42)、2格对称(24/64)、折叠态居中(24)、全44×48热区、无竖线、今日页不变', () => {
    const fs = require('fs');
    const path = require('path');
    const { HEADER_CIRCLE_BTN_SIZE } = require('../src/theme/layout');
    const chatSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/screens/ChatScreen.tsx'),
      'utf8',
    );
    const stylesSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/screens/chat/ChatScreen.styles.ts'),
      'utf8',
    );
    const todaySrc = fs.readFileSync(
      path.resolve(__dirname, '../src/screens/TodayScreen.tsx'),
      'utf8',
    );

    // 1) 几何等距验证（与 ChatScreen.tsx / ChatScreen.styles.ts 常量完全一致）
    const slotW = HEADER_CIRCLE_BTN_SIZE - 4; // 44
    const endPad = 4;
    const capRadius = HEADER_CIRCLE_BTN_SIZE / 2; // 24
    expect(slotW).toBeGreaterThanOrEqual(44);

    // 3 格（时钟 + 编辑器 + ⋯）：总宽 132，中心 24 / 66 / 108，间距 42 === 42
    const w3 = slotW * 3;
    const cClock3 = endPad + (slotW - endPad) / 2;
    const cCollab3 = slotW + slotW / 2;
    const cMore3 = slotW * 2 + (slotW - endPad) / 2;
    expect(cClock3).toBe(capRadius);
    expect(w3 - cMore3).toBe(capRadius);
    expect(cCollab3 - cClock3).toBe(cMore3 - cCollab3);
    expect(cCollab3 - cClock3).toBe(42);

    // 2 格（时钟 + ⋯ 或 编辑器 + ⋯）：总宽 88，中心 24 / 64，两端距边缘严格对称 24 / 24
    const w2 = slotW * 2;
    const cLeft2 = endPad + (slotW - endPad) / 2;
    const cMore2 = slotW + (slotW - endPad) / 2;
    expect(cLeft2).toBe(capRadius);
    expect(w2 - cMore2).toBe(capRadius);
    expect(cMore2 - cLeft2).toBe(40);

    // 1 格折叠态（collab open, progress=0, 总宽 48, justifyContent: flex-end）：⋯ 格在 x=4..48，中心 24 精准居中
    const w1 = HEADER_CIRCLE_BTN_SIZE;
    const cMore1 = (w1 - slotW) + (slotW - endPad) / 2;
    expect(cMore1).toBe(capRadius);

    // 2) ChatScreen.tsx 与 ChatScreen.styles.ts 源码契约一致
    expect(chatSrc).toContain('const HEADER_CAPSULE_SLOT_WIDTH = HEADER_CIRCLE_BTN_SIZE - 4;');
    expect(chatSrc).toContain('const HEADER_CAPSULE_TWO_BTN_WIDTH = HEADER_CAPSULE_SLOT_WIDTH * 2;');
    expect(chatSrc).toContain('const HEADER_CAPSULE_THREE_BTN_WIDTH = HEADER_CAPSULE_SLOT_WIDTH * 3;');
    expect(chatSrc).toContain('styles.headerCapsuleSegmentStartPad');
    expect(chatSrc).toContain('styles.headerCapsuleSegmentEndPad');
    expect(chatSrc).toContain('const headerCapsuleMode = collabPresumedAvailable || bgTasksMounted;');
    expect(chatSrc).toContain('testID="chat-header-bg-tasks-slot"');
    expect(chatSrc).toContain('computeChatHeaderCapsuleWidth');
    expect(chatSrc).toContain('useReducedMotion()');
    expect(chatSrc).toContain(
      'const headerMultiButtonCapsule = hasBgTasks || (collabPresumedAvailable && collabDismissed);',
    );

    const rightSlotMatch = chatSrc.match(
      /testID="chat-header-right-actions"[\s\S]*?<\/View>/,
    );
    expect(rightSlotMatch?.[0]).toBeDefined();
    expect(rightSlotMatch?.[0]).toContain('{headerActions}');
    expect(rightSlotMatch?.[0]).not.toContain('ChatBackgroundTasksButton');

    // 3) 对话页胶囊无竖线分界，且今日页原分隔线不变
    expect(chatSrc).not.toContain('headerCapsuleDivider');
    expect(stylesSrc).not.toContain('headerCapsuleDivider');
    expect(todaySrc).toContain('headerCapsuleDivider');

    const capsuleContentMatch = chatSrc.match(
      /const headerCapsuleContent = \([\s\S]*?\);/,
    );
    expect(capsuleContentMatch?.[0]).toBeDefined();
    const bgIdx = capsuleContentMatch![0].indexOf('{bgTasksEntryNode}');
    const collabIdx = capsuleContentMatch![0].indexOf('{collabEntryNode}');
    const menuIdx = capsuleContentMatch![0].indexOf('{convMenuTrigger}');
    expect(bgIdx).toBeGreaterThan(-1);
    expect(collabIdx).toBeGreaterThan(bgIdx);
    expect(menuIdx).toBeGreaterThan(collabIdx);

    // 4) 多按钮胶囊内各入口独立按压变浅（单独圆钮不变）
    expect(chatSrc).toContain('pressed && styles.headerCapsuleIconPressed');
    expect(chatSrc).toContain('pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}');
    expect(chatSrc).toContain(
      'pressOpacity={headerMultiButtonCapsule ? HEADER_CAPSULE_ICON_PRESS_OPACITY : undefined}',
    );
    expect(chatSrc).toContain(
      'headerMultiButtonCapsule && conversationId && convMenuCapsulePressed',
    );
    expect(stylesSrc).toContain('headerCapsuleSegmentStartPad');
    expect(stylesSrc).toContain('headerCapsuleSegmentEndPad');
    expect(stylesSrc).toContain('headerCapsuleIconPressed');
    expect(stylesSrc).not.toMatch(/headerRightSlot:\s*\{[^}]*gap:/);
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

    act(() => {
      tree.update(<MockChatHeader hasEditor bgCount={0} title="普通对话" />);
    });
    expect(findHostByTestId(tree, 'chat-bg-tasks-button-slot')).toHaveLength(0);
    expect(findHostByTestId(tree, 'editor-entry-btn')).toHaveLength(1);
  });
});

describe('BackgroundTasksSheet 假时钟轮询生命周期、连续失败恢复与竞态隔离', () => {
  const origOS = Platform.OS;

  let activePollingTimers: Set<ReturnType<typeof setTimeout>>;
  let origSetTimeout: typeof setTimeout;
  let origClearTimeout: typeof clearTimeout;

  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate'],
    });
    activePollingTimers = new Set();
    origSetTimeout = global.setTimeout;
    origClearTimeout = global.clearTimeout;
    global.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
      if (typeof delay === 'number' && delay >= 1000) {
        let handle!: ReturnType<typeof setTimeout>;
        handle = origSetTimeout(
          (...a: unknown[]) => {
            activePollingTimers.delete(handle);
            fn(...a);
          },
          delay,
          ...rest,
        );
        activePollingTimers.add(handle);
        return handle;
      }
      return origSetTimeout(fn, delay, ...rest);
    }) as typeof setTimeout;
    global.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
      activePollingTimers.delete(handle);
      return origClearTimeout(handle);
    }) as typeof clearTimeout;
    mockPresent.mockReset();
    mockDismiss.mockReset();
    mockGetDevices.mockReset();
    mockGetBgTasks.mockReset();
    mockGetBgTaskDetail.mockReset();
  });

  afterEach(() => {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    jest.clearAllTimers();
    jest.useRealTimers();
    Object.defineProperty(Platform, 'OS', { configurable: true, value: origOS });
  });

  test('手动刷新列表后保持单一轮询链继续自动刷新，并发手动刷新不叠双链且关闭后零定时器残留', async () => {
    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'Mac', online: true }],
    });
    mockGetBgTasks.mockResolvedValue({
      ok: true,
      device_id: 'dev-1',
      device_name: 'Mac',
      online: true,
      tasks: [{ task_id: 'exec-1', conversation_id: 'conv-1', description: '编译', status: 'running' }],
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
          runningTasks={{ 'exec-1': { kind: 'executor_task', deviceId: 'dev-1', description: '编译' } }}
        />,
      );
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(1);
    expect(activePollingTimers.size).toBe(1);

    // 推进 5s（未到 10s）后点手动刷新 → 立刻拉取第 2 次，并取消旧的剩余 5s 定时器
    await act(async () => {
      jest.advanceTimersByTime(5_000);
      pressByTestId(tree, 'background-tasks-refresh-button');
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(2);
    expect(activePollingTimers.size).toBe(1);

    // 再推进 5s（若旧定时器未取消会在这里多拉一次）→ 仍保持 2 次
    await act(async () => {
      jest.advanceTimersByTime(5_000);
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(2);

    // 再推进 5s（满 LIST_POLL_MS=10s）→ 自动触发第 3 次，证明手动刷新后轮询持续恢复
    await act(async () => {
      jest.advanceTimersByTime(LIST_POLL_MS - 5_000);
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(3);
    expect(activePollingTimers.size).toBe(1);

    // 并发手动刷新：第 4 次在途时立刻再点刷新 → 第 4 次被 abort，仅第 5 次完成且只剩 1 个定时器
    const slow4 = createDeferred<Record<string, unknown>>();
    const fast5 = createDeferred<Record<string, unknown>>();
    let sig4: AbortSignal | undefined;
    let manualSeq = 0;
    mockGetBgTasks.mockImplementation(async (_s: unknown, _d: string, opts?: { signal?: AbortSignal }) => {
      manualSeq += 1;
      if (manualSeq === 1) {
        sig4 = opts?.signal;
        return slow4.promise;
      }
      return fast5.promise;
    });

    await act(async () => {
      pressByTestId(tree, 'background-tasks-refresh-button');
      await flushMicrotasks();
    });
    expect(sig4?.aborted).toBe(false);

    await act(async () => {
      pressByTestId(tree, 'background-tasks-refresh-button');
      await flushMicrotasks();
    });
    expect(sig4?.aborted).toBe(true);

    await act(async () => {
      fast5.resolve({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        tasks: [{ task_id: 'exec-1', conversation_id: 'conv-1', description: '最新编译', status: 'running' }],
      });
      slow4.resolve({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        tasks: [{ task_id: 'exec-1', conversation_id: 'conv-1', description: '过时编译', status: 'running' }],
      });
      await flushMicrotasks();
    });
    expect(collectAllText(tree)).toContain('最新编译');
    expect(collectAllText(tree)).not.toContain('过时编译');
    expect(activePollingTimers.size).toBe(1);

    // 关闭面板 → 立即清零全部定时器，不再发起任何轮询
    await act(async () => {
      tree.update(
        <BackgroundTasksSheet
          visible={false}
          onClose={jest.fn()}
          session={SESSION_U1}
          conversationId="conv-1"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{ 'exec-1': { kind: 'executor_task', deviceId: 'dev-1', description: '编译' } }}
        />,
      );
      await flushMicrotasks();
    });
    expect(activePollingTimers.size).toBe(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('详情连续 ok:false 两次+网络抛错后仍按指数退避继续轮询，恢复后回到 3s 常速，任务终态自动停止', async () => {
    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'Mac', online: true }],
    });
    mockGetBgTasks.mockResolvedValue({
      ok: true,
      device_id: 'dev-1',
      device_name: 'Mac',
      online: true,
      tasks: [{ task_id: 'exec-1', conversation_id: 'conv-1', description: '长任务', command: 'run.sh', status: 'running' }],
    });

    mockGetBgTaskDetail
      .mockResolvedValueOnce({ ok: false, error: 'temp-1' })
      .mockResolvedValueOnce({ ok: false, error: 'temp-2' })
      .mockRejectedValueOnce(new Error('rpc-timeout-3'))
      .mockResolvedValueOnce({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        log_tail_supported: true,
        task: { task_id: 'exec-1', description: '长任务', command: 'run.sh', status: 'running', log_tail: 'RECOVERED_LINE' },
      })
      .mockResolvedValueOnce({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        log_tail_supported: true,
        task: { task_id: 'exec-1', description: '长任务', command: 'run.sh', status: 'exited', exit_code: 0, log_tail: 'FINAL_LINE' },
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
          runningTasks={{ 'exec-1': { kind: 'executor_task', deviceId: 'dev-1', description: '长任务' } }}
        />,
      );
      await flushMicrotasks();
    });

    // 点进详情 → 第 1 次 ok:false（失败 1 次，退避 6s）
    await act(async () => {
      pressByTestId(tree, 'background-task-row-exec-1');
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(1);
    expect(collectAllText(tree)).toContain('temp-1');
    expect(collectAllText(tree)).toContain('状态未知');
    expect(activePollingTimers.size).toBe(1);

    // 推进 6s → 第 2 次连续 ok:false（失败 2 次，退避 12s，绝不在此停摆！）
    await act(async () => {
      jest.advanceTimersByTime(detailBackoffDelayMs(1));
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(2);
    expect(collectAllText(tree)).toContain('temp-2');
    expect(activePollingTimers.size).toBe(1);

    // 推进 12s → 第 3 次网络抛错（失败 3 次，退避 24s）
    await act(async () => {
      jest.advanceTimersByTime(detailBackoffDelayMs(2));
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(3);
    expect(collectAllText(tree)).toContain('rpc-timeout-3');
    expect(activePollingTimers.size).toBe(1);

    // 推进 24s → 第 4 次恢复成功（running），退避清零回到 3s
    await act(async () => {
      jest.advanceTimersByTime(detailBackoffDelayMs(3));
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(4);
    expect(collectAllText(tree)).toContain('RECOVERED_LINE');
    expect(findHostByTestId(tree, 'background-task-detail-error')).toHaveLength(0);
    expect(activePollingTimers.size).toBe(1);

    // 推进 3s（常速）→ 第 5 次收到 exited 终态 → 停止轮询，定时器清零
    await act(async () => {
      jest.advanceTimersByTime(DETAIL_POLL_MS);
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(5);
    expect(collectAllText(tree)).toContain('FINAL_LINE');
    expect(collectAllText(tree)).toContain('已完成');
    expect(activePollingTimers.size).toBe(0);

    await act(async () => {
      jest.advanceTimersByTime(60_000);
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(5);

    await act(async () => {
      tree.unmount();
    });
  });

  test('列表连续失败按退避重试，恢复后回到 10s 常速，且绝不把旧快照说成当前状态', async () => {
    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'Mac', online: true }],
    });
    mockGetBgTasks
      .mockResolvedValueOnce({ ok: false, error: 'exec-err-1' })
      .mockRejectedValueOnce(new Error('exec-err-2'))
      .mockResolvedValueOnce({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        tasks: [{ task_id: 'exec-1', conversation_id: 'conv-1', description: '已恢复任务', status: 'running' }],
      })
      .mockResolvedValueOnce({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        tasks: [{ task_id: 'exec-1', conversation_id: 'conv-1', description: '已恢复任务', status: 'running' }],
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
          runningTasks={{ 'exec-1': { kind: 'executor_task', deviceId: 'dev-1', description: '占位任务' } }}
        />,
      );
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(1);
    expect(findHostByTestId(tree, 'background-tasks-error-banner')).toHaveLength(1);
    expect(collectAllText(tree)).toContain('状态未知');

    // 失败 1 次后退避 20s → 10s 时不发，20s 时发第 2 次
    await act(async () => {
      jest.advanceTimersByTime(LIST_POLL_MS);
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(listBackoffDelayMs(1) - LIST_POLL_MS);
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(2);

    // 失败 2 次后退避 40s → 第 3 次恢复成功
    await act(async () => {
      jest.advanceTimersByTime(listBackoffDelayMs(2));
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(3);
    expect(findHostByTestId(tree, 'background-tasks-error-banner')).toHaveLength(0);
    expect(collectAllText(tree)).toContain('已恢复任务');

    // 恢复后回到常速 10s → 第 4 次触发
    await act(async () => {
      jest.advanceTimersByTime(LIST_POLL_MS);
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(4);

    await act(async () => {
      tree.unmount();
    });
    expect(activePollingTimers.size).toBe(0);
  });

  test('切 session 时绝不用新 session 向旧选中任务多发详情请求，且旧详情/旧列表晚到绝不污染新会话/新账号', async () => {
    const detailA = createDeferred<Record<string, unknown>>();
    const detailB = createDeferred<Record<string, unknown>>();
    let signalA: AbortSignal | undefined;

    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'Mac Studio', online: true }],
    });
    mockGetBgTasks.mockResolvedValue({
      ok: true,
      device_id: 'dev-1',
      device_name: 'Mac Studio',
      online: true,
      tasks: [
        { task_id: 'task-A', conversation_id: 'conv-1', description: '任务A', command: 'cmd-A', status: 'running' },
        { task_id: 'task-B', conversation_id: 'conv-2', description: '任务B', command: 'cmd-B', status: 'running' },
      ],
    });
    mockGetBgTaskDetail.mockImplementation(
      async (sess: typeof SESSION_U1, _d: string, tid: string, opts?: { signal?: AbortSignal }) => {
        if (tid === 'task-A') {
          signalA = opts?.signal;
          return detailA.promise;
        }
        if (tid === 'task-B' && sess.user_id === 'u2') {
          return detailB.promise;
        }
        return { ok: false, error: 'unexpected' };
      },
    );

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

    // 在 U1 + conv-1 选中 task-A
    await act(async () => {
      pressByTestId(tree, 'background-task-row-task-A');
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(1);
    expect(mockGetBgTaskDetail.mock.calls[0][0]).toEqual(SESSION_U1);
    expect(mockGetBgTaskDetail.mock.calls[0][2]).toBe('task-A');
    expect(signalA?.aborted).toBe(false);

    // 直接切换 session 到 U2（哪怕 convId 相同或不同）→ U1 请求立即 abort，且 U2 绝不能向旧的 task-A 发详情请求！
    await act(async () => {
      tree.update(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={SESSION_U2}
          conversationId="conv-2"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{ 'task-B': { kind: 'executor_task', deviceId: 'dev-1', description: '任务B' } }}
        />,
      );
      await flushMicrotasks();
    });
    expect(signalA?.aborted).toBe(true);
    // 关键断言：切换 session 后详情调用次数仍为 1（没有任何以 SESSION_U2 发给 task-A 的调用！）
    const u2CallsForTaskA = mockGetBgTaskDetail.mock.calls.filter(
      (c) => c[0]?.user_id === 'u2' && c[2] === 'task-A',
    );
    expect(u2CallsForTaskA).toHaveLength(0);
    expect(findHostByTestId(tree, 'background-task-detail-view')).toHaveLength(0);

    // 在 U2 选中 task-B，先让 B 返回，再让 A 晚到返回 → A 绝不覆盖 B
    await act(async () => {
      pressByTestId(tree, 'background-task-row-task-B');
      await flushMicrotasks();
    });
    await act(async () => {
      detailB.resolve({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac Studio',
        online: true,
        log_tail_supported: true,
        task: { task_id: 'task-B', description: '任务B', command: 'cmd-B', status: 'running', log_tail: 'LOG_U2_B' },
      });
      await flushMicrotasks();
    });
    await act(async () => {
      detailA.resolve({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac Studio',
        online: true,
        log_tail_supported: true,
        task: { task_id: 'task-A', description: '任务A', command: 'cmd-A', status: 'running', log_tail: 'LEAKED_U1_A' },
      });
      await flushMicrotasks();
    });
    const text = collectAllText(tree);
    expect(text).toContain('LOG_U2_B');
    expect(text).not.toContain('LEAKED_U1_A');

    // 退出登录（session=null）→ 立即清除所有定时器且推进时间后零请求
    const detailCallsBeforeLogout = mockGetBgTaskDetail.mock.calls.length;
    const listCallsBeforeLogout = mockGetBgTasks.mock.calls.length;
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
    expect(activePollingTimers.size).toBe(0);

    await act(async () => {
      jest.advanceTimersByTime(60_000);
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(detailCallsBeforeLogout);
    expect(mockGetBgTasks).toHaveBeenCalledTimes(listCallsBeforeLogout);

    await act(async () => {
      tree.unmount();
    });
  });

  test('列表请求永久挂起：有限超时中止并标状态未知，按退避续轮询并恢复，不把错误造成功且无计时器残留', async () => {
    let hungSignal: AbortSignal | undefined;
    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'Mac', online: true }],
    });
    // 第 1 次 bg_tasks 永久挂起（即使收到 abort 也不 reject），第 2 次恢复成功
    mockGetBgTasks
      .mockImplementationOnce((_s: unknown, _d: string, opts?: { signal?: AbortSignal }) => {
        hungSignal = opts?.signal;
        return new Promise(() => {});
      })
      .mockResolvedValueOnce({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        tasks: [{ task_id: 'exec-1', conversation_id: 'conv-1', description: '超时后恢复任务', status: 'running' }],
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
          runningTasks={{ 'exec-1': { kind: 'executor_task', deviceId: 'dev-1', description: '挂起测试' } }}
        />,
      );
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(1);
    expect(hungSignal?.aborted).toBe(false);
    // 请求挂起中仅有 1 个超时定时器（无重复轮询链）
    expect(activePollingTimers.size).toBe(1);

    // 推进 REQUEST_TIMEOUT_MS (12s) → 触发超时 abort，显示请求超时/状态未知，并挂上退避定时器（仅 1 个）
    await act(async () => {
      jest.advanceTimersByTime(REQUEST_TIMEOUT_MS);
      await flushMicrotasks();
    });
    expect(hungSignal?.aborted).toBe(true);
    expect(findHostByTestId(tree, 'background-tasks-error-banner')).toHaveLength(1);
    const timeoutText = collectAllText(tree);
    expect(timeoutText).toContain('请求超时');
    expect(timeoutText).toContain('状态未知');
    expect(timeoutText).not.toContain('已完成');
    expect(activePollingTimers.size).toBe(1);

    // 推进 10s 未到退避时间（20s）→ 不发；推进满 20s → 自动重试并恢复成功！
    await act(async () => {
      jest.advanceTimersByTime(LIST_POLL_MS);
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      jest.advanceTimersByTime(listBackoffDelayMs(1) - LIST_POLL_MS);
      await flushMicrotasks();
    });
    expect(mockGetBgTasks).toHaveBeenCalledTimes(2);
    expect(findHostByTestId(tree, 'background-tasks-error-banner')).toHaveLength(0);
    expect(collectAllText(tree)).toContain('超时后恢复任务');
    expect(activePollingTimers.size).toBe(1);

    await act(async () => {
      tree.unmount();
    });
    expect(activePollingTimers.size).toBe(0);
  });

  test('详情请求永久挂起：超时清旧日志标状态未知并按退避恢复；挂起中切会话/手动刷新/并发立即中止且无计时器残留', async () => {
    let hungDetailSig: AbortSignal | undefined;
    let hungDetailSig2: AbortSignal | undefined;

    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'Mac', online: true }],
    });
    mockGetBgTasks.mockResolvedValue({
      ok: true,
      device_id: 'dev-1',
      device_name: 'Mac',
      online: true,
      tasks: [
        { task_id: 'exec-1', conversation_id: 'conv-1', description: '详情挂起测试', command: 'run.sh', status: 'running' },
        { task_id: 'exec-2', conversation_id: 'conv-2', description: '新会话任务', command: 'run2.sh', status: 'running' },
      ],
    });
    mockGetBgTaskDetail
      .mockResolvedValueOnce({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        log_tail_supported: true,
        task: { task_id: 'exec-1', description: '详情挂起测试', command: 'run.sh', status: 'running', log_tail: 'INITIAL_LOG' },
      })
      .mockImplementationOnce((_s: unknown, _d: string, _t: string, opts?: { signal?: AbortSignal }) => {
        hungDetailSig = opts?.signal;
        return new Promise(() => {});
      })
      .mockResolvedValueOnce({
        ok: true,
        device_id: 'dev-1',
        device_name: 'Mac',
        online: true,
        log_tail_supported: true,
        task: { task_id: 'exec-1', description: '详情挂起测试', command: 'run.sh', status: 'running', log_tail: 'RECOVERED_AFTER_HANG' },
      })
      .mockImplementationOnce((_s: unknown, _d: string, _t: string, opts?: { signal?: AbortSignal }) => {
        hungDetailSig2 = opts?.signal;
        return new Promise(() => {});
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
          runningTasks={{ 'exec-1': { kind: 'executor_task', deviceId: 'dev-1', description: '详情挂起测试' } }}
        />,
      );
      await flushMicrotasks();
    });

    // 进入详情 → 第 1 次成功
    await act(async () => {
      pressByTestId(tree, 'background-task-row-exec-1');
      await flushMicrotasks();
    });
    expect(collectAllText(tree)).toContain('INITIAL_LOG');
    expect(activePollingTimers.size).toBe(1);

    // 推进 3s → 第 2 次详情请求永久挂起
    await act(async () => {
      jest.advanceTimersByTime(DETAIL_POLL_MS);
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(2);
    expect(hungDetailSig?.aborted).toBe(false);
    expect(activePollingTimers.size).toBe(1);

    // 推进 12s 超时 → 中止挂起请求，清掉旧日志，显示状态未知 + 请求超时（绝不造成功或已完成）
    await act(async () => {
      jest.advanceTimersByTime(REQUEST_TIMEOUT_MS);
      await flushMicrotasks();
    });
    expect(hungDetailSig?.aborted).toBe(true);
    expect(findHostByTestId(tree, 'background-task-detail-error')).toHaveLength(1);
    const hungText = collectAllText(tree);
    expect(hungText).toContain('状态未知');
    expect(hungText).toContain('请求超时');
    expect(hungText).not.toContain('INITIAL_LOG');
    expect(hungText).not.toContain('已完成');
    expect(activePollingTimers.size).toBe(1);

    // 推进退避 6s → 第 3 次重试恢复成功
    await act(async () => {
      jest.advanceTimersByTime(detailBackoffDelayMs(1));
      await flushMicrotasks();
    });
    expect(mockGetBgTaskDetail).toHaveBeenCalledTimes(3);
    expect(collectAllText(tree)).toContain('RECOVERED_AFTER_HANG');
    expect(activePollingTimers.size).toBe(1);

    // 推进 3s → 第 4 次再次挂起，在挂起期间用户切到 conv-2（主动取消，而非超时退避）
    await act(async () => {
      jest.advanceTimersByTime(DETAIL_POLL_MS);
      await flushMicrotasks();
    });
    expect(hungDetailSig2?.aborted).toBe(false);

    await act(async () => {
      tree.update(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={SESSION_U1}
          conversationId="conv-2"
          mentionedDeviceIds={['dev-1']}
          runningTasks={{ 'exec-2': { kind: 'executor_task', deviceId: 'dev-1', description: '新会话任务' } }}
        />,
      );
      await flushMicrotasks();
    });
    // 主动取消立刻 abort 挂起的旧详情请求，不弹出超时错误，且 conv-2 仅 1 条列表轮询链
    expect(hungDetailSig2?.aborted).toBe(true);
    expect(findHostByTestId(tree, 'background-task-detail-view')).toHaveLength(0);
    expect(findHostByTestId(tree, 'background-tasks-error-banner')).toHaveLength(0);
    expect(activePollingTimers.size).toBe(1);

    // 退出卸载 → 计时器归零
    await act(async () => {
      tree.unmount();
    });
    expect(activePollingTimers.size).toBe(0);
  });

  test('404 根因修复：跳过已过期/删除的历史 mentioned_devices 不再误报 404，同时如实暴露运行中任务设备 404/权限错误并支持重试恢复', async () => {
    // 场景 A：会话 mentioned_devices 残留已过期旧设备 stale-old-dev，但 /devices 仅返回在线 FlopsServer，
    // 且运行中任务在 FlopsServer 上 → 不应向 stale-old-dev 发 /bg_tasks，界面干净无红条，任务正常可点开
    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-flops-server', device_name: 'FlopsServer', online: true }],
    });
    mockGetBgTasks.mockImplementation(async (_s: unknown, deviceId: string) => {
      if (deviceId === 'dev-flops-server') {
        return {
          ok: true,
          device_id: 'dev-flops-server',
          device_name: 'FlopsServer',
          online: true,
          tasks: [
            {
              task_id: '1fcd8b24-full-id',
              conversation_id: 'conv-1',
              description: '对齐 Flops 输入交互',
              status: 'running',
              runtime_seconds: 1181,
            },
          ],
        };
      }
      throw new Error('unexpected poll to stale device: ' + deviceId);
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={SESSION_U1}
          conversationId="conv-1"
          mentionedDeviceIds={['stale-old-dev', 'dev-flops-server']}
          runningTasks={{
            '1fcd8b24-full-id': {
              kind: 'executor_task',
              deviceId: 'dev-flops-server',
              description: '对齐 Flops 输入交互',
            },
          }}
        />,
      );
      await flushMicrotasks();
    });

    expect(mockGetBgTasks).toHaveBeenCalledTimes(1);
    expect(mockGetBgTasks).toHaveBeenCalledWith(
      SESSION_U1,
      'dev-flops-server',
      expect.objectContaining({ runningOnly: true }),
    );
    expect(findHostByTestId(tree, 'background-tasks-error-banner')).toHaveLength(0);
    const healthyText = collectAllText(tree);
    expect(healthyText).toContain('对齐 Flops 输入交互');
    expect(healthyText).toContain('FlopsServer');
    expect(healthyText).toContain('1fcd8b24');
    expect(EMOJI_RE.test(healthyText)).toBe(false);

    // 场景 B：运行中任务指向的设备确实被移除/撤销权限（404 device not found）→ 绝不隐瞒错误也不伪造运行中，
    // 展示精炼内联错误提示 + “重试”按钮，点重试后恢复正常
    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-flops-server', device_name: 'FlopsServer', online: true }],
    });
    let revokedAttempt = 0;
    mockGetBgTasks.mockImplementation(async (_s: unknown, deviceId: string) => {
      if (deviceId === 'dev-revoked') {
        revokedAttempt += 1;
        if (revokedAttempt === 1) {
          throw new Error('执行端未注册、已过期或无访问权限 (404)');
        }
        return {
          ok: true,
          device_id: 'dev-revoked',
          device_name: 'SharedMac',
          online: true,
          tasks: [
            {
              task_id: 'task-revoked',
              conversation_id: 'conv-2',
              description: '共享设备构建',
              status: 'running',
            },
          ],
        };
      }
      return { ok: true, device_id: deviceId, device_name: 'FlopsServer', online: true, tasks: [] };
    });

    await act(async () => {
      tree.update(
        <BackgroundTasksSheet
          visible
          onClose={jest.fn()}
          session={SESSION_U1}
          conversationId="conv-2"
          mentionedDeviceIds={['dev-revoked']}
          runningTasks={{
            'task-revoked': {
              kind: 'executor_task',
              deviceId: 'dev-revoked',
              description: '共享设备构建',
            },
          }}
        />,
      );
      await flushMicrotasks();
    });

    expect(findHostByTestId(tree, 'background-tasks-error-banner')).toHaveLength(1);
    expect(findHostByTestId(tree, 'background-tasks-retry-button')).toHaveLength(1);
    const errText = collectAllText(tree);
    expect(errText).toContain('执行端未注册、已过期或无访问权限 (404)');
    expect(errText).toContain('读取失败');
    expect(errText).toContain('状态未知');
    expect(errText).not.toContain('运行中');

    // 点击内联“重试”按钮 → 重新拉取并恢复为真实运行中任务，错误条消失
    await act(async () => {
      pressByTestId(tree, 'background-tasks-retry-button');
      await flushMicrotasks();
    });
    expect(findHostByTestId(tree, 'background-tasks-error-banner')).toHaveLength(0);
    const recoveredText = collectAllText(tree);
    expect(recoveredText).toContain('共享设备构建');
    expect(recoveredText).toContain('运行中');

    await act(async () => {
      tree.unmount();
    });
    expect(activePollingTimers.size).toBe(0);
  });

  test('新版 BottomSheet UI：浅/深色主题、安全区底边距、详情错误重试与无 emoji 契约', async () => {
    const { SafeAreaInsetsContext } = require('react-native-safe-area-context');
    const appColors = require('../src/theme/appColors');

    mockGetDevices.mockResolvedValue({
      devices: [{ device_id: 'dev-1', device_name: 'MacStudio', online: true }],
    });
    mockGetBgTasks.mockResolvedValue({
      ok: true,
      device_id: 'dev-1',
      device_name: 'MacStudio',
      online: true,
      tasks: [
        {
          task_id: 't-ui-1',
          conversation_id: 'conv-ui',
          description: '运行单元测试',
          command: 'npm test',
          cwd: '/work/flops',
          status: 'running',
        },
      ],
    });
    let detailCall = 0;
    mockGetBgTaskDetail.mockImplementation(async () => {
      detailCall += 1;
      if (detailCall === 1) {
        throw new Error('后台任务接口不存在或服务端暂不支持 (404)');
      }
      return {
        ok: true,
        device_id: 'dev-1',
        device_name: 'MacStudio',
        online: true,
        log_tail_supported: true,
        task: {
          task_id: 't-ui-1',
          conversation_id: 'conv-ui',
          description: '运行单元测试',
          command: 'npm test',
          cwd: '/work/flops',
          status: 'running',
          log_tail: 'PASS all suites',
        },
      };
    });

    mockIsDark = true;
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <SafeAreaInsetsContext.Provider value={{ top: 47, bottom: 34, left: 0, right: 0 }}>
          <BackgroundTasksSheet
            visible
            onClose={jest.fn()}
            session={SESSION_U1}
            conversationId="conv-ui"
            runningTasks={{
              't-ui-1': { kind: 'executor_task', deviceId: 'dev-1', description: '运行单元测试' },
            }}
          />
        </SafeAreaInsetsContext.Provider>,
      );
      await flushMicrotasks();
    });

    const scroll = tree.root.findByType(require('react-native').ScrollView);
    const contentStyle = StyleSheet.flatten(scroll.props.contentContainerStyle);
    expect(contentStyle.backgroundColor).toBe(appColors.darkColors.surface);
    expect(contentStyle.paddingBottom).toBe(54); // bottomInset(34) + 20
    expect(EMOJI_RE.test(collectAllText(tree))).toBe(false);

    // 点开详情 → 首次 404 显示内联错误与重试按钮 → 点重试恢复日志展示
    await act(async () => {
      pressByTestId(tree, 'background-task-row-t-ui-1');
      await flushMicrotasks();
    });
    expect(findHostByTestId(tree, 'background-task-detail-error')).toHaveLength(1);
    expect(findHostByTestId(tree, 'background-task-detail-retry-button')).toHaveLength(1);
    expect(collectAllText(tree)).toContain('后台任务接口不存在或服务端暂不支持 (404)');

    await act(async () => {
      pressByTestId(tree, 'background-task-detail-retry-button');
      await flushMicrotasks();
    });
    expect(findHostByTestId(tree, 'background-task-detail-error')).toHaveLength(0);
    expect(collectAllText(tree)).toContain('PASS all suites');

    mockIsDark = false;
    await act(async () => {
      tree.unmount();
    });
    expect(activePollingTimers.size).toBe(0);
  });
});
