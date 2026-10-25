/**
 * visual 沙箱 HTML 组装 + SVG 宽高比解析。
 *
 * 两条线各有一个必须钉死的点：
 *   · 宽高比解析决定块高。解析必须在**挂载前**就给出确定值，且解不出时必须返回 null
 *     让调用方出占位——猜一个默认比例就等于挂载后高度突变（文档正文最怕这个）。
 *   · 沙箱 HTML 是对话图卡与文档正文共用的那一份。对话那条的产物必须与重构前**逐字相同**，
 *     文档那条必须真的没有脚本（零 JS 不是口号，是 CSP + 无 <script> 两处同时成立）。
 */
import {
  buildVisualSandboxHtml,
  parseSvgAspect,
  visualSandboxCsp,
} from '../src/utils/visualSandbox';

describe('parseSvgAspect', () => {
  it('从 viewBox 取后两位', () => {
    expect(parseSvgAspect('<svg viewBox="0 0 680 400"></svg>')).toBeCloseTo(1.7, 10);
  });

  it('viewBox 允许逗号分隔与多余空白', () => {
    expect(parseSvgAspect('<svg viewBox="0,0,680,400"/>')).toBeCloseTo(1.7, 10);
    expect(parseSvgAspect('<svg viewBox="  0 0   200 100 "/>')).toBeCloseTo(2, 10);
  });

  it('width/height 同单位时优先用它们（单位可约掉）', () => {
    expect(parseSvgAspect('<svg width="200" height="100" viewBox="0 0 10 10"/>')).toBeCloseTo(2, 10);
    expect(parseSvgAspect('<svg width="200px" height="100px"/>')).toBeCloseTo(2, 10);
    expect(parseSvgAspect('<svg width="10cm" height="5cm"/>')).toBeCloseTo(2, 10);
  });

  it('百分比或单位不一致时回落 viewBox（不做错误的跨单位相除）', () => {
    expect(parseSvgAspect('<svg width="100%" height="100%" viewBox="0 0 300 100"/>')).toBeCloseTo(3, 10);
    expect(parseSvgAspect('<svg width="10cm" height="50px" viewBox="0 0 300 100"/>')).toBeCloseTo(3, 10);
  });

  it('属性值里出现 ">" 也不会把根标签截断', () => {
    const svg = '<svg aria-label="a > b" viewBox="0 0 400 200"><rect/></svg>';
    expect(parseSvgAspect(svg)).toBeCloseTo(2, 10);
  });

  it('注释里的假根标签不干扰', () => {
    const svg = '<!-- <svg viewBox="0 0 1 100"/> --><svg viewBox="0 0 400 200"/>';
    expect(parseSvgAspect(svg)).toBeCloseTo(2, 10);
  });

  it('单引号属性、换行、XML 声明都能处理', () => {
    const svg = `<?xml version="1.0"?>\n<svg\n  xmlns='http://www.w3.org/2000/svg'\n  viewBox='0 0 600 300'\n>\n</svg>`;
    expect(parseSvgAspect(svg)).toBeCloseTo(2, 10);
  });

  it('解析不出就返回 null —— 调用方据此出占位，绝不猜默认比例', () => {
    expect(parseSvgAspect('<svg><rect/></svg>')).toBeNull();      // 既无 w/h 也无 viewBox
    expect(parseSvgAspect('<div>not svg</div>')).toBeNull();
    expect(parseSvgAspect('')).toBeNull();
    expect(parseSvgAspect('   ')).toBeNull();
    // @ts-expect-error 运行期可能拿到非字符串
    expect(parseSvgAspect(null)).toBeNull();
  });

  it('零 / 负 / 畸形尺寸返回 null，不返回 Infinity 或 NaN', () => {
    expect(parseSvgAspect('<svg viewBox="0 0 0 100"/>')).toBeNull();
    expect(parseSvgAspect('<svg viewBox="0 0 100 0"/>')).toBeNull();
    expect(parseSvgAspect('<svg viewBox="0 0 -100 50"/>')).toBeNull();
    expect(parseSvgAspect('<svg viewBox="0 0 abc def"/>')).toBeNull();
    expect(parseSvgAspect('<svg viewBox="0 0 100"/>')).toBeNull();  // 少一位
  });

  it('荒唐的比例按解析失败处理（宁可不画，也不把图拉变形或长到几万 px）', () => {
    expect(parseSvgAspect('<svg viewBox="0 0 1 10000"/>')).toBeNull();
    expect(parseSvgAspect('<svg viewBox="0 0 10000 1"/>')).toBeNull();
  });
});

describe('visualSandboxCsp', () => {
  it('含脚本那一串与 Web/Desktop 逐字一致', () => {
    expect(visualSandboxCsp(true)).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "img-src data:; font-src data:; base-uri 'none'; form-action 'none'",
    );
  });

  it('零 JS 版本不含 script-src（脚本回落 default-src none 即被禁）', () => {
    const csp = visualSandboxCsp(false);
    expect(csp).not.toContain('script-src');
    expect(csp).toContain("default-src 'none'");
  });

  it('两种都不给任何网络出口（connect/media 回落 default-src none）', () => {
    for (const csp of [visualSandboxCsp(true), visualSandboxCsp(false)]) {
      expect(csp).not.toContain('connect-src');
      expect(csp).not.toContain('media-src');
      expect(csp).toContain('img-src data:');
      expect(csp).toContain('font-src data:');
      expect(csp).not.toContain('http');
    }
  });
});

describe('buildVisualSandboxHtml', () => {
  /** 重构前 VisualWidgetCard.buildHtml('svg', '<svg/>', 'light') 的产物，逐字写死。
   *  对话图卡的沙箱行为不许因为这次抽取共享模块而发生任何变化。 */
  const LEGACY_CHAT_HTML =
    '<!doctype html><html data-theme="light" style="color-scheme:light"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; ' +
    'style-src \'unsafe-inline\'; img-src data:; font-src data:; base-uri \'none\'; form-action \'none\'">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>html,body{margin:0;padding:0;background:transparent;' +
    "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Helvetica Neue',sans-serif;}" +
    'html{scrollbar-width:none;-ms-overflow-style:none;}' +
    'html::-webkit-scrollbar,body::-webkit-scrollbar{display:none;width:0;height:0;}' +
    '.flops-vw-svg-wrap{display:flex;justify-content:center;}' +
    '.flops-vw-svg-wrap>svg{max-width:100%;height:auto;display:block;}</style>' +
    '<script>S</script>' +
    '</head><body><div class="flops-vw-svg-wrap"><svg/></div></body></html>';

  it('对话形态（带 theme + shim）与重构前逐字一致', () => {
    expect(
      buildVisualSandboxHtml({ mode: 'svg', code: '<svg/>', theme: 'light', shim: 'S' }),
    ).toBe(LEGACY_CHAT_HTML);
  });

  it('文档形态（不带 shim）真的零 JS', () => {
    const html = buildVisualSandboxHtml({ mode: 'svg', code: '<svg viewBox="0 0 2 1"/>' });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('script-src');
    expect(html).toContain('<div class="flops-vw-svg-wrap">');
  });

  it('文档形态不写 theme —— 切深浅色不改变 html，于是不会触发整页 WebView 重载', () => {
    const a = buildVisualSandboxHtml({ mode: 'svg', code: '<svg/>' });
    const b = buildVisualSandboxHtml({ mode: 'svg', code: '<svg/>' });
    expect(a).toBe(b);
    expect(a).not.toContain('data-theme');
    expect(a).not.toContain('color-scheme');
  });

  it('html 模式不套 svg 居中包裹层（作者自管排版）', () => {
    const html = buildVisualSandboxHtml({ mode: 'html', code: '<p>hi</p>' });
    expect(html).not.toContain('flops-vw-svg-wrap">');
    expect(html).toContain('<body><p>hi</p></body>');
  });

  it('内嵌形态不带 zoomable/fit 时产物不变（新增选项不许污染既有两条链路）', () => {
    const inline = buildVisualSandboxHtml({ mode: 'svg', code: '<svg/>' });
    expect(inline).toContain('content="width=device-width, initial-scale=1"');
    expect(inline).not.toContain('user-scalable');
    expect(inline).not.toContain('-webkit-touch-callout');
    expect(inline).not.toContain('min-height:100%');
  });
});

describe('buildVisualSandboxHtml —— 全屏预览形态（zoomable + fit:screen）', () => {
  const full = () =>
    buildVisualSandboxHtml({
      mode: 'svg',
      code: '<svg viewBox="0 0 2 1"/>',
      zoomable: true,
      fit: 'screen',
    });

  it('放开页面自身缩放：这是"放大不糊"的来源（浏览器按新比例重绘矢量，而非拉大位图）', () => {
    const html = full();
    expect(html).toContain('user-scalable=yes');
    expect(html).toContain('maximum-scale=6');
    expect(html).toContain('minimum-scale=1');
  });

  it.each(['svg', 'html'])('%s 全屏只禁用双击，不新增脚本、不禁用双指缩放', mode => {
    const html = buildVisualSandboxHtml({ mode, code: '<div/>', zoomable: true, fit: 'screen' });
    expect(html).toContain('html,body{touch-action:manipulation;}');
    expect(html).toContain('user-scalable=yes');
    expect(html).toContain('maximum-scale=6');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('touch-action:none');
    expect(buildVisualSandboxHtml({ mode, code: '<div/>' })).not.toContain('touch-action:');
  });

  it('关掉系统长按 callout 与选中 —— 全屏里的长按归我们的操作面板', () => {
    const html = full();
    expect(html).toContain('-webkit-touch-callout:none');
    expect(html).toContain('user-select:none');
  });

  it('fit:screen 限高并垂直居中（缩放为 1 时不产生可滚动区域，下滑关闭才判得稳）', () => {
    const html = full();
    expect(html).toContain('html,body{height:100%;}');
    expect(html).toContain('min-height:100%');
    expect(html).toContain('max-height:100%');
  });

  it('全屏 svg 仍是零 JS（不插 script，CSP 也不含 script-src）', () => {
    const html = full();
    expect(html).not.toContain('<script');
    expect(html).not.toContain('script-src');
  });

  it('全屏仍然是实时渲染源码 —— 源码原样进 body，没有被换成图片', () => {
    const html = buildVisualSandboxHtml({
      mode: 'svg',
      code: '<svg viewBox="0 0 2 1"><rect id="mark"/></svg>',
      zoomable: true,
      fit: 'screen',
    });
    expect(html).toContain('<rect id="mark"/>');
    expect(html).not.toContain('<img');
  });

  it('html 模式全屏带 shim 时 CSP 相应放开 script-src（与内嵌卡片同口径）', () => {
    const html = buildVisualSandboxHtml({
      mode: 'html',
      code: '<p>x</p>',
      zoomable: true,
      fit: 'screen',
      shim: 'S',
    });
    expect(html).toContain("script-src 'unsafe-inline'");
    expect(html).toContain('<script>S</script>');
  });
});
