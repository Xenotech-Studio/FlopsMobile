import { NativeModules, Platform } from 'react-native';
import {
  COBROWSER_NATIVE_INSET_TIMEOUT_MS,
  COBROWSER_NATIVE_RELOAD_PROTOCOL_VERSION,
  applyCobrowserObscuredBottomInset,
  cancelCobrowserObscuredBottomInset,
  cancelCobrowserReloadNative,
  clearCobrowserObscuredBottomInset,
  cobrowserUrlsMatchIgnoringFragment,
  createOpaqueCobrowserNativeRequestToken,
  createOpaqueCobrowserNativeTargetId,
  getCobrowserNativeReloadCapability,
  isCobrowserNativeReloadSupported,
  isCobrowserObscuredInsetsSupported,
  isPlainGetWebViewSource,
  mayHaveDispatchedNativeReload,
  mayHaveMutatedNativeObscuredInset,
  reloadCobrowserWebViewNative,
} from '../src/utils/cobrowserNativeInset';

describe('cobrowserNativeInset (每请求独立 requestToken、精准取消、回读校验与防叠加清零)', () => {
  const origPlatform = Platform.OS;
  const origModule = NativeModules.FlopsWebViewInsetModule;
  const origControlModule = NativeModules.FlopsWebViewControlModule;

  afterEach(() => {
    jest.useRealTimers();
    Object.defineProperty(Platform, 'OS', { value: origPlatform, configurable: true });
    NativeModules.FlopsWebViewInsetModule = origModule;
    NativeModules.FlopsWebViewControlModule = origControlModule;
  });

  test('createOpaqueCobrowserNativeTargetId / RequestToken：严格唯一且不含敏感值', () => {
    const t1 = createOpaqueCobrowserNativeTargetId();
    const t2 = createOpaqueCobrowserNativeTargetId();
    const r1 = createOpaqueCobrowserNativeRequestToken();
    const r2 = createOpaqueCobrowserNativeRequestToken();
    expect(t1).not.toBe(t2);
    expect(r1).not.toBe(r2);
    expect(t1).toMatch(/^cbwv_\d+_[a-z0-9]+$/);
    expect(r1).toMatch(/^cbreq_\d+_[a-z0-9]+$/);
    expect(COBROWSER_NATIVE_INSET_TIMEOUT_MS).toBeGreaterThan(0);
    expect(mayHaveMutatedNativeObscuredInset('timeout')).toBe(true);
    expect(mayHaveMutatedNativeObscuredInset('error')).toBe(true);
    expect(mayHaveMutatedNativeObscuredInset('verify_mismatch')).toBe(true);
    expect(mayHaveMutatedNativeObscuredInset('not_found')).toBe(false);
    expect(mayHaveMutatedNativeObscuredInset('ambiguous_target')).toBe(false);
    expect(mayHaveMutatedNativeObscuredInset('unsupported')).toBe(false);
  });

  test('iOS 26+ 确认回执：校验 requestToken 与回读值，显式 clear 写入 0 并校验回执', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const setObscuredBottomInset = jest.fn();
    const cancelObscuredBottomInset = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: true,
      setObscuredBottomInset,
      cancelObscuredBottomInset,
    };

    expect(isCobrowserObscuredInsetsSupported()).toBe(true);

    // 1) 正常确认回执
    setObscuredBottomInset.mockImplementationOnce(
      async (_id: string, bottom: number, token: string) => ({
        applied: true,
        appliedBottom: bottom,
        reason: 'ok',
        requestToken: token,
      }),
    );
    const res1 = await applyCobrowserObscuredBottomInset('  cbwv_1_abc  ', 47.6, {
      requestToken: 'cbreq_1_aaa',
    });
    expect(res1).toEqual({
      applied: true,
      appliedBottom: 48,
      reason: 'ok',
      requestToken: 'cbreq_1_aaa',
    });
    expect(setObscuredBottomInset).toHaveBeenLastCalledWith('cbwv_1_abc', 48, 'cbreq_1_aaa');

    // 2) 显式清零 clearCobrowserObscuredBottomInset -> 请求写入 0 并验证回读 0
    setObscuredBottomInset.mockImplementationOnce(
      async (_id: string, bottom: number, token: string) => ({
        applied: true,
        appliedBottom: bottom,
        reason: 'ok',
        requestToken: token,
      }),
    );
    const cleared = await clearCobrowserObscuredBottomInset('cbwv_1_abc', {
      requestToken: 'cbreq_2_clr',
    });
    expect(cleared).toEqual({
      applied: true,
      appliedBottom: 0,
      reason: 'ok',
      requestToken: 'cbreq_2_clr',
    });
    expect(setObscuredBottomInset).toHaveBeenLastCalledWith('cbwv_1_abc', 0, 'cbreq_2_clr');

    // 3) 回读值不匹配 -> verify_mismatch 且保留实际回读值供防叠加判定
    setObscuredBottomInset.mockResolvedValueOnce({
      applied: false,
      appliedBottom: 48,
      reason: 'verify_mismatch',
      requestToken: 'cbreq_3_mis',
    });
    await expect(
      applyCobrowserObscuredBottomInset('cbwv_1_abc', 16, { requestToken: 'cbreq_3_mis' }),
    ).resolves.toEqual({
      applied: false,
      appliedBottom: 48,
      reason: 'verify_mismatch',
      requestToken: 'cbreq_3_mis',
    });

    // 4) 返回的 requestToken 与请求不匹配 -> 按 cancelled 拒绝
    setObscuredBottomInset.mockResolvedValueOnce({
      applied: true,
      appliedBottom: 48,
      reason: 'ok',
      requestToken: 'cbreq_stale_other',
    });
    await expect(
      applyCobrowserObscuredBottomInset('cbwv_1_abc', 48, { requestToken: 'cbreq_4_cur' }),
    ).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'cancelled',
      requestToken: 'cbreq_4_cur',
    });

    // 5) 显式取消按精确 token 转发；未传 token 时传空串（仅整实例销毁用）
    cancelCobrowserObscuredBottomInset('cbwv_1_abc', 'cbreq_4_cur');
    expect(cancelObscuredBottomInset).toHaveBeenLastCalledWith('cbwv_1_abc', 'cbreq_4_cur');
    cancelCobrowserObscuredBottomInset('cbwv_1_abc');
    expect(cancelObscuredBottomInset).toHaveBeenLastCalledWith('cbwv_1_abc', '');
  });

  test('旧请求桥悬挂超时：仅按旧 requestToken 精确取消，绝不误取消同一 nativeId 上的新请求', async () => {
    jest.useFakeTimers();
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });

    // 模拟真实 Swift 端按 pending.token 精确取消的行为
    let activeNative: { id: string; token: string; resolve: (v: unknown) => void } | null = null;
    const cancelLog: Array<[string, string]> = [];
    const setObscuredBottomInset = jest.fn((id: string, _bottom: number, token: string) => {
      return new Promise((resolve) => {
        activeNative = { id, token, resolve };
      });
    });
    const cancelObscuredBottomInset = jest.fn((id: string, token: string) => {
      cancelLog.push([id, token]);
      if (activeNative && activeNative.id === id && (!token || activeNative.token === token)) {
        const cur = activeNative;
        activeNative = null;
        cur.resolve({
          applied: false,
          appliedBottom: 0,
          reason: 'cancelled',
          requestToken: cur.token,
        });
      }
    });

    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: true,
      setObscuredBottomInset,
      cancelObscuredBottomInset,
    };

    // 请求 1 发起并悬挂（超时 200ms），紧接着同一 nativeId 上发起请求 2（超时 1000ms）
    const p1 = applyCobrowserObscuredBottomInset('cbwv_7_same', 48, {
      timeoutMs: 200,
      requestToken: 'cbreq_old_1',
    });
    const p2 = applyCobrowserObscuredBottomInset('cbwv_7_same', 16, {
      timeoutMs: 1000,
      requestToken: 'cbreq_new_2',
    });

    // 推进 210ms：请求 1 超时并按 cbreq_old_1 取消 -> 不影响请求 2！
    jest.advanceTimersByTime(210);
    await expect(p1).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'timeout',
      requestToken: 'cbreq_old_1',
    });
    expect(cancelLog).toEqual([['cbwv_7_same', 'cbreq_old_1']]);
    expect(activeNative).not.toBeNull();
    expect((activeNative as unknown as { token: string }).token).toBe('cbreq_new_2');

    // 请求 2 正常返回确认回执
    (activeNative as unknown as { resolve: (v: unknown) => void }).resolve({
      applied: true,
      appliedBottom: 16,
      reason: 'ok',
      requestToken: 'cbreq_new_2',
    });
    await expect(p2).resolves.toEqual({
      applied: true,
      appliedBottom: 16,
      reason: 'ok',
      requestToken: 'cbreq_new_2',
    });
  });

  test('iOS 15–18（unsupported）、未重编旧二进制（module_missing）及 Android：明确回退且绝不调用原生设置', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const setObscuredBottomInset = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: false,
      setObscuredBottomInset,
    };
    await expect(
      applyCobrowserObscuredBottomInset('cbwv_2_ios18', 48, { requestToken: 'cbreq_u1' }),
    ).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'unsupported',
      requestToken: 'cbreq_u1',
    });
    expect(setObscuredBottomInset).not.toHaveBeenCalled();

    NativeModules.FlopsWebViewInsetModule = undefined;
    await expect(
      applyCobrowserObscuredBottomInset('cbwv_2_missing', 48, { requestToken: 'cbreq_u2' }),
    ).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'module_missing',
      requestToken: 'cbreq_u2',
    });

    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: true,
      setObscuredBottomInset,
    };
    await expect(
      applyCobrowserObscuredBottomInset('cbwv_2_android', 48, { requestToken: 'cbreq_u3' }),
    ).resolves.toEqual({
      applied: false,
      appliedBottom: 0,
      reason: 'unsupported',
      requestToken: 'cbreq_u3',
    });
    expect(setObscuredBottomInset).not.toHaveBeenCalled();
  });

  test('reloadCobrowserWebViewNative（iOS / Android 权威零重建刷新桥）：回执校验、语义开关、超时精确取消与至多一次分类', async () => {
    // 0) URL 忽略 fragment 比较与纯 GET source 判定
    expect(
      cobrowserUrlsMatchIgnoringFragment(
        'https://EXAMPLE.com:443#top',
        'https://example.com/',
      ),
    ).toBe(true);
    expect(
      cobrowserUrlsMatchIgnoringFragment(
        'https://example.com/a?x=1',
        'https://example.com/a?x=2',
      ),
    ).toBe(false);
    expect(isPlainGetWebViewSource({ uri: 'https://example.com/p' })).toBe(true);
    expect(isPlainGetWebViewSource({ uri: 'https://example.com/p', method: 'GET' })).toBe(true);
    expect(isPlainGetWebViewSource({ uri: 'https://example.com/p', method: 'POST' })).toBe(false);
    expect(isPlainGetWebViewSource({ uri: 'https://example.com/p', body: 'k=v' })).toBe(false);
    expect(
      isPlainGetWebViewSource({ uri: 'https://example.com/p', headers: { Authorization: 'x' } }),
    ).toBe(false);
    expect(isPlainGetWebViewSource({ html: '<p>hi</p>', uri: 'https://example.com/p' })).toBe(
      false,
    );

    // 派发未知态（严禁重投）vs 明确未派发态
    expect(mayHaveDispatchedNativeReload('timeout')).toBe(true);
    expect(mayHaveDispatchedNativeReload('error')).toBe(true);
    expect(mayHaveDispatchedNativeReload('unsafe_request_semantics')).toBe(false);
    expect(mayHaveDispatchedNativeReload('cancelled')).toBe(false);
    expect(mayHaveDispatchedNativeReload('not_visible')).toBe(false);
    expect(mayHaveDispatchedNativeReload('not_found')).toBe(false);
    expect(mayHaveDispatchedNativeReload('module_missing')).toBe(false);
    expect(mayHaveDispatchedNativeReload('incompatible_bridge')).toBe(false);
    expect(mayHaveDispatchedNativeReload('reload_unavailable')).toBe(false);

    // 0b) 旧版 3 参原生二进制（如 ee508c2 热更未重编：缺少 nativeReloadProtocolVersion=2 或缺少 cancelReloadWebView）
    //     严禁尝试调用不兼容签名，必须返回 legacy_incompatible / incompatible_bridge
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const legacy3ArgIosReload = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isNativeReloadSupported: true,
      reloadWebView: legacy3ArgIosReload,
    };
    expect(getCobrowserNativeReloadCapability()).toBe('legacy_incompatible');
    expect(isCobrowserNativeReloadSupported()).toBe(false);
    await expect(
      reloadCobrowserWebViewNative('cbwv_old_ios', 'https://legacy.example.com/', {
        allowInitialGetReplay: true,
        requestToken: 'cbreq_legacy_ios',
      }),
    ).resolves.toEqual({
      reloaded: false,
      method: 'none',
      reason: 'incompatible_bridge',
      requestToken: 'cbreq_legacy_ios',
    });
    expect(legacy3ArgIosReload).not.toHaveBeenCalled();

    // 协议版本不匹配（例如 v1）同样禁止调用
    const mismatchCancel = jest.fn();
    NativeModules.FlopsWebViewInsetModule = {
      isNativeReloadSupported: true,
      nativeReloadProtocolVersion: 1,
      reloadWebView: legacy3ArgIosReload,
      cancelReloadWebView: mismatchCancel,
    };
    expect(getCobrowserNativeReloadCapability()).toBe('legacy_incompatible');
    cancelCobrowserReloadNative('cbwv_old_ios', 'tok');
    expect(mismatchCancel).not.toHaveBeenCalled();

    // 1) iOS v2：支持已提交原地 wkwebview_reload、未提交/失败纯 GET wkwebview_load_request、语义不安全拒绝与超时精确取消
    const iosCancel = jest.fn();
    const iosReload = jest
      .fn()
      .mockResolvedValueOnce({
        reloaded: true,
        method: 'wkwebview_load_request',
        reason: 'ok',
        requestToken: 'cbreq_r1',
      })
      .mockResolvedValueOnce({
        reloaded: true,
        method: 'wkwebview_reload',
        reason: 'ok',
        requestToken: 'cbreq_r2',
      })
      .mockResolvedValueOnce({
        reloaded: false,
        method: 'none',
        reason: 'unsafe_request_semantics',
        requestToken: 'cbreq_r3',
      })
      .mockImplementationOnce(() => new Promise(() => {}));
    NativeModules.FlopsWebViewInsetModule = {
      isNativeReloadSupported: true,
      nativeReloadProtocolVersion: COBROWSER_NATIVE_RELOAD_PROTOCOL_VERSION,
      reloadWebView: iosReload,
      cancelReloadWebView: iosCancel,
    };
    expect(getCobrowserNativeReloadCapability()).toBe('v2_ready');
    expect(isCobrowserNativeReloadSupported()).toBe(true);
    await expect(
      reloadCobrowserWebViewNative('cbwv_10_ios', 'http://localtest.me:18932/probe/uncommitted', {
        allowInitialGetReplay: true,
        requestToken: 'cbreq_r1',
      }),
    ).resolves.toEqual({
      reloaded: true,
      method: 'wkwebview_load_request',
      reason: 'ok',
      requestToken: 'cbreq_r1',
    });
    expect(iosReload).toHaveBeenNthCalledWith(
      1,
      'cbwv_10_ios',
      'http://localtest.me:18932/probe/uncommitted',
      true,
      'cbreq_r1',
    );
    await expect(
      reloadCobrowserWebViewNative('cbwv_10_ios', 'http://localtest.me:18932/probe/committed', {
        allowInitialGetReplay: false,
        requestToken: 'cbreq_r2',
      }),
    ).resolves.toEqual({
      reloaded: true,
      method: 'wkwebview_reload',
      reason: 'ok',
      requestToken: 'cbreq_r2',
    });
    await expect(
      reloadCobrowserWebViewNative('cbwv_10_ios', 'http://localtest.me:18932/probe/redirect-start', {
        allowInitialGetReplay: false,
        requestToken: 'cbreq_r3',
      }),
    ).resolves.toEqual({
      reloaded: false,
      method: 'none',
      reason: 'unsafe_request_semantics',
      requestToken: 'cbreq_r3',
    });

    // 超时场景：精确取消本次 token 并返回 timeout
    await expect(
      reloadCobrowserWebViewNative('cbwv_10_ios', 'http://localtest.me:18932/probe/hang', {
        allowInitialGetReplay: true,
        requestToken: 'cbreq_r_timeout',
        timeoutMs: 15,
      }),
    ).resolves.toEqual({
      reloaded: false,
      method: 'none',
      reason: 'timeout',
      requestToken: 'cbreq_r_timeout',
    });
    expect(iosCancel).toHaveBeenCalledWith('cbwv_10_ios', 'cbreq_r_timeout');

    // 实例级失效取消（空 token）
    cancelCobrowserReloadNative('cbwv_10_ios', '');
    expect(iosCancel).toHaveBeenCalledWith('cbwv_10_ios', '');

    // 2) Android：旧版 3 参不兼容拒绝 + v2 路由至 FlopsWebViewControlModule.reloadWebView / cancelReloadWebView
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const legacyAndroidReload = jest.fn();
    NativeModules.FlopsWebViewControlModule = {
      isNativeReloadSupported: true,
      reloadWebView: legacyAndroidReload,
    };
    expect(getCobrowserNativeReloadCapability()).toBe('legacy_incompatible');
    await expect(
      reloadCobrowserWebViewNative('cbwv_old_and', 'https://docs.example.com/slow', {
        allowInitialGetReplay: true,
        requestToken: 'cbreq_old_and',
      }),
    ).resolves.toEqual({
      reloaded: false,
      method: 'none',
      reason: 'incompatible_bridge',
      requestToken: 'cbreq_old_and',
    });
    expect(legacyAndroidReload).not.toHaveBeenCalled();

    const androidReload = jest.fn().mockResolvedValue({
      reloaded: true,
      method: 'android_webview_load_url',
      reason: 'ok',
      requestToken: 'cbreq_a1',
    });
    const androidCancel = jest.fn();
    NativeModules.FlopsWebViewControlModule = {
      isNativeReloadSupported: true,
      nativeReloadProtocolVersion: COBROWSER_NATIVE_RELOAD_PROTOCOL_VERSION,
      reloadWebView: androidReload,
      cancelReloadWebView: androidCancel,
    };
    expect(getCobrowserNativeReloadCapability()).toBe('v2_ready');
    expect(isCobrowserNativeReloadSupported()).toBe(true);
    await expect(
      reloadCobrowserWebViewNative('cbwv_11_and', 'https://docs.example.com/slow', {
        allowInitialGetReplay: true,
        requestToken: 'cbreq_a1',
      }),
    ).resolves.toEqual({
      reloaded: true,
      method: 'android_webview_load_url',
      reason: 'ok',
      requestToken: 'cbreq_a1',
    });
    expect(androidReload).toHaveBeenCalledWith(
      'cbwv_11_and',
      'https://docs.example.com/slow',
      true,
      'cbreq_a1',
    );
    cancelCobrowserReloadNative('cbwv_11_and', 'cbreq_a1');
    expect(androidCancel).toHaveBeenCalledWith('cbwv_11_and', 'cbreq_a1');

    // 3) 模块缺失（未重编旧二进制）明确返回 module_missing
    NativeModules.FlopsWebViewControlModule = undefined;
    expect(isCobrowserNativeReloadSupported()).toBe(false);
    await expect(
      reloadCobrowserWebViewNative('cbwv_11_and', 'https://docs.example.com/slow', {
        allowInitialGetReplay: true,
        requestToken: 'cbreq_a2',
      }),
    ).resolves.toEqual({
      reloaded: false,
      method: 'none',
      reason: 'module_missing',
      requestToken: 'cbreq_a2',
    });
  });
});
