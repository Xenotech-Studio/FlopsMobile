/**
 * DrawerContext —— 顶层页（TodayScreen / ProjectScreen / DocsScreen）共享的抽屉控制句柄。
 *
 * 抽屉的展开/收起本身由 DrawerShell 的 reanimated shared value 驱动；JS 这一侧只需要：
 *  - `open()` —— 顶层页左上角汉堡按钮调用
 *  - `setActive(active)` —— DrawerContent 点条目时调用，DrawerShell 接住后 unmount/remount 主页
 *  - `active` —— 当前 active 顶层页，让 DrawerContent 给条目加高亮
 *  - `presentProfileSheet()` —— 抽屉底栏头像按钮调用，从底部弹起 ProfileSheet
 */
import { createContext, useCallback, useContext } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import type { DrawerActive } from '../../navigation/types';

export type DrawerHandle = {
  open: () => void;
  close: () => void;
  /** 切换抽屉/侧栏开合。compact 覆盖式抽屉与 iPad push 侧栏通用——汉堡按钮调它。 */
  toggle: () => void;
  active: DrawerActive;
  setActive: (a: DrawerActive) => void;
  presentProfileSheet: () => void;
  /** 让位 iOS overlay 左缘开抽屉热区。Docs 窄版自行处理目录/预览手势；
   *  宽版目录收起时先露目录，展开后恢复全局热区。固定侧栏与关闭手势不受影响。 */
  setOpenGestureSuppressed?: (suppressed: boolean) => void;
  /** 仅隐藏全局侧栏胶囊，不改变侧栏开关或边缘手势。 */
  setSidebarHandleHidden?: (hidden: boolean) => void;
};

const DrawerContext = createContext<DrawerHandle | null>(null);

export const DrawerProvider = DrawerContext.Provider;

/** 支持独立栈里的 Chat；离开页面或退出分栏时恢复侧栏胶囊。 */
export function useReportSidebarHandleHidden(hidden: boolean) {
  const setter = useContext(DrawerContext)?.setSidebarHandleHidden;
  useFocusEffect(useCallback(() => {
    setter?.(hidden);
    return () => setter?.(false);
  }, [setter, hidden]));
}

export function useDrawer(): DrawerHandle {
  const v = useContext(DrawerContext);
  if (!v) throw new Error('useDrawer must be used inside <DrawerProvider>');
  return v;
}
