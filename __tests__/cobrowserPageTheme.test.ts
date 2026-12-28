import vm from 'vm';
import {
  COBROWSER_DARK_MODE_MAX_LUMINANCE,
  COBROWSER_LIGHT_MODE_MIN_LUMINANCE,
  COBROWSER_MIN_HEADER_CONTRAST,
  COBROWSER_THEME_MESSAGE_TYPE,
  buildCobrowserAndroidBottomSpacerJs,
  buildCobrowserThemeProbeJs,
  compositeOverHex,
  contrastRatio,
  doesThemeMessageMatchDocument,
  extractCobrowserPageCanvasSurface,
  extractCobrowserSampledSurface,
  extractHttpOriginAndPath,
  parseCssColor,
  parseStrictCobrowserThemeMessage,
  relativeLuminance,
  resolveCobrowserPageCanvasBg,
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

  describe('strict message schema & document/frame binding', () => {
    const validBinding = {
      docEpoch: 2,
      token: 'd2_abc123',
      expectedOrigin: 'https://docs.example.com',
      expectedPath: '/guide',
      expectedFullUrl: 'https://docs.example.com/guide?tab=a',
      initialDocPath: '/guide',
      navigationPending: false,
    };

    function makeValidRaw(overrides: Record<string, unknown> = {}): string {
      return JSON.stringify({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: 'd2_abc123',
        isTopFrame: true,
        frameOrigin: 'https://docs.example.com',
        framePath: '/guide',
        metaColor: '#fef3c7',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
        ...overrides,
      });
    }

    it('rejects oversized, non-top-frame, extra-key, query-bearing, or invalid-origin payloads', () => {
      expect(parseStrictCobrowserThemeMessage(makeValidRaw())).not.toBeNull();
      expect(parseStrictCobrowserThemeMessage('x'.repeat(1025))).toBeNull();
      expect(parseStrictCobrowserThemeMessage('[]')).toBeNull();
      expect(parseStrictCobrowserThemeMessage(makeValidRaw({ isTopFrame: false }))).toBeNull();
      expect(parseStrictCobrowserThemeMessage(makeValidRaw({ extraEvilKey: '1' }))).toBeNull();
      expect(parseStrictCobrowserThemeMessage(makeValidRaw({ token: '' }))).toBeNull();
      expect(parseStrictCobrowserThemeMessage(makeValidRaw({ token: 'bad token!' }))).toBeNull();
      expect(
        parseStrictCobrowserThemeMessage(makeValidRaw({ frameOrigin: 'https://docs.example.com/path' })),
      ).toBeNull();
      expect(
        parseStrictCobrowserThemeMessage(makeValidRaw({ frameOrigin: 'javascript://evil' })),
      ).toBeNull();
      expect(
        parseStrictCobrowserThemeMessage(makeValidRaw({ framePath: '/guide?token=secret' })),
      ).toBeNull();
      expect(
        parseStrictCobrowserThemeMessage(makeValidRaw({ framePath: '/guide#frag' })),
      ).toBeNull();
      expect(
        parseStrictCobrowserThemeMessage(makeValidRaw({ metaColor: '#'.repeat(65) })),
      ).toBeNull();
      expect(
        parseStrictCobrowserThemeMessage(makeValidRaw({ colorScheme: 'auto' })),
      ).toBeNull();
    });

    it('enforces document generation token, navigationPending, and iOS/Android native frame URL rules', () => {
      const msg = parseStrictCobrowserThemeMessage(makeValidRaw())!;

      // iOS full frame URL match -> accept
      expect(doesThemeMessageMatchDocument(msg, validBinding, 'https://docs.example.com/guide?q=1')).toBe(true);
      // Android WEB_MESSAGE_LISTENER bare origin match -> accept
      expect(doesThemeMessageMatchDocument(msg, validBinding, 'https://docs.example.com')).toBe(true);

      // Navigation in progress (A -> B loading) -> reject
      expect(
        doesThemeMessageMatchDocument(msg, { ...validBinding, navigationPending: true }, 'https://docs.example.com/guide'),
      ).toBe(false);

      // Stale document token (late doc A / pre-reload / pre-SPA / forged without token) -> reject
      expect(
        doesThemeMessageMatchDocument(msg, { ...validBinding, token: 'd3_newtoken' }, 'https://docs.example.com/guide'),
      ).toBe(false);

      // Cross-origin iframe nativeEvent.url -> reject
      expect(
        doesThemeMessageMatchDocument(msg, validBinding, 'https://ads.other.com/widget'),
      ).toBe(false);

      // Same-origin iframe on iOS (different pathname) -> reject
      expect(
        doesThemeMessageMatchDocument(msg, validBinding, 'https://docs.example.com/embedded-iframe.html'),
      ).toBe(false);

      // Missing / non-http(s) nativeEvent.url -> reject
      expect(doesThemeMessageMatchDocument(msg, validBinding, '')).toBe(false);
      expect(doesThemeMessageMatchDocument(msg, validBinding, 'about:blank')).toBe(false);

      // SPA pushState on iOS: native frameInfo.request.URL stays at initialDocPath while framePath updated
      const spaBinding = {
        ...validBinding,
        docEpoch: 3,
        token: 'd3_spa',
        expectedPath: '/settings',
        initialDocPath: '/guide',
      };
      const spaMsg = parseStrictCobrowserThemeMessage(
        makeValidRaw({ token: 'd3_spa', framePath: '/settings' }),
      )!;
      expect(doesThemeMessageMatchDocument(spaMsg, spaBinding, 'https://docs.example.com/guide')).toBe(true);
      expect(doesThemeMessageMatchDocument(spaMsg, spaBinding, 'https://docs.example.com/settings')).toBe(true);
      expect(doesThemeMessageMatchDocument(spaMsg, spaBinding, 'https://docs.example.com/other-iframe')).toBe(false);
    });

    it('extractHttpOriginAndPath preserves full URL only for local comparison and rejects credentials or non-http(s)', () => {
      expect(extractHttpOriginAndPath('https://Docs.Example.com/a/b?tok=1#h')).toEqual({
        origin: 'https://docs.example.com',
        pathname: '/a/b',
        normalizedFullUrl: 'https://docs.example.com/a/b?tok=1#h',
        isBareOrigin: false,
      });
      expect(extractHttpOriginAndPath('https://docs.example.com')).toEqual({
        origin: 'https://docs.example.com',
        pathname: '/',
        normalizedFullUrl: 'https://docs.example.com/',
        isBareOrigin: true,
      });
      expect(extractHttpOriginAndPath('https://user:pass@docs.example.com/')).toBeNull();
      expect(extractHttpOriginAndPath('file:///etc/passwd')).toBeNull();
    });
  });

  describe('compositeOverHex & surface extraction', () => {
    it('composites semi-transparent colors over base canvas before judging', () => {
      expect(compositeOverHex({ r: 0, g: 0, b: 0, a: 0.5 }, '#ffffff')).toBe('#808080');
      expect(compositeOverHex({ r: 0, g: 0, b: 0, a: 0.1 }, '#ffffff')).toBe('#e6e6e6');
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

      for (const darkHex of ['#000000', '#0d1117', '#111827', '#1e293b']) {
        expect(
          resolveCompatibleTopChromeTheme(
            { hex: darkHex, source: 'theme-color' },
            { appIsDark: false, headerForegroundHex: '#1c1c1e' },
          ),
        ).toBeNull();
      }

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

      for (const lightHex of ['#ffffff', '#f8fafc', '#fef3c7', '#e5e7eb']) {
        expect(
          resolveCompatibleTopChromeTheme(
            { hex: lightHex, source: 'theme-color' },
            { appIsDark: true, headerForegroundHex: '#f5f5f7' },
          ),
        ).toBeNull();
      }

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
      expect(
        resolveCompatibleTopChromeTheme(
          { hex: '#c0c0c0', source: 'page-surface' },
          { appIsDark: false, headerForegroundHex: '#777777' },
        ),
      ).toBeNull();
    });

    it('composites semi-transparent header color first before applying compatibility gate', () => {
      const lightRes = resolveCobrowserPageTheme(
        {
          type: COBROWSER_THEME_MESSAGE_TYPE,
          headerColor: 'rgba(0, 0, 0, 0.08)',
          bodyColor: '#ffffff',
        },
        { appIsDark: false, headerForegroundHex: '#1c1c1e' },
      );
      expect(lightRes).toMatchObject({ hex: '#ebebeb', isLight: true, statusBarStyle: 'dark' });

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

  describe('buildCobrowserThemeProbeJs (simulated DOM execution)', () => {
    function createSimulatedDom(opts: {
      origin: string;
      pathname: string;
      search?: string;
      hash?: string;
      isIframe?: boolean;
      metas?: Array<{ content: string; media?: string }>;
      prefersDark?: boolean;
      topElement?: { tagName: string; bg: string; parent?: { tagName: string; bg: string } };
      bodyBg?: string;
      htmlBg?: string;
    }) {
      const posted: string[] = [];
      let observerInstances = 0;
      let observerCallback: (() => void) | null = null;
      const timers = new Map<number, () => void>();
      let nextTimerId = 1;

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

      const locationObj = {
        origin: opts.origin,
        pathname: opts.pathname,
        search: opts.search ?? '?session_token=SUPER_SECRET',
        hash: opts.hash ?? '#private-anchor',
        href: `${opts.origin}${opts.pathname}${opts.search ?? '?session_token=SUPER_SECRET'}${opts.hash ?? '#private-anchor'}`,
      };

      const windowObj: Record<string, unknown> = {
        innerWidth: 390,
        location: locationObj,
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
        addEventListener: jest.fn(),
      };
      windowObj.self = windowObj;
      windowObj.top = opts.isIframe ? { differentTop: true } : windowObj;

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
        setTimeout: (fn: () => void) => {
          const id = nextTimerId++;
          timers.set(id, fn);
          return id;
        },
        clearTimeout: (id: number) => {
          timers.delete(id);
        },
      };

      return {
        sandbox,
        posted,
        documentObj,
        windowObj,
        locationObj,
        bodyEl,
        getObserverCount: () => observerInstances,
        flushTimers: () => {
          const entries = Array.from(timers.entries());
          timers.clear();
          for (const [, fn] of entries) fn();
        },
        triggerMutation: () => {
          observerCallback?.();
        },
      };
    }

    it('binds probe token, leaks zero query/hash/cookies/title, skips IMG, and updates token on SPA without duplicating observers', () => {
      const env = createSimulatedDom({
        origin: 'https://docs.example.com',
        pathname: '/guide',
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

      vm.runInNewContext(buildCobrowserThemeProbeJs('d1_first'), env.sandbox);
      expect(env.posted).toHaveLength(1);
      const parsed = parseStrictCobrowserThemeMessage(env.posted[0]);
      expect(parsed).toEqual({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: 'd1_first',
        isTopFrame: true,
        frameOrigin: 'https://docs.example.com',
        framePath: '/guide',
        metaColor: '#f8fafc',
        headerColor: 'rgb(241, 245, 249)',
        bottomColor: 'rgb(241, 245, 249)',
        bodyColor: 'rgb(255, 255, 255)',
        htmlColor: 'rgba(0, 0, 0, 0)',
        bodyTextColor: '',
        colorScheme: 'light',
        viewportLocked: false,
      });
      // Zero sensitive data leakage
      expect(env.posted[0]).not.toContain('SECRET_SESSION_COOKIE');
      expect(env.posted[0]).not.toContain('Secret Page Title');
      expect(env.posted[0]).not.toContain('SUPER_SECRET');
      expect(env.posted[0]).not.toContain('private-anchor');
      expect(Object.keys(env.windowObj)).toEqual(windowKeysBefore);
      expect(Object.keys(env.documentObj)).toEqual(docKeysBefore);
      expect(env.getObserverCount()).toBe(1);

      // Schedule a mutation on old token, then switch SPA route (including same-pathname query-only change):
      // before host injects the new token, probe MUST stop posting under stale d1_first!
      env.locationObj.search = '?view=secret_next';
      env.locationObj.href = 'https://docs.example.com/guide?view=secret_next#private-anchor';
      env.bodyEl.__bg = 'rgb(254, 243, 199)';
      env.triggerMutation();
      env.flushTimers();
      expect(env.posted).toHaveLength(1);

      // Once host injects new token for the new query/route, probe refreshes boundHref and posts under d2_spa
      // while STILL leaking zero query/hash over the bridge!
      env.locationObj.pathname = '/spa-next';
      env.locationObj.href = 'https://docs.example.com/spa-next?view=secret_next#private-anchor';
      vm.runInNewContext(buildCobrowserThemeProbeJs('d2_spa'), env.sandbox);
      expect(env.getObserverCount()).toBe(1);
      expect(env.posted).toHaveLength(2);
      expect(env.posted[1]).not.toContain('secret_next');
      expect(env.posted[1]).not.toContain('private-anchor');
      expect(JSON.parse(env.posted[1])).toMatchObject({
        token: 'd2_spa',
        framePath: '/spa-next',
        bodyColor: 'rgb(254, 243, 199)',
      });
      env.flushTimers();
      for (const raw of env.posted.slice(1)) {
        expect(JSON.parse(raw).token).toBe('d2_spa');
      }
    });

    it('never runs or posts from inside an iframe (window.top !== window.self)', () => {
      const env = createSimulatedDom({
        origin: 'https://ads.example.com',
        pathname: '/banner',
        isIframe: true,
        metas: [{ content: '#ffffff' }],
      });
      vm.runInNewContext(buildCobrowserThemeProbeJs('d1_iframe'), env.sandbox);
      expect(env.posted).toHaveLength(0);
      expect(env.getObserverCount()).toBe(0);
    });
  });

  describe('extractCobrowserPageCanvasSurface & resolveCobrowserPageCanvasBg', () => {
    it('prioritizes body/html over meta theme-color, supports SPA bottomColor fallback, and handles transparent pages honestly', () => {
      // Colored navbar theme-color (#fef3c7) + white body (#ffffff): page canvas / bottom tail must stay #ffffff
      const withColoredTop = extractCobrowserPageCanvasSurface({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        metaColor: '#fef3c7',
        headerColor: '#fef3c7',
        bottomColor: '#ffffff',
        bodyColor: 'rgb(255, 255, 255)',
        htmlColor: 'rgba(0, 0, 0, 0)',
        bodyTextColor: 'rgb(17, 24, 39)',
        colorScheme: 'light',
      });
      expect(withColoredTop).toEqual({
        hex: '#ffffff',
        isTransparent: false,
        hasDarkBodyText: true,
      });

      // SPA where html & body are transparent, root wrapper at bottom sets dark surface #0d1117
      const spaDark = extractCobrowserPageCanvasSurface({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        metaColor: '#1d4ed8',
        headerColor: 'rgba(0, 0, 0, 0)',
        bottomColor: '#0d1117',
        bodyColor: 'rgba(0, 0, 0, 0)',
        htmlColor: 'rgba(0, 0, 0, 0)',
        bodyTextColor: 'rgb(243, 244, 246)',
        colorScheme: 'dark',
      });
      expect(spaDark).toEqual({
        hex: '#0d1117',
        isTransparent: false,
        hasDarkBodyText: false,
      });

      // Fully transparent bare HTML with default black text
      const bareTransparent = extractCobrowserPageCanvasSurface({
        type: COBROWSER_THEME_MESSAGE_TYPE,
        metaColor: '',
        headerColor: 'rgba(0, 0, 0, 0)',
        bottomColor: 'rgba(0, 0, 0, 0)',
        bodyColor: 'rgba(0, 0, 0, 0)',
        htmlColor: 'rgba(0, 0, 0, 0)',
        bodyTextColor: 'rgb(0, 0, 0)',
        colorScheme: 'light',
      });
      expect(bareTransparent).toEqual({
        hex: null,
        isTransparent: true,
        hasDarkBodyText: true,
      });

      // Loading / error / unknown ALWAYS follow drawerBackground (no color guessing or old-site flash)
      expect(
        resolveCobrowserPageCanvasBg(withColoredTop, {
          loading: true,
          drawerBackgroundHex: '#ededef',
          appIsDark: false,
        }),
      ).toBe('#ededef');
      expect(
        resolveCobrowserPageCanvasBg(spaDark, {
          loading: true,
          drawerBackgroundHex: '#070708',
          appIsDark: true,
        }),
      ).toBe('#070708');
      expect(
        resolveCobrowserPageCanvasBg(null, {
          loading: false,
          drawerBackgroundHex: '#ededef',
          appIsDark: false,
        }),
      ).toBe('#ededef');
      expect(
        resolveCobrowserPageCanvasBg(withColoredTop, {
          loading: false,
          hasError: true,
          drawerBackgroundHex: '#ededef',
          appIsDark: false,
        }),
      ).toBe('#ededef');

      // Loaded real page colors are respected in both Light and Dark app modes
      expect(
        resolveCobrowserPageCanvasBg(spaDark, {
          loading: false,
          drawerBackgroundHex: '#ededef',
          appIsDark: false,
        }),
      ).toBe('#0d1117');
      expect(
        resolveCobrowserPageCanvasBg(withColoredTop, {
          loading: false,
          drawerBackgroundHex: '#070708',
          appIsDark: true,
        }),
      ).toBe('#ffffff');

      // Transparent bare HTML: light app uses seamless drawerBackground; dark app protects dark text with #ffffff
      expect(
        resolveCobrowserPageCanvasBg(bareTransparent, {
          loading: false,
          drawerBackgroundHex: '#ededef',
          appIsDark: false,
        }),
      ).toBe('#ededef');
      expect(
        resolveCobrowserPageCanvasBg(bareTransparent, {
          loading: false,
          drawerBackgroundHex: '#070708',
          appIsDark: true,
        }),
      ).toBe('#ffffff');
      expect(
        resolveCobrowserPageCanvasBg(
          { hex: null, isTransparent: true, hasDarkBodyText: false },
          { loading: false, drawerBackgroundHex: '#070708', appIsDark: true },
        ),
      ).toBe('#070708');
    });
  });

  describe('strict-CSP & position:fixed/sticky bottom bar HTML sampling', () => {
    it('never mutates DOM or inserts <style> (CSP style-src none safe) and skips position:fixed/sticky bars when sampling bottomColor', () => {
      const posted: string[] = [];
      const createElementSpy = jest.fn(() => {
        throw new Error('CSP violation: must not create <style> or mutate third-party DOM');
      });
      const mainContainer = {
        tagName: 'MAIN',
        __bg: 'rgb(248, 250, 252)',
        __pos: 'static',
        parentElement: null as unknown,
      };
      const fixedCtaBar = {
        tagName: 'DIV',
        __bg: 'rgb(15, 23, 42)', // dark fixed bottom CTA button bar
        __pos: 'fixed',
        parentElement: mainContainer,
      };
      const docEl = { tagName: 'HTML', __bg: 'rgba(0, 0, 0, 0)', __pos: 'static' };
      const bodyEl = {
        tagName: 'BODY',
        __bg: 'rgba(0, 0, 0, 0)',
        __color: 'rgb(17, 24, 39)',
        __pos: 'static',
      };
      mainContainer.parentElement = docEl;

      const win: Record<string, unknown> = {
        innerWidth: 390,
        innerHeight: 600,
        location: {
          origin: 'https://bank.example.com',
          pathname: '/checkout',
          href: 'https://bank.example.com/checkout',
        },
        ReactNativeWebView: { postMessage: (d: string) => posted.push(d) },
        getComputedStyle: (el: { __bg?: string; __pos?: string; __color?: string }) => ({
          backgroundColor: el?.__bg ?? 'rgba(0, 0, 0, 0)',
          position: el?.__pos ?? 'static',
          color: el?.__color ?? 'rgb(17, 24, 39)',
        }),
        matchMedia: () => ({ matches: false }),
        addEventListener: jest.fn(),
      };
      win.self = win;
      win.top = win;
      const sandbox = {
        window: win,
        document: {
          head: null,
          body: bodyEl,
          documentElement: docEl,
          querySelectorAll: () => [],
          elementFromPoint: (_x: number, y: number) => (y > 500 ? fixedCtaBar : mainContainer),
          createElement: createElementSpy,
        },
        setTimeout: () => 1,
        clearTimeout: () => undefined,
      };

      vm.runInNewContext(buildCobrowserThemeProbeJs('d1_csp_fixed'), sandbox);
      expect(createElementSpy).not.toHaveBeenCalled();
      expect(posted).toHaveLength(1);
      const parsed = parseStrictCobrowserThemeMessage(posted[0]);
      expect(parsed?.bottomColor).toBe('rgb(248, 250, 252)');
      // Must skip dark position:fixed CTA bar and pick actual page <main> background
      expect(extractCobrowserPageCanvasSurface(parsed)).toEqual({
        hex: '#f8fafc',
        isTransparent: false,
        hasDarkBodyText: true,
      });
    });

    it('detects viewportLocked cleanly for 100% overflow:hidden app shells without false positives on document-scroll pages or modals', () => {
      const runProbeWithLayout = (cfg: {
        innerHeight: number;
        scrollY?: number;
        htmlScrollHeight: number;
        bodyScrollHeight: number;
        htmlOverflowY?: string;
        bodyOverflowY?: string;
        rootChild?: {
          rectHeight: number;
          overflowY: string;
          clientHeight: number;
          scrollHeight: number;
          innerScroller?: { overflowY: string; clientHeight: number; scrollHeight: number };
        };
      }) => {
        const posted: string[] = [];
        const innerNodes = cfg.rootChild?.innerScroller
          ? [
              {
                __ov: cfg.rootChild.innerScroller.overflowY,
                clientHeight: cfg.rootChild.innerScroller.clientHeight,
                scrollHeight: cfg.rootChild.innerScroller.scrollHeight,
              },
            ]
          : [];
        const rootEl = cfg.rootChild
          ? {
              tagName: 'DIV',
              __bg: 'rgb(255, 255, 255)',
              __ov: cfg.rootChild.overflowY,
              clientHeight: cfg.rootChild.clientHeight,
              scrollHeight: cfg.rootChild.scrollHeight,
              getBoundingClientRect: () => ({ height: cfg.rootChild!.rectHeight }),
              querySelectorAll: () => innerNodes,
            }
          : null;
        const htmlEl = {
          tagName: 'HTML',
          __bg: 'rgb(255, 255, 255)',
          __ov: cfg.htmlOverflowY ?? 'visible',
          scrollHeight: cfg.htmlScrollHeight,
        };
        const bodyEl = {
          tagName: 'BODY',
          __bg: 'rgb(255, 255, 255)',
          __ov: cfg.bodyOverflowY ?? 'visible',
          scrollHeight: cfg.bodyScrollHeight,
          children: rootEl ? [rootEl] : [],
          parentElement: htmlEl,
        };
        const win: Record<string, unknown> = {
          innerWidth: 390,
          innerHeight: cfg.innerHeight,
          scrollY: cfg.scrollY ?? 0,
          location: {
            origin: 'https://app.example.com',
            pathname: '/',
            href: 'https://app.example.com/',
          },
          ReactNativeWebView: { postMessage: (m: string) => posted.push(m) },
          getComputedStyle: (el: { __bg?: string; __ov?: string }) => ({
            backgroundColor: el?.__bg ?? 'rgba(0, 0, 0, 0)',
            color: 'rgb(17, 24, 39)',
            overflowY: el?.__ov ?? 'visible',
            position: 'static',
          }),
          matchMedia: () => ({ matches: false, addEventListener: jest.fn() }),
          addEventListener: jest.fn(),
        };
        win.self = win;
        win.top = win;
        const sandbox = {
          window: win,
          document: {
            head: {},
            body: bodyEl,
            documentElement: htmlEl,
            querySelectorAll: () => [],
            elementFromPoint: () => bodyEl,
          },
          setTimeout: () => 1,
          clearTimeout: () => {},
        };
        vm.runInNewContext(buildCobrowserThemeProbeJs('d1_layout'), sandbox);
        return parseStrictCobrowserThemeMessage(posted[0]);
      };

      // 1) Apple.com-like document-scrolling page -> viewportLocked = false
      expect(
        runProbeWithLayout({
          innerHeight: 598,
          htmlScrollHeight: 5490,
          bodyScrollHeight: 5490,
          bodyOverflowY: 'visible',
        })?.viewportLocked,
      ).toBe(false);

      // 2) Document-scrolling page with modal temporarily setting body overflow:hidden -> still false!
      expect(
        runProbeWithLayout({
          innerHeight: 598,
          htmlScrollHeight: 5490,
          bodyScrollHeight: 5490,
          bodyOverflowY: 'hidden',
        })?.viewportLocked,
      ).toBe(false);

      // 3) Flops Web-like app shell (body overflow:hidden, scrollHeight === innerHeight) -> true!
      expect(
        runProbeWithLayout({
          innerHeight: 598,
          htmlScrollHeight: 598,
          bodyScrollHeight: 598,
          bodyOverflowY: 'hidden',
        })?.viewportLocked,
      ).toBe(true);

      // 4) SPA where only #root locks viewport and contains internal scroll container -> true!
      expect(
        runProbeWithLayout({
          innerHeight: 598,
          htmlScrollHeight: 598,
          bodyScrollHeight: 598,
          bodyOverflowY: 'visible',
          rootChild: {
            rectHeight: 598,
            overflowY: 'hidden',
            clientHeight: 598,
            scrollHeight: 598,
            innerScroller: { overflowY: 'auto', clientHeight: 480, scrollHeight: 1600 },
          },
        })?.viewportLocked,
      ).toBe(true);

      // 5) Short static normal page (overflow: visible, no internal scroller) -> false!
      expect(
        runProbeWithLayout({
          innerHeight: 598,
          htmlScrollHeight: 320,
          bodyScrollHeight: 320,
          bodyOverflowY: 'visible',
        })?.viewportLocked,
      ).toBe(false);

      // 6) Strict message parser rejects non-boolean viewportLocked
      expect(
        parseStrictCobrowserThemeMessage(
          JSON.stringify({
            type: COBROWSER_THEME_MESSAGE_TYPE,
            token: 'd1_bad',
            isTopFrame: true,
            frameOrigin: 'https://app.example.com',
            framePath: '/',
            viewportLocked: 'yes',
          }),
        ),
      ).toBeNull();
    });
  });

  describe('buildCobrowserAndroidBottomSpacerJs', () => {
    it('idempotently creates, updates, and removes top-frame tail spacer style without throwing on CSP or running in iframes', () => {
      const styleNodes = new Map<string, { id: string; textContent: string; parentNode: unknown }>();
      const headNode = {
        appendChild: (node: { id: string; textContent: string; parentNode: unknown }) => {
          node.parentNode = headNode;
          styleNodes.set(node.id, node);
        },
        removeChild: (node: { id: string }) => {
          styleNodes.delete(node.id);
        },
      };
      const win: Record<string, unknown> = {};
      win.self = win;
      win.top = win;
      const sandbox = {
        window: win,
        document: {
          head: headNode,
          documentElement: headNode,
          getElementById: (id: string) => styleNodes.get(id) ?? null,
          createElement: () => ({ id: '', textContent: '', parentNode: null }),
        },
      };

      vm.runInNewContext(buildCobrowserAndroidBottomSpacerJs(288), sandbox);
      expect(styleNodes.size).toBe(1);
      expect(styleNodes.get('__flops_cb_tail_spacer')?.textContent).toContain('height:288px');
      expect(styleNodes.get('__flops_cb_tail_spacer')?.textContent).toContain('pointer-events:none');

      vm.runInNewContext(buildCobrowserAndroidBottomSpacerJs(526), sandbox);
      expect(styleNodes.size).toBe(1);
      expect(styleNodes.get('__flops_cb_tail_spacer')?.textContent).toContain('height:526px');

      vm.runInNewContext(buildCobrowserAndroidBottomSpacerJs(0), sandbox);
      expect(styleNodes.size).toBe(0);

      // Never throws even if strict CSP / hostile DOM rejects createElement
      const strictSandbox = {
        window: win,
        document: {
          head: headNode,
          documentElement: headNode,
          getElementById: () => null,
          createElement: () => {
            throw new Error('CSP blocked');
          },
        },
      };
      expect(() => vm.runInNewContext(buildCobrowserAndroidBottomSpacerJs(288), strictSandbox)).not.toThrow();

      // Never runs inside iframe
      win.top = {};
      vm.runInNewContext(buildCobrowserAndroidBottomSpacerJs(300), sandbox);
      expect(styleNodes.size).toBe(0);
    });
  });
});
