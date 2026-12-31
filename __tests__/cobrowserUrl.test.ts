/**
 * CoBrowser 应用内 WebView URL 安全校验、远端网络语义区分、内嵌 userinfo 拦截、
 * 地址栏输入规整、页面内导航/弹窗拦截与 iOS ATS HTTPS 升级测试。
 */
import fs from 'fs';
import path from 'path';
import {
  classifyCobrowserUrl,
  decideWebViewNavigation,
  normalizeAddressBarInput,
  upgradeHttpToHttpsUrl,
} from '../src/utils/cobrowserUrl';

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
  ])('禁止非 http(s) 或危险地址在应用内 WebView 加载：%s', (raw) => {
    const info = classifyCobrowserUrl(raw);
    expect(info.canLoadInWebView).toBe(false);
    expect(info.loadUrl).toBeNull();
    expect(info.kind).toBe('dangerous');
  });

  test('空地址不可加载且不抛错', () => {
    for (const raw of ['', '   ', null, undefined]) {
      const info = classifyCobrowserUrl(raw);
      expect(info.kind).toBe('empty');
      expect(info.canLoadInWebView).toBe(false);
      expect(info.loadUrl).toBeNull();
    }
  });
});

describe('classifyCobrowserUrl: 桌面内部页与敏感路径脱敏', () => {
  test('flops://newtab 明确识别为桌面默认页且禁止 WebView 加载', () => {
    const info = classifyCobrowserUrl('flops://newtab');
    expect(info.kind).toBe('internal');
    expect(info.isNewtab).toBe(true);
    expect(info.canLoadInWebView).toBe(false);
    expect(info.loadUrl).toBeNull();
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
  ])('内部页 %s 禁止加载且不暴露敏感 query/路径', (raw) => {
    const info = classifyCobrowserUrl(raw);
    expect(info.kind).toBe('internal');
    expect(info.isNewtab).toBe(false);
    expect(info.canLoadInWebView).toBe(false);
    expect(info.loadUrl).toBeNull();
    expect(info.displayUrl).not.toContain('bank');
    expect(info.displayUrl).not.toContain('passwords');
  });
});

describe('classifyCobrowserUrl: userinfo 拦截与 query/fragment 完整保留', () => {
  test('拒绝加载含 user:pass@ 的 URL，并在展示文本中剥离 userinfo', () => {
    const info = classifyCobrowserUrl('https://alice:super-secret@example.com/dashboard?tab=1');
    expect(info.kind).toBe('credentials_embedded');
    expect(info.canLoadInWebView).toBe(false);
    expect(info.loadUrl).toBeNull();
    expect(info.displayUrl).not.toContain('alice');
    expect(info.displayUrl).not.toContain('super-secret');
    expect(info.displayUrl).toBe('https://example.com/dashboard?tab=1');
    expect(info.explanation).toContain('userinfo');
  });

  test('含长路径、query 与 fragment 的完整 URL 完整保留而不擅自截断', () => {
    const longUrl =
      'https://docs.example.com/workspace/project-alpha/item-1234567890/review/very-long-segment-name?token=ephemeral_abc_1234567890&view=full#section-details-999';
    const info = classifyCobrowserUrl(longUrl);
    expect(info.kind).toBe('public_https');
    expect(info.canLoadInWebView).toBe(true);
    expect(info.hasQueryOrFragment).toBe(true);
    expect(info.loadUrl).toBe(longUrl);
    expect(info.displayUrl).toBe(longUrl);
    expect(info.explanation).toContain('应用内本地加载');
    expect(info.explanation).toContain('独立登录态');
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
  ])('远端本机回环地址 %s 禁止在手机本地 WebView 加载并说明指向手机自身问题', (raw) => {
    const info = classifyCobrowserUrl(raw);
    expect(info.kind).toBe('remote_loopback');
    expect(info.canLoadInWebView).toBe(false);
    expect(info.loadUrl).toBeNull();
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
  ])('内网/局域网地址 %s 允许手机本地尝试加载并诚实说明相对远端网络', (raw) => {
    const info = classifyCobrowserUrl(raw);
    expect(info.kind).toBe('remote_lan');
    expect(info.canLoadInWebView).toBe(true);
    expect(info.loadUrl).toBeTruthy();
    expect(info.badge).toContain('内网');
    expect(info.explanation).toContain('内网/局域网');
    expect(info.explanation).toContain('当前网络');
    expect(info.explanation).not.toContain('仅当手机连在同一 Wi-Fi');
    expect(info.explanation).toContain('不共享电脑 Cookie');
  });

  test('公网 HTTPS / HTTP 地址允许应用内 WebView 加载并说明本地独立会话隔离', () => {
    const httpsInfo = classifyCobrowserUrl('https://docs.example.com/guide');
    expect(httpsInfo.kind).toBe('public_https');
    expect(httpsInfo.canLoadInWebView).toBe(true);
    expect(httpsInfo.hasQueryOrFragment).toBe(false);
    expect(httpsInfo.loadUrl).toBe('https://docs.example.com/guide');
    expect(httpsInfo.badge).toBeNull();
    expect(httpsInfo.explanation).toContain('应用内本地加载');
    expect(httpsInfo.explanation).toContain('独立登录态与 Cookie');
    expect(httpsInfo.explanation).toContain('不附带 Flops 授权');

    const httpInfo = classifyCobrowserUrl('http://example.com/page');
    expect(httpInfo.kind).toBe('public_http');
    expect(httpInfo.isCleartextHttp).toBe(true);
    expect(httpInfo.canLoadInWebView).toBe(true);
    expect(httpInfo.loadUrl).toBe('http://example.com/page');
    expect(httpInfo.badge).toBe('HTTP');
    expect(httpInfo.explanation).toContain('非加密 HTTP');
    expect(httpInfo.explanation).toContain('窃听或篡改');
    expect(httpInfo.explanation).toContain('独立登录态与 Cookie');
    expect(httpInfo.explanation).toContain('不附带 Flops 授权');

    // 显式输入 http:// 时不得自动改写为 https://（避免不支持 HTTPS 的站点打不开）
    const explicitHttp = normalizeAddressBarInput('http://example.com/legacy?a=1');
    expect(explicitHttp.kind).toBe('public_http');
    expect(explicitHttp.canLoadInWebView).toBe(true);
    expect(explicitHttp.loadUrl).toBe('http://example.com/legacy?a=1');
  });
});

describe('normalizeAddressBarInput & decideWebViewNavigation & upgradeHttpToHttpsUrl', () => {
  test('地址栏无协议域名自动补 https://，但仍严格拦截危险协议、内部页、localhost、userinfo 与空白', () => {
    const ok = normalizeAddressBarInput('docs.example.com/start');
    expect(ok.canLoadInWebView).toBe(true);
    expect(ok.loadUrl).toBe('https://docs.example.com/start');

    const blockedCases = [
      'javascript:alert(1)',
      'flops://newtab',
      'http://localhost:3000',
      'localhost:5173',
      'https://u:p@example.com/',
      'file:///etc/passwd',
      'not a valid url',
      '//evil.example.com',
    ];
    for (const input of blockedCases) {
      expect(normalizeAddressBarInput(input).canLoadInWebView).toBe(false);
    }
  });

  test('decideWebViewNavigation：主框架/弹窗严守白名单，子框架仅额外允许 about:blank / about:srcdoc', () => {
    expect(decideWebViewNavigation('https://example.com/a', { isTopFrame: true })).toEqual({
      allow: true,
      normalizedUrl: 'https://example.com/a',
    });
    expect(decideWebViewNavigation('about:blank', { isTopFrame: true }).allow).toBe(false);
    expect(decideWebViewNavigation('about:blank', { isTopFrame: false, isPopup: false })).toEqual({
      allow: true,
      normalizedUrl: 'about:blank',
    });
    expect(decideWebViewNavigation('about:srcdoc', { isTopFrame: false, isPopup: false })).toEqual({
      allow: true,
      normalizedUrl: 'about:srcdoc',
    });
    expect(decideWebViewNavigation('about:blank', { isTopFrame: false, isPopup: true }).allow).toBe(
      false,
    );
    expect(decideWebViewNavigation('flops://auth', { isTopFrame: false }).allow).toBe(false);
    expect(decideWebViewNavigation('javascript:alert(1)', { isTopFrame: false }).allow).toBe(false);
    expect(decideWebViewNavigation('http://127.0.0.1:8080/', { isTopFrame: false }).allow).toBe(
      false,
    );
    expect(
      decideWebViewNavigation('https://user:pass@example.com/', { isTopFrame: true, isPopup: true })
        .allow,
    ).toBe(false);
  });

  test('upgradeHttpToHttpsUrl 仅对可加载的明文 http:// 升级为 https://', () => {
    expect(upgradeHttpToHttpsUrl('http://example.com/a?x=1#h')).toBe(
      'https://example.com/a?x=1#h',
    );
    expect(upgradeHttpToHttpsUrl('https://example.com/a')).toBeNull();
    expect(upgradeHttpToHttpsUrl('http://localhost:3000/a')).toBeNull();
    expect(upgradeHttpToHttpsUrl('javascript:alert(1)')).toBeNull();
  });
});

describe('iOS Info.plist ATS 最小范围例外回归', () => {
  test('仅开启 NSAllowsArbitraryLoadsInWebContent，保持 NSAllowsArbitraryLoads=false 与既有例外不变', () => {
    const plistPath = path.resolve(__dirname, '../ios/FlopsMobile/Info.plist');
    const plist = fs.readFileSync(plistPath, 'utf8');
    const atsMatch = plist.match(
      /<key>NSAppTransportSecurity<\/key>\s*<dict>([\s\S]*?)<\/dict>\s*<key>/,
    );
    expect(atsMatch).not.toBeNull();
    const atsBlock = atsMatch![1];

    expect(atsBlock).toMatch(/<key>NSAllowsArbitraryLoads<\/key>\s*<false\/>/);
    expect(atsBlock).toMatch(/<key>NSAllowsArbitraryLoadsInWebContent<\/key>\s*<true\/>/);
    expect(atsBlock).toMatch(/<key>NSAllowsLocalNetworking<\/key>\s*<true\/>/);
    expect(atsBlock).toMatch(
      /<key>flops\.xenotech\.studio<\/key>\s*<dict>[\s\S]*?<key>NSExceptionAllowsInsecureHTTPLoads<\/key>\s*<true\/>/,
    );
  });
});
