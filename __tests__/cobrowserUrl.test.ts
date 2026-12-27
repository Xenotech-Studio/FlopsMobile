/**
 * CoBrowser URL 安全校验、远端网络含义区分、内嵌 userinfo 拦截、完整 URL 展示与本地打开边界测试。
 */
import { classifyCobrowserUrl, openCobrowserUrlLocally } from '../src/utils/cobrowserUrl';

describe('classifyCobrowserUrl: 安全白名单与危险协议拦截', () => {
  test.each([
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'blob:https://example.com/uuid',
    'vbscript:msgbox(1)',
    'intent://scan/#Intent;scheme=zxing;end',
    'tel:10086',
    'sms:+8613800138000',
    'mailto:user@example.com',
    'ftp://files.example.com/a.zip',
    'weixin://dl/scan',
    'itms-services://?action=download-manifest',
    'https://example.com/\r\nX-Injected: 1',
    'https://example.com/\u0000evil',
    'not-a-url',
    '//evil.example.com/phish',
  ])('禁止非 http(s) 或危险地址：%s', (raw) => {
    const info = classifyCobrowserUrl(raw);
    expect(info.canOpenLocally).toBe(false);
    expect(info.canCopyUrl).toBe(false);
    expect(info.openUrl).toBeNull();
    expect(info.kind).toBe('dangerous');
  });

  test('空地址不可打开且不抛错', () => {
    for (const raw of ['', '   ', null, undefined]) {
      const info = classifyCobrowserUrl(raw);
      expect(info.kind).toBe('empty');
      expect(info.canOpenLocally).toBe(false);
      expect(info.canCopyUrl).toBe(false);
      expect(info.openUrl).toBeNull();
    }
  });
});

describe('classifyCobrowserUrl: 桌面内部页与敏感路径脱敏', () => {
  test('flops://newtab 明确识别为桌面默认页且不可本地打开', () => {
    const info = classifyCobrowserUrl('flops://newtab');
    expect(info.kind).toBe('internal');
    expect(info.isNewtab).toBe(true);
    expect(info.canOpenLocally).toBe(false);
    expect(info.canCopyUrl).toBe(false);
    expect(info.openUrl).toBeNull();
    expect(info.explanation).toContain('默认页');
  });

  test.each([
    'flops://passwords?search=bank',
    'flops://history',
    'flops://data',
    'flops://permissions',
    'about:blank',
    'chrome://settings/passwords',
    'edge://settings',
    'devtools://devtools/bundled/inspector.html',
    'chrome-extension://abcdef/popup.html',
    'view-source:https://example.com',
  ])('内部页 %s 不可打开且不暴露敏感 query/路径', (raw) => {
    const info = classifyCobrowserUrl(raw);
    expect(info.kind).toBe('internal');
    expect(info.isNewtab).toBe(false);
    expect(info.canOpenLocally).toBe(false);
    expect(info.canCopyUrl).toBe(false);
    expect(info.displayUrl).not.toContain('bank');
    expect(info.displayUrl).not.toContain('passwords');
  });
});

describe('classifyCobrowserUrl: userinfo 拦截与 query/fragment 完整展示', () => {
  test('拒绝直接打开和复制带 user:pass@ 的 URL，并在展示文本中剥离 userinfo', () => {
    const info = classifyCobrowserUrl('https://alice:super-secret@example.com/dashboard?tab=1');
    expect(info.kind).toBe('credentials_embedded');
    expect(info.canOpenLocally).toBe(false);
    expect(info.canCopyUrl).toBe(false);
    expect(info.openUrl).toBeNull();
    expect(info.displayUrl).not.toContain('alice');
    expect(info.displayUrl).not.toContain('super-secret');
    expect(info.displayUrl).toBe('https://example.com/dashboard?tab=1');
    expect(info.explanation).toContain('userinfo');
  });

  test('含长路径、query 与 fragment 的完整 URL 不擅自截断且不宣称无凭据', () => {
    const longUrl =
      'https://docs.example.com/workspace/project-alpha/item-1234567890/review/very-long-segment-name?token=ephemeral_abc_1234567890&view=full#section-details-999';
    const info = classifyCobrowserUrl(longUrl);
    expect(info.kind).toBe('public_https');
    expect(info.canOpenLocally).toBe(true);
    expect(info.hasQueryOrFragment).toBe(true);
    expect(info.openUrl).toBe(longUrl);
    expect(info.displayUrl).toBe(longUrl);
    expect(info.explanation).toContain('完整链接');
    expect(info.explanation).not.toContain('无凭据');
  });
});

describe('classifyCobrowserUrl: localhost / 内网相对远端语义', () => {
  test.each([
    'http://localhost:3000/app',
    'http://LOCALHOST:5173',
    'http://sub.localhost:8080',
    'http://127.0.0.1:8080/api',
    'http://127.0.1.1:3000/',
    'http://0.0.0.0:9000',
    'http://[::1]:5173/',
    'http://[::ffff:127.0.0.1]:8080/',
    'http://2130706433:3000/',
    'http://0x7f000001:3000/',
    'http://host.docker.internal:8000',
  ])('远端本机回环地址 %s 禁用直接本地打开并说明指向手机自身问题', (raw) => {
    const info = classifyCobrowserUrl(raw);
    expect(info.kind).toBe('remote_loopback');
    expect(info.canOpenLocally).toBe(false);
    expect(info.openUrl).toBeNull();
    expect(info.canCopyUrl).toBe(true);
    expect(info.explanation).toContain('远端电脑');
    expect(info.explanation).toContain('手机自身');
  });

  test.each([
    'http://192.168.1.20:3000/dev',
    'http://10.0.0.12:8080',
    'http://172.16.4.8/',
    'http://100.64.0.9:8000',
    'http://169.254.1.5/',
    'http://[fd12:3456::1]:8080/',
    'http://[fe80::1]:8080/',
    'http://[::ffff:192.168.1.20]:3000/',
    'http://macbook.local:5173',
    'https://wiki.internal/docs',
    'http://gitlab:8080/org/repo',
  ])('内网/局域网地址 %s 精简说明相对远端网络与连通性，不写死“只有同一Wi-Fi/VPN”', (raw) => {
    const info = classifyCobrowserUrl(raw);
    expect(info.kind).toBe('remote_lan');
    expect(info.canOpenLocally).toBe(true);
    expect(info.openUrl).toBeTruthy();
    expect(info.badge).toContain('内网');
    expect(info.explanation).toContain('内网/局域网');
    expect(info.explanation).toContain('网络连通性');
    expect(info.explanation).not.toContain('仅当手机连在同一 Wi-Fi');
    expect(info.explanation).toContain('不共享电脑登录态');
  });

  test('公网 HTTPS / HTTP 地址允许本地打开并清晰说明本机独立访问与不复用电脑 Cookie', () => {
    const httpsInfo = classifyCobrowserUrl('https://docs.example.com/guide');
    expect(httpsInfo.kind).toBe('public_https');
    expect(httpsInfo.canOpenLocally).toBe(true);
    expect(httpsInfo.hasQueryOrFragment).toBe(false);
    expect(httpsInfo.openUrl).toBe('https://docs.example.com/guide');
    expect(httpsInfo.badge).toBeNull();
    expect(httpsInfo.explanation).toContain('手机系统浏览器');
    expect(httpsInfo.explanation).toContain('完整链接');
    expect(httpsInfo.explanation).toContain('本地登录态');
    expect(httpsInfo.explanation).toContain('不复用电脑 Cookie');

    const httpInfo = classifyCobrowserUrl('http://example.com/page');
    expect(httpInfo.kind).toBe('public_http');
    expect(httpInfo.isCleartextHttp).toBe(true);
    expect(httpInfo.canOpenLocally).toBe(true);
    expect(httpInfo.badge).toBe('HTTP');
  });
});

describe('openCobrowserUrlLocally: 真正打开前二次守卫与失败兜底', () => {
  test('公网地址按完整用户可见 URL 原样调用 opener', async () => {
    const opener = jest.fn().mockResolvedValue(undefined);
    const res = await openCobrowserUrlLocally('https://example.com/path?a=1#h', opener);
    expect(res).toEqual({ ok: true, openedUrl: 'https://example.com/path?a=1#h' });
    expect(opener).toHaveBeenCalledTimes(1);
    expect(opener).toHaveBeenCalledWith('https://example.com/path?a=1#h');
  });

  test('危险 scheme / 内部页 / localhost / 含 userinfo 地址绝不调用系统 opener', async () => {
    const opener = jest.fn().mockResolvedValue(undefined);
    for (const bad of [
      'javascript:alert(1)',
      'flops://newtab',
      'http://localhost:3000',
      'https://u:p@example.com/',
    ]) {
      const res = await openCobrowserUrlLocally(bad, opener);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('blocked');
    }
    expect(opener).not.toHaveBeenCalled();
  });

  test('系统无可用浏览器或 Linking.openURL 抛错时返回友好提示', async () => {
    const opener = jest.fn().mockRejectedValue(new Error('No Activity found to handle Intent'));
    const res = await openCobrowserUrlLocally('https://example.com/', opener);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('open_failed');
      expect(res.message).toContain('默认浏览器');
    }
  });
});
