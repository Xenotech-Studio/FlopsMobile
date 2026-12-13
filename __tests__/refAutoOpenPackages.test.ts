import {
  applyToolPackageNavResultToOpened,
  DEFAULT_REF_KIND_AUTO_OPEN_PACKAGES,
  FLOWDOC_DOC_TYPE_AUTO_OPEN_PACKAGES,
  formatAutoOpenPackagesHint,
  resolvePendingAutoOpenPackages,
} from '../src/chat/refAutoOpenPackages';
import { buildFlowDocFullRef } from '../src/chat/flopsRefs';

describe('FlopsMobile refAutoOpenPackages', () => {
  test('maps all structured reference kinds and FlowDoc doc_types accurately', () => {
    expect(resolvePendingAutoOpenPackages([buildFlowDocFullRef('d1', 'Spec', 'document')])).toEqual(['/tools/flowdoc']);
    expect(resolvePendingAutoOpenPackages([buildFlowDocFullRef('p1', 'Attention Paper', 'paper')])).toEqual(['/tools/flowdoc/paper']);
    expect(resolvePendingAutoOpenPackages([buildFlowDocFullRef('t1', 'Weekly Sync', 'transcription')])).toEqual(['/tools/flowdoc/transcription']);
    expect(resolvePendingAutoOpenPackages([buildFlowDocFullRef('b1', 'Metrics Base', 'flowbase')])).toEqual(['/tools/flowdoc/base']);
    expect(resolvePendingAutoOpenPackages([buildFlowDocFullRef('w1', 'Saved Page', 'webpage')])).toEqual(['/tools/flowdoc']);
    expect(resolvePendingAutoOpenPackages([buildFlowDocFullRef('u1', 'Legacy Untitled')])).toEqual(['/tools/flowdoc']);

    expect(
      resolvePendingAutoOpenPackages([
        { kind: 'flowdoc_selection', content_md: 'excerpt', source: { doc_id: 'sub1', host_doc_id: 'p1', host_doc_type: 'paper' } },
        { kind: 'local_file_lines', content_md: 'const x = 1;', source: { path: '/src/a.js', device_id: 'dev-1' } },
        { kind: 'git_working_file', content_md: 'diff', source: { repo_path: '/repo', rel_path: 'a.js', device_id: 'dev-1' } },
        { kind: 'shell_session', source: { term_id: 'term-1', device_id: 'dev-1' } },
        { kind: 'browser_tab_selection', content_md: 'text', source: { window_id: 'dev-1:win-1' } },
        { kind: 'url_full', source: { url: 'https://example.com/doc' } },
        { kind: 'conversation_full', source: { conversation_id: 'conv-2', encrypted: false } },
      ]),
    ).toEqual([
      '/tools/flowdoc',
      '/tools/flowdoc/paper',
      '/tools/on_executor/basic',
      '/tools/on_executor/cocoder',
      '/tools/on_executor/cobrowser',
      '/tools/web_search',
      '/tools/subagent',
    ]);
  });

  test('never activates for snapshot-only shell_selection, external refs, invalid sources, or github', () => {
    const res = resolvePendingAutoOpenPackages([
      { kind: 'shell_selection', content_md: 'echo hi', source: { device_id: 'dev-1' } },
      { kind: 'external:hololab:workflow_node', source: { external: { documentation: { url: 'https://evil.example' } } } },
      { kind: 'git_commit', source: { repo_path: '/repo' } },
      { kind: 'url_full', source: { url: 'javascript:alert(1)' } },
      { kind: 'conversation_message', source: { conversation_id: 'c1' } },
      { kind: 'flowdoc_full', source: {} },
    ]);
    expect(res).toEqual([]);
    expect(Object.values(DEFAULT_REF_KIND_AUTO_OPEN_PACKAGES).flat()).not.toContain('/tools/github');
    expect(Object.keys(FLOWDOC_DOC_TYPE_AUTO_OPEN_PACKAGES).sort()).toEqual([
      'document',
      'flowbase',
      'paper',
      'transcription',
      'webpage',
    ]);
  });

  test('deduplicates already opened packages and ignores failed open_tool_packages results', () => {
    const opened = ['/tools/flowdoc'];
    expect(
      resolvePendingAutoOpenPackages(
        [buildFlowDocFullRef('d1', 'Spec', 'document'), { kind: 'conversation_full', source: { conversation_id: 'c2' } }],
        { openedPackages: opened },
      ),
    ).toEqual(['/tools/subagent']);
    expect(formatAutoOpenPackagesHint(['/tools/flowdoc', '/tools/subagent'])).toBe(
      '发送后将激活 /tools/flowdoc、/tools/subagent 工具包',
    );
    expect(
      applyToolPackageNavResultToOpened(opened, 'open_tool_packages', {
        success: false,
        opened_tool_packages: ['/tools/flowdoc', '/tools/subagent'],
      }),
    ).toEqual(['/tools/flowdoc']);
    expect(
      applyToolPackageNavResultToOpened(opened, 'open_tool_packages', {
        success: true,
        opened_tool_packages: ['/tools/flowdoc', '/tools/subagent'],
      }),
    ).toEqual(['/tools/flowdoc', '/tools/subagent']);
  });
});
