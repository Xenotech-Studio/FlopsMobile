import { NativeModules, Platform } from 'react-native';
import {
  applyCobrowserObscuredBottomInset,
  isCobrowserObscuredInsetsSupported,
} from '../src/utils/cobrowserNativeInset';

describe('cobrowserNativeInset (iOS 26+ WKWebView.obscuredContentInsets 桥接与安全回退)', () => {
  const origPlatform = Platform.OS;
  const origModule = NativeModules.FlopsWebViewInsetModule;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: origPlatform, configurable: true });
    NativeModules.FlopsWebViewInsetModule = origModule;
  });

  test('iOS 26+ 原生模块支持时：正确上报支持、四舍五入并安全钳制负值/非有限值、忽略空 ID 与原生异常', () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const setObscuredBottomInset = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: true,
      setObscuredBottomInset,
    };

    expect(isCobrowserObscuredInsetsSupported()).toBe(true);
    expect(applyCobrowserObscuredBottomInset('  cobrowser-web-viewport-tab1  ', 47.6)).toBe(true);
    expect(setObscuredBottomInset).toHaveBeenLastCalledWith('cobrowser-web-viewport-tab1', 48);

    expect(applyCobrowserObscuredBottomInset('cobrowser-web-viewport-tab1', -12)).toBe(true);
    expect(setObscuredBottomInset).toHaveBeenLastCalledWith('cobrowser-web-viewport-tab1', 0);

    expect(applyCobrowserObscuredBottomInset('cobrowser-web-viewport-tab1', Number.NaN)).toBe(true);
    expect(setObscuredBottomInset).toHaveBeenLastCalledWith('cobrowser-web-viewport-tab1', 0);

    expect(applyCobrowserObscuredBottomInset('   ', 48)).toBe(false);
    expect(setObscuredBottomInset).toHaveBeenCalledTimes(3);

    setObscuredBottomInset.mockImplementationOnce(() => {
      throw new Error('native bridge failure');
    });
    expect(applyCobrowserObscuredBottomInset('cobrowser-web-viewport-tab1', 48)).toBe(false);
  });

  test('iOS 15–18（isObscuredContentInsetsSupported=false）或未重编旧二进制：安全回退为 false 且不调用原生方法', () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const setObscuredBottomInset = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: false,
      setObscuredBottomInset,
    };

    expect(isCobrowserObscuredInsetsSupported()).toBe(false);
    expect(applyCobrowserObscuredBottomInset('cobrowser-web-viewport-tab1', 48)).toBe(false);
    expect(setObscuredBottomInset).not.toHaveBeenCalled();

    NativeModules.FlopsWebViewInsetModule = undefined;
    expect(isCobrowserObscuredInsetsSupported()).toBe(false);
    expect(applyCobrowserObscuredBottomInset('cobrowser-web-viewport-tab1', 48)).toBe(false);
  });

  test('Android 端恒返回 false，绝不误调 iOS 原生模块', () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const setObscuredBottomInset = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: true,
      setObscuredBottomInset,
    };

    expect(isCobrowserObscuredInsetsSupported()).toBe(false);
    expect(applyCobrowserObscuredBottomInset('cobrowser-web-viewport-tab1', 48)).toBe(false);
    expect(setObscuredBottomInset).not.toHaveBeenCalled();
  });
});
