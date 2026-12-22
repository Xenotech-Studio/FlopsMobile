import {
  FLOPS_DRAFTS_SECTION_TITLE,
  partitionMobileDocsDrafts,
} from '../src/screens/docs/flopsDraftSectionModel';
import type { FlowDocTreeItem } from '../src/api';

describe('partitionMobileDocsDrafts', () => {
  it('separates pure /tmp draft root and session-drafts-* out of main tree into conversation groups', () => {
    expect(FLOPS_DRAFTS_SECTION_TITLE).toBe('Flops草稿区');
    const items: FlowDocTreeItem[] = [
      { id: 'root', name: 'Root', type: 'folder', parentId: null, level: 0, children: ['f1', 'tmp'] },
      { id: 'f1', name: '正式笔记', type: 'document', parentId: 'root', level: 1 },
      {
        id: 'tmp',
        name: 'tmp',
        type: 'folder',
        parentId: 'root',
        level: 1,
        children: ['sf1', 'sf2'],
        meta: { systemRole: 'session_drafts_root', _draftSection: { role: 'root', hasLegacyFormalChildren: false } },
      },
      {
        id: 'sf1',
        name: 'session-drafts-conv_m1',
        type: 'folder',
        parentId: 'tmp',
        level: 2,
        children: ['d1'],
        createdAt: 10,
        meta: {
          systemRole: 'session_draft_area',
          sessionId: 'conv_m1',
          _draftSection: { role: 'session', sessionId: 'conv_m1', conversationTitle: '移动端方案' },
        },
      },
      { id: 'd1', name: '草稿一', type: 'document', parentId: 'sf1', level: 3, createdAt: 12 },
      {
        id: 'sf2',
        name: 'session-drafts-conv_m2',
        type: 'folder',
        parentId: 'tmp',
        level: 2,
        children: [],
        createdAt: 20,
      },
    ];

    const res = partitionMobileDocsDrafts(items);
    expect(res.mainItems.map((i) => i.id)).toEqual(['root', 'f1']);
    expect(res.totalItems).toBe(1);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].sessionId).toBe('conv_m1');
    expect(res.groups[0].label).toBe('移动端方案');
    expect(res.groups[0].items.map((i) => ({ id: i.id, level: i.level }))).toEqual([
      { id: 'd1', level: 1 },
    ]);
  });

  it('keeps legacy /tmp with formal docs in main tree while separating session-drafts-*', () => {
    const items: FlowDocTreeItem[] = [
      { id: 'root', name: 'Root', type: 'folder', parentId: null, level: 0, children: ['tmp'] },
      { id: 'tmp', name: 'tmp', type: 'folder', parentId: 'root', level: 1, children: ['leg', 'sf1'] },
      { id: 'leg', name: '旧临时文件', type: 'document', parentId: 'tmp', level: 2 },
      { id: 'sf1', name: 'session-drafts-conv_mix', type: 'folder', parentId: 'tmp', level: 2, children: ['dm'] },
      { id: 'dm', name: '会话草稿', type: 'document', parentId: 'sf1', level: 3 },
    ];
    const res = partitionMobileDocsDrafts(items);
    expect(res.mainItems.map((i) => i.id)).toEqual(['root', 'tmp', 'leg']);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].items.map((i) => i.id)).toEqual(['dm']);
  });
});
