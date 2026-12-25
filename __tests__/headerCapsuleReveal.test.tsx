/**
 * 顶栏多按钮胶囊平滑显隐过渡测试（ChatScreen 后台任务/协同联动 + TodayScreen 筛选过渡）：
 * - 验证全部关键帧（0 / 0.2 / 0.35 / 0.5 / 1）与边界钳位（<0 / >1）的胶囊宽度与图标透明度联动曲线；
 * - 验证 ChatScreen 后台任务与协同展开/收起同时进行时的四端精确宽度（48 / 88 / 88 / 132）与无跳变双线性插值；
 * - 验证后台任务 1→0 关闭动画期间保持挂载与计数快照、立即禁用触摸/无障碍、结束后卸载、1→0→1 快速反转不卸载、
 *   切会话立即复位、低动态偏好（reduceMotion）即时完成。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  HEADER_CAPSULE_ICON_FADE_START,
  HEADER_CAPSULE_REVEAL_IN_MS,
  HEADER_CAPSULE_REVEAL_OUT_MS,
  computeCapsuleSlotOpacity,
  computeCapsuleSlotWidth,
  computeChatHeaderCapsuleWidth,
  computeTwoStateCapsuleWidth,
} from '../src/utils/headerCapsuleReveal';

describe('headerCapsuleReveal 插值曲线与关键帧', () => {
  test('图标透明度与槽位宽度：<=0.35 保持全透明防浮出边缘，[0.35, 1] 线性淡入至 1', () => {
    expect(HEADER_CAPSULE_ICON_FADE_START).toBe(0.35);
    expect(computeCapsuleSlotOpacity(-0.2)).toBe(0);
    expect(computeCapsuleSlotOpacity(0)).toBe(0);
    expect(computeCapsuleSlotOpacity(0.2)).toBe(0);
    expect(computeCapsuleSlotOpacity(0.35)).toBe(0);
    expect(computeCapsuleSlotOpacity(0.675)).toBeCloseTo(0.5, 5);
    expect(computeCapsuleSlotOpacity(1)).toBe(1);
    expect(computeCapsuleSlotOpacity(1.4)).toBe(1);

    expect(computeCapsuleSlotWidth(0, 44)).toBe(0);
    expect(computeCapsuleSlotWidth(0.5, 44)).toBe(22);
    expect(computeCapsuleSlotWidth(1, 44)).toBe(44);
    expect(computeCapsuleSlotWidth(-1, 44)).toBe(0);
    expect(computeCapsuleSlotWidth(2, 44)).toBe(44);
  });

  test('TodayScreen 双态胶囊宽度：48 ↔ 96+hairline 平滑线性伸缩', () => {
    const collapsed = 48;
    const expanded = 96 + StyleSheet.hairlineWidth;
    expect(computeTwoStateCapsuleWidth(0, collapsed, expanded)).toBe(collapsed);
    expect(computeTwoStateCapsuleWidth(0.5, collapsed, expanded)).toBeCloseTo(
      (collapsed + expanded) / 2,
      5,
    );
    expect(computeTwoStateCapsuleWidth(1, collapsed, expanded)).toBe(expanded);
  });

  test('ChatScreen 三态胶囊双进度联动：四端精准对齐 48/88/88/132 且同屏并发无跳变', () => {
    // 四个端点
    expect(computeChatHeaderCapsuleWidth(0, 0, 48, 88, 132)).toBe(48);
    expect(computeChatHeaderCapsuleWidth(1, 0, 48, 88, 132)).toBe(88);
    expect(computeChatHeaderCapsuleWidth(0, 1, 48, 88, 132)).toBe(88);
    expect(computeChatHeaderCapsuleWidth(1, 1, 48, 88, 132)).toBe(132);

    // 仅后台任务动画中间帧（collab=0）
    expect(computeChatHeaderCapsuleWidth(0.5, 0, 48, 88, 132)).toBe(68);
    // 已有协同图标(collab=1)，后台任务展开/收起中间帧
    expect(computeChatHeaderCapsuleWidth(0.5, 1, 48, 88, 132)).toBe(110);
    // 已有后台任务(bg=1)，协同展开/收起中间帧
    expect(computeChatHeaderCapsuleWidth(1, 0.5, 48, 88, 132)).toBe(110);
    // 后台任务与协同同时从 0→1 并发动画：单调递增且连续
    const samples = [0, 0.25, 0.5, 0.75, 1].map((p) =>
      computeChatHeaderCapsuleWidth(p, p, 48, 88, 132),
    );
    expect(samples[0]).toBe(48);
    expect(samples[4]).toBe(132);
    for (let i = 1; i < samples.length; i += 1) {
      expect(samples[i]).toBeGreaterThan(samples[i - 1]);
    }
  });
});

describe('ChatScreen 后台任务胶囊状态机（延迟卸载 / 快速反转 / 切会话复位 / reduceMotion）', () => {
  type TimingCall = {
    toValue: number;
    duration: number;
    cb?: (finished: boolean) => void;
  };

  function ChatBgRevealHarness({
    conversationId,
    bgTaskCount,
    collabProgress,
    reduceMotion = false,
    onTiming,
  }: {
    conversationId: string;
    bgTaskCount: number;
    collabProgress: number;
    reduceMotion?: boolean;
    onTiming: (call: TimingCall) => void;
  }) {
    const hasBgTasks = Boolean(conversationId && bgTaskCount > 0);
    const [mounted, setMounted] = useState(hasBgTasks);
    const [lastCount, setLastCount] = useState(bgTaskCount);
    const [progress, setProgress] = useState(hasBgTasks ? 1 : 0);
    const activeRef = useRef(hasBgTasks);
    activeRef.current = hasBgTasks;
    const prevActiveRef = useRef(hasBgTasks);
    const prevConvRef = useRef(conversationId);
    const seqRef = useRef(0);

    const finishDismiss = useCallback((seq: number) => {
      if (seq === seqRef.current && !activeRef.current) {
        setMounted(false);
      }
    }, []);

    useEffect(() => {
      if (bgTaskCount > 0) setLastCount(bgTaskCount);
    }, [bgTaskCount]);

    useEffect(() => {
      const convChanged = prevConvRef.current !== conversationId;
      prevConvRef.current = conversationId;
      if (convChanged) {
        seqRef.current += 1;
        prevActiveRef.current = hasBgTasks;
        setProgress(hasBgTasks ? 1 : 0);
        setMounted(hasBgTasks);
        setLastCount(bgTaskCount);
        return;
      }
      if (prevActiveRef.current === hasBgTasks) return;
      prevActiveRef.current = hasBgTasks;
      seqRef.current += 1;
      const seq = seqRef.current;
      if (hasBgTasks) {
        setMounted(true);
        if (reduceMotion) {
          setProgress(1);
        } else {
          onTiming({
            toValue: 1,
            duration: HEADER_CAPSULE_REVEAL_IN_MS,
            cb: (finished) => {
              if (finished) setProgress(1);
            },
          });
        }
        return;
      }
      if (reduceMotion) {
        setProgress(0);
        setMounted(false);
        return;
      }
      onTiming({
        toValue: 0,
        duration: HEADER_CAPSULE_REVEAL_OUT_MS,
        cb: (finished) => {
          if (finished) {
            setProgress(0);
            finishDismiss(seq);
          }
        },
      });
    }, [bgTaskCount, conversationId, finishDismiss, hasBgTasks, onTiming, reduceMotion]);

    const displayedCount = hasBgTasks ? bgTaskCount : lastCount;
    const capsuleWidth = computeChatHeaderCapsuleWidth(progress, collabProgress, 48, 88, 132);
    const slotWidth = computeCapsuleSlotWidth(progress, 44);
    const slotOpacity = computeCapsuleSlotOpacity(progress);

    return (
      <View testID="capsule" style={{ width: capsuleWidth }}>
        {mounted && displayedCount > 0 ? (
          <View
            testID="bg-slot"
            style={{ width: slotWidth, opacity: slotOpacity }}
            pointerEvents={hasBgTasks ? 'auto' : 'none'}
            accessibilityElementsHidden={!hasBgTasks}
            importantForAccessibility={hasBgTasks ? 'auto' : 'no-hide-descendants'}
            accessibilityValue={{ text: String(displayedCount) }}
          />
        ) : null}
      </View>
    );
  }

  test('初始态无闪动、0→1 展开、1→0 延迟卸载且保留数字、1→0→1 快速反转不卸载、切会话立即复位、reduceMotion 无动画', () => {
    const calls: TimingCall[] = [];
    const onTiming = (c: TimingCall) => calls.push(c);
    const findHost = (t: TestRenderer.ReactTestRenderer, testID: string) =>
      t.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === testID);

    // 初始 0 任务：不挂载、不启动动画
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <ChatBgRevealHarness conversationId="c1" bgTaskCount={0} collabProgress={0} onTiming={onTiming} />,
      );
    });
    expect(findHost(tree, 'bg-slot')).toHaveLength(0);
    expect(calls).toHaveLength(0);

    // 0 → 2 展开
    act(() => {
      tree.update(
        <ChatBgRevealHarness conversationId="c1" bgTaskCount={2} collabProgress={1} onTiming={onTiming} />,
      );
    });
    expect(findHost(tree, 'bg-slot')).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toValue: 1, duration: HEADER_CAPSULE_REVEAL_IN_MS });
    act(() => {
      calls[0].cb?.(true);
    });
    expect(findHost(tree, 'capsule')[0].props.style.width).toBe(132);

    // 2 → 0 关闭：动画完成前仍挂载并保留上次计数 "2"，但立即禁触摸与无障碍
    act(() => {
      tree.update(
        <ChatBgRevealHarness conversationId="c1" bgTaskCount={0} collabProgress={1} onTiming={onTiming} />,
      );
    });
    const closingSlot = findHost(tree, 'bg-slot')[0];
    expect(closingSlot.props.pointerEvents).toBe('none');
    expect(closingSlot.props.accessibilityElementsHidden).toBe(true);
    expect(closingSlot.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(closingSlot.props.accessibilityValue.text).toBe('2');
    const closeCall = calls[1];
    expect(closeCall).toMatchObject({ toValue: 0, duration: HEADER_CAPSULE_REVEAL_OUT_MS });

    // 快速反转 0 → 1：旧关闭回调迟到也不卸载
    act(() => {
      tree.update(
        <ChatBgRevealHarness conversationId="c1" bgTaskCount={1} collabProgress={1} onTiming={onTiming} />,
      );
    });
    act(() => {
      closeCall.cb?.(true);
    });
    expect(findHost(tree, 'bg-slot')).toHaveLength(1);
    expect(findHost(tree, 'bg-slot')[0].props.pointerEvents).toBe('auto');

    // 再次 1 → 0 并正常完成关闭 → 卸载
    act(() => {
      tree.update(
        <ChatBgRevealHarness conversationId="c1" bgTaskCount={0} collabProgress={1} onTiming={onTiming} />,
      );
    });
    const finalClose = calls[calls.length - 1];
    act(() => {
      finalClose.cb?.(true);
    });
    expect(findHost(tree, 'bg-slot')).toHaveLength(0);
    expect(findHost(tree, 'capsule')[0].props.style.width).toBe(88);

    // 切会话 c1(有任务) → c2(无任务)：立即复位无残留动画
    const callsBeforeSwitch = calls.length;
    act(() => {
      tree.update(
        <ChatBgRevealHarness conversationId="c1" bgTaskCount={3} collabProgress={0} onTiming={onTiming} />,
      );
    });
    act(() => {
      tree.update(
        <ChatBgRevealHarness conversationId="c2" bgTaskCount={0} collabProgress={0} onTiming={onTiming} />,
      );
    });
    expect(findHost(tree, 'bg-slot')).toHaveLength(0);
    expect(calls.length).toBe(callsBeforeSwitch + 1); // 仅 c1 展开那一次，切到 c2 无关闭动画

    // reduceMotion=true：直接显隐不走 timing
    const callsBeforeRM = calls.length;
    act(() => {
      tree.update(
        <ChatBgRevealHarness conversationId="c2" bgTaskCount={1} collabProgress={0} reduceMotion onTiming={onTiming} />,
      );
    });
    expect(findHost(tree, 'bg-slot')).toHaveLength(1);
    expect(findHost(tree, 'capsule')[0].props.style.width).toBe(88);
    expect(calls.length).toBe(callsBeforeRM);

    act(() => {
      tree.update(
        <ChatBgRevealHarness conversationId="c2" bgTaskCount={0} collabProgress={0} reduceMotion onTiming={onTiming} />,
      );
    });
    expect(findHost(tree, 'bg-slot')).toHaveLength(0);
    expect(calls.length).toBe(callsBeforeRM);

    act(() => {
      tree.unmount();
    });
  });
});
