/**
 * WorkspaceBody 上下分屏 / 横屏分栏回归测试：
 *  - cobrowser 槽位挂载真实 CobrowserWorkspacePage，不再渲染“手机端暂不支持，请在桌面端查看”；
 *  - cocoder 槽位仍保持占位页，cowriter / coplanner 不受回归影响；
 *  - conversationId、isFocused、useDocumentPageWidth 及上下 inset 正确透传；
 *  - pending 态不提前挂载 CobrowserWorkspacePage，也不发起无效请求。
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../src/lib/srp', () => ({}));
jest.mock('../src/lib/kUserStorage', () => ({ getStoredKUser: async () => null }));
jest.mock('../src/debug/conversationLoadProfile', () => ({ convProfileLog: jest.fn() }));
jest.mock('../src/api', () => ({
  getFlowDocTree: jest.fn().mockResolvedValue([]),
  getFlowDocItemName: jest.fn().mockResolvedValue('Doc One'),
}));

import React from 'react';
import { Text } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { WorkspaceBody } from '../src/screens/chat/WorkspaceBody';
import {
  EMPTY_COLLAB_LAYOUT,
  applyCollabLayoutPayload,
  resolveEffectiveCollabLayout,
} from '../src/utils/collabLayout';
import type { SharedValue } from 'react-native-reanimated';

const mockCobrowserPage = jest.fn();

jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  return function MockIonicons(props: Record<string, unknown>) {
    return ReactLib.createElement('Ionicons', props);
  };
});

jest.mock('react-native-linear-gradient', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return function MockGradient(props: Record<string, unknown>) {
    return ReactLib.createElement(View, props);
  };
});

jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  const makePan = () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['activeOffsetX', 'failOffsetY', 'onStart', 'onUpdate', 'onEnd', 'enabled']) {
      chain[m] = () => chain;
    }
    return chain;
  };
  return {
    Gesture: { Pan: makePan },
    GestureDetector: ({ children }: { children: React.ReactNode }) => ReactLib.createElement(ReactLib.Fragment, null, children),
  };
});

jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View },
    runOnJS: (fn: unknown) => fn,
    useAnimatedStyle: () => ({}),
    useSharedValue: (v: unknown) => ({ value: v }),
    withSpring: (v: unknown) => v,
  };
});

jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return { colors: appColors.lightColors, isDark: false };
  },
}));

jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({
    session: { user_id: 'u1', server_base_url: 'https://flops.test/', access_token: 'tok-1' },
  }),
}));

jest.mock('../src/context/TaskContext', () => ({
  useTask: () => ({ projects: [], getAuth: () => ({}) }),
}));

jest.mock('../src/screens/docs/DocBodyView', () => ({
  DocBodyView: () => null,
}));

jest.mock('../src/components/TaskFlowChartView', () => ({
  TaskFlowChartView: () => null,
}));

jest.mock('../src/screens/chat/CobrowserWorkspacePage', () => ({
  CobrowserWorkspacePage: (props: Record<string, unknown>) => {
    mockCobrowserPage(props);
    const ReactLib = require('react');
    const { Text: RNText } = require('react-native');
    return ReactLib.createElement(RNText, { testID: 'mock-cobrowser-page' }, 'COBROWSER_REAL_PAGE');
  },
}));

function collectAllText(tree: TestRenderer.ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? '')))
    .join(' ');
}

describe('WorkspaceBody cobrowser split-screen integration', () => {
  const fakeSheetTopY = { value: 420 } as unknown as SharedValue<number>;

  beforeEach(() => {
    mockCobrowserPage.mockClear();
  });

  test('cobrowser 激活时挂载真实 CobrowserWorkspacePage，透传 conversationId / isFocused / insets，且通知标题为浏览器', async () => {
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 2,
      layout: {
        active_mode: 'cobrowser',
        cobrowser: { open: true },
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;
    const onTitleChange = jest.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-99"
          useDocumentPageWidth
          onTitleChange={onTitleChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });

    expect(mockCobrowserPage).toHaveBeenCalled();
    const lastProps = mockCobrowserPage.mock.calls[mockCobrowserPage.mock.calls.length - 1][0];
    expect(lastProps.conversationId).toBe('conv-99');
    expect(lastProps.isFocused).toBe(true);
    expect(lastProps.useDocumentPageWidth).toBe(true);
    expect(lastProps.topInset).toBe(84);
    expect(lastProps.bottomInset).toBeGreaterThan(96);
    expect(lastProps.viewportBottomInset).toBeGreaterThan(310);

    expect(onTitleChange).toHaveBeenCalledWith('浏览器');
    const allText = collectAllText(tree);
    expect(allText).toContain('COBROWSER_REAL_PAGE');
    // cocoder 占位仍保留
    expect(allText).toContain('代码');

    await act(async () => {
      tree.unmount();
    });
  });

  test('pending=true 时不挂载 CobrowserWorkspacePage，避免乐观展开闪烁或空拉', async () => {
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={EMPTY_COLLAB_LAYOUT}
          conversationId="conv-99"
          pending
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(mockCobrowserPage).not.toHaveBeenCalled();
    await act(async () => {
      tree.unmount();
    });
  });

  test('纯聊天无协同布局时经本地浏览器入口直接聚焦 CobrowserWorkspacePage，且不回写服务端 onSelectTab', async () => {
    const onSelectTab = jest.fn();
    const localLayout = resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, true);
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-pure-chat"
          focusModeRequest={{ mode: 'cobrowser', nonce: 1 }}
          onSelectTab={onSelectTab}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(mockCobrowserPage).toHaveBeenCalled();
    const lastProps = mockCobrowserPage.mock.calls[mockCobrowserPage.mock.calls.length - 1][0];
    expect(lastProps.conversationId).toBe('conv-pure-chat');
    expect(lastProps.isFocused).toBe(true);
    expect(onSelectTab).not.toHaveBeenCalled();

    await act(async () => {
      tree.unmount();
    });
  });

  test('已有 cowriter 文档时通过 focusModeRequest 本地切到浏览器，保留文档槽位且零 onSelectTab 回写', async () => {
    const onSelectTab = jest.fn();
    const onTitleChange = jest.fn();
    const docLayout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 3,
      layout: {
        active_mode: 'cowriter',
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={docLayout}
          conversationId="conv-doc"
          onSelectTab={onSelectTab}
          onTitleChange={onTitleChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    // 初始停在 cowriter
    expect(mockCobrowserPage).not.toHaveBeenCalled();

    // 用户从 ⋯ 菜单点击「浏览器标签」→ 本地切焦 cobrowser，不回写服务端
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={docLayout}
          conversationId="conv-doc"
          focusModeRequest={{ mode: 'cobrowser', nonce: 1 }}
          onSelectTab={onSelectTab}
          onTitleChange={onTitleChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(mockCobrowserPage).toHaveBeenCalled();
    const lastProps = mockCobrowserPage.mock.calls[mockCobrowserPage.mock.calls.length - 1][0];
    expect(lastProps.isFocused).toBe(true);
    expect(onTitleChange).toHaveBeenLastCalledWith('浏览器');
    expect(onSelectTab).not.toHaveBeenCalled();

    await act(async () => {
      tree.unmount();
    });
  });
});
