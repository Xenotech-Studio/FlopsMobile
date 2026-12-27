import vm from 'vm';
import {
  COBROWSER_DARK_MODE_MAX_LUMINANCE,
  COBROWSER_LIGHT_MODE_MIN_LUMINANCE,
  COBROWSER_MIN_HEADER_CONTRAST,
  COBROWSER_PAGE_THEME_PROBE_JS,
  COBROWSER_THEME_MESSAGE_TYPE,
  compositeOverHex,
  contrastRatio,
  extractCobrowserSampledSurface,
  parseCssColor,
  relativeLuminance,
  resolveCobrowserPageTheme,
  resolveCompatibleTopChromeTheme,
} from '../src/utils/cobrowserPageTheme';

describe('cobrowserPageTheme', () => {
  describe('parseCssColor', () => {
    it('parses hex 3/4/6/8, rgb/rgba, CSS Color 4 slash syntax, hsl/hsla, and named colors', () => {
      expect(parseCssColor('#fff')).toEqual({ kind: 'color', r: 255, g: 255, b: 255, a: 1 });
      expect(parseCssColor('#0000')).toEqual({ kind: 'transparent' });
      expect(parseCssColor('#112233')).toEqual({ kind: 'color', r: 17, g: 34, b: 51, a: 1 });
      expect(parseCssColor('#11223380')).toEqual({
        kind: 'color',
        r: 17,
        g: 34,
        b: 51,
        a: 128 / 255,
      });
      expect(parseCssColor('rgb(248, 250, 252)')).toEqual({
        kind: 'color',
        r: 248,
        g: 250,
        b: 252,
        a: 1,
      });
      expect(parseCssColor('rgba(0, 0, 0, 0)')).toEqual({ kind: 'transparent' });
      expect(parseCssColor('rgb(10 20 30 / 50%)')).toEqual({
        kind: 'color',
        r: 10,
        g: 20,
        b: 30,
        a: 0.5,
      });
      expect(parseCssColor('hsl(0, 0%, 100%)')).toEqual({
        kind: 'color',
        r: 255,
        g: 255,
        b: 255,
        a: 1,
      });
      expect(parseCssColor('hsla(210 50% 10% / 0.8)')).toEqual({
        kind: 'color',
        r: 13,
        g: 25,
        b: 38,
        a: 0.8,
      });
      expect(parseCssColor('WhiteSmoke')).toEqual({ kind: 'color', r: 245, g: 245, b: 245, a: 1 });
      expect(parseCssColor('transparent')).toEqual({ kind: 'transparent' });
      expect(parseCssColor('not-a-color')).toBeNull();
      expect(parseCssColor('x'.repeat(80))).toBeNull();
      expect(parseCssColor(null)).toBeNull();
    });
  });

  describe('compositeOverHex & surface extraction', () => {
    it('composites semi-transparent colors over base canvas before judging', () => {
      // 50% black over white -> #808080 (mid gray)
      expect(compositeOverHex({ r: 0, g: 0, b: 0, a: 0.5 }, '#ffffff')).toBe('#808080');
      // 10% black over white -> #e6e6e6 (light gray)
      expect(compositeOverHex({ r: 0, g: 0, b: 0, a: 0.1 }, '#ffffff')).toBe('#e6e6e6');
      // 20% white over #000000 -> #333333
      expect(compositeOverHex({ r: 255, g: 255, b: 255, a: 0.2 }, '#000000')).toBe('#333333');
    });

    it('prioritizes meta theme-color over page surface and cascades semi-transparent layers', () => {
      const fromMeta = extractCobrowserSampledSurface({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        metaColor: '#f8fafc',
        headerColor: '#0d1117',
        bodyColor: '#000000',
        htmlColor: '#000000',
      });
      expect(fromMeta).toEqual({ hex: '#f8fafc', source: 'theme-color' });

      const fromCascade = extractCobrowserSampledSurface({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        metaColor: '',
        headerColor: 'rgba(0, 0, 0, 0.08)',
        bodyColor: '#ffffff',
        htmlColor: 'transparent',
      });
      expect(fromCascade).toEqual({ hex: '#ebebeb', source: 'page-surface' });

      const allTransparent = extractCobrowserSampledSurface({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        metaColor: '',
        headerColor: 'rgba(0, 0, 0, 0)',
        bodyColor: 'transparent',
        htmlColor: 'transparent',
      });
      expect(allTransparent).toBeNull();

      const wrongType = extractCobrowserSampledSurface({
        type: 'other_message',
        metaColor: '#ffffff',
      });
      expect(wrongType).toBeNull();
    });
  });

  describe('App light/dark mode compatibility & WCAG AA contrast gate', () => {
    it('in App light mode: accepts clearly light webpage colors and rejects dark & mid-tone colors', () => {
      for (const lightHex of ['#ffffff', '#f8fafc', '#fef3c7', '#eff6ff']) {
        const res = resolveCompatibleTopChromeTheme(
          { hex: lightHex, source: 'page-surface' },
          { appIsDark: false, headerForegroundHex: '#1c1c1e' },
        );
        expect(res).not.toBeNull();
        expect(res?.hex).toBe(lightHex);
        expect(res?.isLight).toBe(true);
        expect(res?.statusBarStyle).toBe('dark');
        expect(relativeLuminance(res!.hex)).toBeGreaterThanOrEqual(COBROWSER_LIGHT_MODE_MIN_LUMINANCE);
        expect(contrastRatio(res!.hex, res!.foregroundColor)).toBeGreaterThanOrEqual(
          COBROWSER_MIN_HEADER_CONTRAST,
        );
      }

      // Dark websites must NOT tint light-mode App header
      for (const darkHex of ['#000000', '#0d1117', '#111827', '#1e293b']) {
        expect(
          resolveCompatibleTopChromeTheme(
            { hex: darkHex, source: 'theme-color' },
            { appIsDark: false, headerForegroundHex: '#1c1c1e' },
          ),
        ).toBeNull();
      }

      // Mid-tone / saturated ambiguous colors must fall back safely to App light background
      for (const midHex of ['#808080', '#6b7280', '#3b82f6', '#f97316', '#9ca3af']) {
        expect(
          resolveCompatibleTopChromeTheme(
            { hex: midHex, source: 'theme-color' },
            { appIsDark: false, headerForegroundHex: '#1c1c1e' },
          ),
        ).toBeNull();
      }
    });

    it('in App dark mode: symmetrically accepts clearly dark webpage colors and rejects light & mid-tone colors', () => {
      for (const darkHex of ['#000000', '#0d1117', '#111827', '#18181b', '#1e293b']) {
        const res = resolveCompatibleTopChromeTheme(
          { hex: darkHex, source: 'page-surface' },
          { appIsDark: true, headerForegroundHex: '#f5f5f7' },
        );
        expect(res).not.toBeNull();
        expect(res?.hex).toBe(darkHex);
        expect(res?.isLight).toBe(false);
        expect(res?.statusBarStyle).toBe('light');
        expect(relativeLuminance(res!.hex)).toBeLessThanOrEqual(COBROWSER_DARK_MODE_MAX_LUMINANCE);
        expect(contrastRatio(res!.hex, res!.foregroundColor)).toBeGreaterThanOrEqual(
          COBROWSER_MIN_HEADER_CONTRAST,
        );
      }

      // Light websites must NOT tint dark-mode App header
      for (const lightHex of ['#ffffff', '#f8fafc', '#fef3c7', '#e5e7eb']) {
        expect(
          resolveCompatibleTopChromeTheme(
            { hex: lightHex, source: 'theme-color' },
            { appIsDark: true, headerForegroundHex: '#f5f5f7' },
          ),
        ).toBeNull();
      }

      // Mid-tones fall back safely to App dark background
      for (const midHex of ['#808080', '#64748b', '#3b82f6', '#71717a']) {
        expect(
          resolveCompatibleTopChromeTheme(
            { hex: midHex, source: 'theme-color' },
            { appIsDark: true, headerForegroundHex: '#f5f5f7' },
          ),
        ).toBeNull();
      }
    });

    it('re-evaluates dynamically when App switches between light and dark mode on the same sampled surface', () => {
      const darkSurface = extractCobrowserSampledSurface({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        metaColor: '#0d1117',
      });
      expect(
        resolveCompatibleTopChromeTheme(darkSurface, { appIsDark: false, headerForegroundHex: '#1c1c1e' }),
      ).toBeNull();
      expect(
        resolveCompatibleTopChromeTheme(darkSurface, { appIsDark: true, headerForegroundHex: '#f5f5f7' }),
      ).toMatchObject({ hex: '#0d1117', statusBarStyle: 'light' });
    });

    it('enforces WCAG AA contrast against custom header foreground ink', () => {
      // #c0c0c0 has L ≈ 0.52 (passes luminance threshold), but contrast vs mid-gray ink #777777 is < 4.5
      expect(
        resolveCompatibleTopChromeTheme(
          { hex: '#c0c0c0', source: 'page-surface' },
          { appIsDark: false, headerForegroundHex: '#777777' },
        ),
      ).toBeNull();
    });

    it('composites semi-transparent header color first before applying compatibility gate', () => {
      // rgba(0, 0, 0, 0.08) over #ffffff -> #ebebeb -> light compatible in light mode
      const lightRes = resolveCobrowserPageTheme(
        {
          type: COBROWSER_THEME_MESSAGE_TYPE,
          headerColor: 'rgba(0, 0, 0, 0.08)',
          bodyColor: '#ffffff',
        },
        { appIsDark: false, headerForegroundHex: '#1c1c1e' },
      );
      expect(lightRes).toMatchObject({ hex: '#ebebeb', isLight: true, statusBarStyle: 'dark' });

      // rgba(0, 0, 0, 0.6) over #ffffff -> #666666 -> mid-tone -> rejected in both modes
      expect(
        resolveCobrowserPageTheme(
          {
            type: COBROWSER_THEME_MESSAGE_TYPE,
            headerColor: 'rgba(0, 0, 0, 0.6)',
            bodyColor: '#ffffff',
          },
          { appIsDark: false, headerForegroundHex: '#1c1c1e' },
        ),
      ).toBeNull();
      expect(
        resolveCobrowserPageTheme(
          {
            type: COBROWSER_THEME_MESSAGE_TYPE,
            headerColor: 'rgba(0, 0, 0, 0.6)',
            bodyColor: '#ffffff',
          },
          { appIsDark: true, headerForegroundHex: '#f5f5f7' },
        ),
      ).toBeNull();
    });
  });

  describe('COBROWSER_PAGE_THEME_PROBE_JS (simulated DOM execution)', () => {
    function createSimulatedDom(opts: {
      url: string;
      metas?: Array<{ content: string; media?: string }>;
      prefersDark?: boolean;
      topElement?: { tagName: string; bg: string; parent?: { tagName: string; bg: string } };
      bodyBg?: string;
      htmlBg?: string;
    }) {
      const posted: string[] = [];
      let observerInstances = 0;
      let observerCallback: (() => void) | null = null;
      const timers: Array<{ fn: () => void; ms: number }> = [];

      const htmlEl = { tagName: 'HTML', __bg: opts.htmlBg ?? 'rgba(0, 0, 0, 0)' };
      const bodyEl = {
        tagName: 'BODY',
        __bg: opts.bodyBg ?? 'rgb(255, 255, 255)',
        parentElement: htmlEl,
      };
      const topParent = opts.topElement?.parent
        ? { tagName: opts.topElement.parent.tagName, __bg: opts.topElement.parent.bg, parentElement: bodyEl }
        : bodyEl;
      const topEl = opts.topElement
        ? { tagName: opts.topElement.tagName, __bg: opts.topElement.bg, parentElement: topParent }
        : bodyEl;

      const metaNodes = (opts.metas ?? []).map((m) => ({
        getAttribute: (name: string) => (name === 'content' ? m.content : name === 'media' ? m.media ?? '' : ''),
      }));

      const documentObj: Record<string, unknown> = {
        head: {},
        body: bodyEl,
        documentElement: htmlEl,
        cookie: 'SECRET_SESSION_COOKIE=do-not-leak',
        title: 'Secret Page Title',
        querySelectorAll: (selector: string) => (selector.includes('theme-color') ? metaNodes : []),
        elementFromPoint: () => topEl,
      };

      const windowObj: Record<string, unknown> = {
        innerWidth: 390,
        location: { href: opts.url },
        ReactNativeWebView: {
          postMessage: (msg: string) => posted.push(msg),
        },
        getComputedStyle: (el: { __bg?: string }) => ({
          backgroundColor: el?.__bg ?? 'rgba(0, 0, 0, 0)',
        }),
        matchMedia: (query: string) => ({
          matches: query.includes('dark') ? Boolean(opts.prefersDark) : !opts.prefersDark,
          addEventListener: jest.fn(),
        }),
      };

      class FakeMutationObserver {
        constructor(cb: () => void) {
          observerInstances += 1;
          observerCallback = cb;
        }
        observe() {}
        disconnect() {}
      }

      const sandbox: Record<string, unknown> = {
        window: windowObj,
        document: documentObj,
        MutationObserver: FakeMutationObserver,
        setTimeout: (fn: () => void, ms: number) => {
          timers.push({ fn, ms });
          return timers.length;
        },
        clearTimeout: () => {},
      };

      return {
        sandbox,
        posted,
        documentObj,
        windowObj,
        bodyEl,
        metaNodes,
        getObserverCount: () => observerInstances,
        triggerMutation: () => {
          observerCallback?.();
          while (timers.length > 0) {
            const next = timers.shift();
            next?.fn();
          }
        },
      };
    }

    it('reads matching media meta theme-color, skips IMG top elements, leaks no cookies/title, and is idempotent', () => {
      const env = createSimulatedDom({
        url: 'https://docs.example.com/guide',
        prefersDark: false,
        metas: [
          { content: '#0d1117', media: '(prefers-color-scheme: dark)' },
          { content: '#f8fafc', media: '(prefers-color-scheme: light)' },
        ],
        topElement: {
          tagName: 'IMG',
          bg: 'rgb(255, 0, 0)',
          parent: { tagName: 'HEADER', bg: 'rgb(241, 245, 249)' },
        },
        bodyBg: 'rgb(255, 255, 255)',
      });

      const windowKeysBefore = Object.keys(env.windowObj);
      const docKeysBefore = Object.keys(env.documentObj);

      vm.runInNewContext(COBROWSER_PAGE_THEME_PROBE_JS, env.sandbox);
      expect(env.posted).toHaveLength(1);
      const payload = JSON.parse(env.posted[0]);
      expect(payload).toEqual({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        url: 'https://docs.example.com/guide',
        metaColor: '#f8fafc',
        headerColor: 'rgb(241, 245, 249)',
        bodyColor: 'rgb(255, 255, 255)',
        htmlColor: 'rgba(0, 0, 0, 0)',
        colorScheme: 'light',
      });
      expect(env.posted[0]).not.toContain('SECRET_SESSION_COOKIE');
      expect(env.posted[0]).not.toContain('Secret Page Title');
      // Zero enumerable global / document pollution
      expect(Object.keys(env.windowObj)).toEqual(windowKeysBefore);
      expect(Object.keys(env.documentObj)).toEqual(docKeysBefore);
      expect(env.getObserverCount()).toBe(1);

      // Re-injecting on the same document (e.g. onLoadEnd) must NOT register a duplicate observer
      vm.runInNewContext(COBROWSER_PAGE_THEME_PROBE_JS, env.sandbox);
      expect(env.getObserverCount()).toBe(1);

      // Dynamic DOM theme update triggers debounced re-report
      env.bodyEl.__bg = 'rgb(254, 243, 199)';
      env.triggerMutation();
      expect(env.posted).toHaveLength(2);
      expect(JSON.parse(env.posted[1]).bodyColor).toBe('rgb(254, 243, 199)');
    });
  });
});
