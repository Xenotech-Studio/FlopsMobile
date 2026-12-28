import { NativeModules, Platform } from 'react-native';
import {
  applyCobrowserObscuredBottomInset,
  cancelCobrowserObscuredBottomInset,
  createOpaqueCobrowserNativeTargetId,
  isCobrowserObscuredInsetsSupported,
} from '../src/utils/cobrowserNativeInset';

describe('cobrowserNativeInset (iOS 26+ 唯一不透明 nativeID、确认回执、取消与失败回退)', () => {
  const origPlatform = Platform.OS;
  const origModule = NativeModules.FlopsWebViewInsetModule;

  afterEach(() => {
    jest.useRealTimers();
    Object.defineProperty(Platform, 'OS', { value: origPlatform, configurable: true });
    NativeModules.FlopsWebViewInsetModule = origModule;
  });

  test('createOpaqueCobrowserNativeTargetId：每次生成严格唯一的不透明 ID，不含敏感值', () => {
    const a = createOpaqueCobrowserNativeTargetId();
    const b = createOpaqueCobrowserNativeTargetId();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^cbwv_\d+_[a-z0-9]+$/);
    expect(b).toMatch(/^cbwv_\d+_[a-z0-9]+$/);
  });

  test('iOS 26+ 原生确认回执：仅在 applied=true 且回读值匹配时确认成功；不匹配/歧义/未找到/异常均返回明确 reason', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const setObscuredBottomInset = jest.fn();
    const cancelObscuredBottomInset = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: true,
      setObscuredBottomInset,
      cancelObscuredBottomInset,
    };

    expect(isCobrowserObscuredInsetsSupported()).toBe(true);

    // 1) 正常确认回执（四舍五入并裁剪空格）
    setObscuredBottomInset.mockResolvedValueOnce({
      applied: true,
      appliedBottom: 48,
      reason: 'ok',
    });
    await expect(applyCobrowserObscuredBottomInset('  cbwv_1_abc  ', 47.6)).resolves.toEqual({
      applied: true,
      appliedBottom: 48,
      reason: 'ok',
    });
    expect(setObscuredBottomInset).toHaveBeenLastCalledWith('cbwv_1_abc', 48);

    // 2) 负值与 NaN 钳制为 0
    setObscuredBottomInset.mockResolvedValueOnce({
      applied: true,
      appliedBottom: 0,
      reason: 'ok',
    });
    await expect(applyCobrowserObscuredBottomInset('cbwv_1_abc', -12)).resolves.toEqual({
      applied: true,
      appliedBottom: 0,
      reason: 'ok',
    });
    expect(setObscuredBottomInset).toHaveBeenLastCalledWith('cbwv_1_abc', 0);

    // 3) 原生宣称 applied=true 但回读值与请求值不符 -> verify_mismatch 保守拒绝
    setObscuredBottomInset.mockResolvedValueOnce({
      applied: true,
      appliedBottom: 12,
      reason: 'ok',
    });
    await expect(applyCobrowserObscuredBottomInset('cbwv_1_abc', 48)).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'verify_mismatch',
    });

    // 4) 目标歧义 / 未找到 / WebView 未找到 -> 透传可诊断 reason
    for (const reason of ['ambiguous_target', 'ambiguous_webview', 'not_found', 'webview_not_found'] as const) {
      setObscuredBottomInset.mockResolvedValueOnce({
        applied: false,
        appliedBottom: 0,
        reason,
      });
      await expect(applyCobrowserObscuredBottomInset('cbwv_1_abc', 48)).resolves.toEqual({
        applied: false,
        appliedBottom: 0,
        reason,
      });
    }

    // 5) 空 ID 拒绝，不触原生
    const callsBefore = setObscuredBottomInset.mock.calls.length;
    await expect(applyCobrowserObscuredBottomInset('   ', 48)).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'empty_id',
    });
    expect(setObscuredBottomInset).toHaveBeenCalledTimes(callsBefore);

    // 6) 原生抛异常或 reject -> error 回退
    setObscuredBottomInset.mockRejectedValueOnce(new Error('native bridge failure'));
    await expect(applyCobrowserObscuredBottomInset('cbwv_1_abc', 48)).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'error',
    });

    // 7) 显式取消转发
    cancelCobrowserObscuredBottomInset('  cbwv_1_abc  ');
    expect(cancelObscuredBottomInset).toHaveBeenCalledWith('cbwv_1_abc');
  });

  test('原生 Promise 挂起超时：自动取消在途查找并返回 timeout 回执', async () => {
    jest.useFakeTimers();
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const setObscuredBottomInset = jest.fn(() => new Promise(() => {}));
    const cancelObscuredBottomInset = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: true,
      setObscuredBottomInset,
      cancelObscuredBottomInset,
    };

    const pending = applyCobrowserObscuredBottomInset('cbwv_99_hang', 48, { timeoutMs: 250 });
    jest.advanceTimersByTime(260);
    await expect(pending).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'timeout',
    });
    expect(cancelObscuredBottomInset).toHaveBeenCalledWith('cbwv_99_hang');
  });

  test('iOS 15–18（unsupported）、未重编旧二进制（module_missing）及 Android：明确回退且绝不调用原生设置', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const setObscuredBottomInset = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: false,
      setObscuredBottomInset,
    };
    expect(isCobrowserObscuredInsetsSupported()).toBe(false);
    await expect(applyCobrowserObscuredBottomInset('cbwv_2_ios18', 48)).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'unsupported',
    });
    expect(setObscuredBottomInset).not.toHaveBeenCalled();

    NativeModules.FlopsWebViewInsetModule = undefined;
    expect(isCobrowserObscuredInsetsSupported()).toBe(false);
    await expect(applyCobrowserObscuredBottomInset('cbwv_2_missing', 48)).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'module_missing',
    });

    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: true,
      setObscuredBottomInset,
    };
    expect(isCobrowserObscuredInsetsSupported()).toBe(false);
    await expect(applyCobrowserObscuredBottomInset('cbwv_2_android', 48)).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'unsupported',
    });
    expect(setObscuredBottomInset).not.toHaveBeenCalled();
  });
});
