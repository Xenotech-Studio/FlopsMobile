import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Appearance, Platform, useColorScheme } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  darkColors,
  lightColors,
  withLightPlatformListCanvas,
  type AppColors,
} from '../theme/appColors';

const STORAGE_KEY = '@FlopsMobile/themePreference';

export type ThemePreference = 'system' | 'light' | 'dark';

type ThemeContextValue = {
  preference: ThemePreference;
  setPreference: (p: ThemePreference) => Promise<void>;
  /** 解析后的亮/暗（已考虑用户选择与系统） */
  isDark: boolean;
  colors: AppColors;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

function applyNativeTheme(preference: ThemePreference) {
  // RN 0.84 在主线程覆盖所有 scene 的 UIWindow，材质、键盘和弹窗继承其 trait。
  // 本次只调整 iOS；unspecified 清除覆盖，恢复跟随系统。
  if (Platform.OS === 'ios') {
    Appearance.setColorScheme(preference === 'system' ? 'unspecified' : preference);
  }
}

function resolveDark(pref: ThemePreference, system: string | null | undefined): boolean {
  if (pref === 'light') return false;
  if (pref === 'dark') return true;
  return system === 'dark';
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const systemScheme = useColorScheme();
  const [preference, setPrefState] = useState<ThemePreference>('system');
  useEffect(() => {
    let cancelled = false;
    AsyncStorage.getItem(STORAGE_KEY).then((raw) => {
      if (cancelled) return;
      if (raw === 'light' || raw === 'dark' || raw === 'system') {
        applyNativeTheme(raw);
        setPrefState(raw);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const [systemOverride, setSystemOverride] = useState<string | null | undefined>(systemScheme);
  useEffect(() => {
    // setColorScheme('unspecified') 会暂时缓存 unspecified；原生 trait 未变时
    // 不会发通知。保留最近的有效外观，避免系统深色被误解析为浅色。
    if (systemScheme === 'light' || systemScheme === 'dark') {
      setSystemOverride(systemScheme);
    }
  }, [systemScheme]);

  useEffect(() => {
    if (preference !== 'system') return;
    const sub = Appearance.addChangeListener(({ colorScheme }) => {
      if (colorScheme === 'light' || colorScheme === 'dark') {
        setSystemOverride(colorScheme);
      }
    });
    return () => sub.remove();
  }, [preference]);

  const isDark = useMemo(
    () => resolveDark(preference, systemOverride),
    [preference, systemOverride]
  );

  const colors = useMemo(() => {
    const base = isDark ? darkColors : lightColors;
    return withLightPlatformListCanvas(isDark, base, Platform.OS);
  }, [isDark]);

  const setPreference = useCallback(async (p: ThemePreference) => {
    await AsyncStorage.setItem(STORAGE_KEY, p);
    applyNativeTheme(p);
    setPrefState(p);
  }, []);

  const value = useMemo(
    () => ({
      preference,
      setPreference,
      isDark,
      colors,
    }),
    [preference, setPreference, isDark, colors]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useAppTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useAppTheme must be used within ThemeProvider');
  }
  return ctx;
}

export const themePreferenceLabels: Record<ThemePreference, string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};
