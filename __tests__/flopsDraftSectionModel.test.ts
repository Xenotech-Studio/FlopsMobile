import {
  FLOPS_DRAFTS_SECTION_TITLE,
  buildMobileConversationTitleMap,
  filterMobilePickerSearchItems,
  partitionMobileDocsDrafts,
} from '../src/screens/docs/flopsDraftSectionModel';
import type { FlowDocTreeItem } from '../src/api';

const SELECTABLE = new Set(['document', 'webpage', 'paper', 'transcription']);

const DUAL_PERSPECTIVE_ITEMS: FlowDocTreeItem[] = [
  { id: 'root', name: 'Root', type: 'folder', parentId: null, level: 0, children: ['f1', 'tmp'] },
  { id: 'f1', name: '正式笔记', type: 'document', parentId: 'root', level: 1 },
  {
    id: 'tmp',
    name: 'tmp',
    type: 'folder',
    parentId: 'root',
    level: 1,
    children: ['sf1', 'sf2', 'sf3'],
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
      _draftSection: { role: 'session', sessionId: 'conv_m1', isCurrent: true, readOnly: false, conversationTitle: '移动端当前对话' },
    },
  },
  { id: 'd1', name: '草稿一', type: 'document', parentId: 'sf1', level: 3, createdAt: 12 },
  {
    id: 'sf2',
    name: 'session-drafts-conv_m2',
    type: 'folder',
    parentId: 'tmp',
    level: 2,
    children: ['d2'],
    createdAt: 20,
    meta: {
      systemRole: 'session_draft_area',
      sessionId: 'conv_m2',
      _draftSection: { role: 'session', sessionId: 'conv_m2', isCurrent: false, readOnly: true, conversationTitle: '已授权对话B' },
    },
  },
  { id: 'd2', name: '草稿二', type: 'document', parentId: 'sf2', level: 3, createdAt: 22 },
  {
    id: 'sf3',
    name: 'session-drafts-conv_empty',
    type: 'folder',
    parentId: 'tmp',
    level: 2,
    children: [],
    createdAt: 30,
  },
];

describe('partitionMobileDocsDrafts & filterMobilePickerSearchItems', () => {
  it('Docs mode (Perspective B) keeps all user drafts organized by conversation and always shows section', () => {
    expect(FLOPS_DRAFTS_SECTION_TITLE).toBe('Flops草稿区');
    const res = partitionMobileDocsDrafts(DUAL_PERSPECTIVE_ITEMS, { mode: 'all' });
    expect(res.showSection).toBe(true);
    expect(res.mainItems.map((i) => i.id)).toEqual(['root', 'f1']);
    expect(res.totalItems).toBe(2);
    expect(res.groups).toHaveLength(2);
    expect(res.groups.every((g) => !g.isCurrent && !g.readOnly)).toBe(true);

    // Even when empty, Docs mode still shows section (collapsed by default in UI)
    const emptyDocs = partitionMobileDocsDrafts(
      [
        { id: 'root', name: 'Root', type: 'folder', parentId: null, level: 0, children: ['f1'] },
        { id: 'f1', name: '正式笔记', type: 'document', parentId: 'root', level: 1 },
      ],
      { mode: 'all' },
    );
    expect(emptyDocs.showSection).toBe(true);
    expect(emptyDocs.groups).toEqual([]);
  });

  it('Chat mode (Perspective A) shows current session first and marks authorized other sessions readOnly', () => {
    const res = partitionMobileDocsDrafts(DUAL_PERSPECTIVE_ITEMS, {
      mode: 'session',
      currentConversationId: 'conv_m1',
    });
    expect(res.showSection).toBe(true);
    expect(res.groups.map((g) => g.sessionId)).toEqual(['conv_m1', 'conv_m2']);
    expect(res.groups[0].isCurrent).toBe(true);
    expect(res.groups[0].readOnly).toBe(false);
    expect(res.groups[1].isCurrent).toBe(false);
    expect(res.groups[1].readOnly).toBe(true);
  });

  it('Chat mode hides ALL drafts when conversationId is missing/empty (fail-closed, never falls back to all)', () => {
    const res = partitionMobileDocsDrafts(DUAL_PERSPECTIVE_ITEMS, {
      mode: 'session',
      currentConversationId: '',
    });
    expect(res.showSection).toBe(false);
    expect(res.groups).toEqual([]);
    expect(res.totalItems).toBe(0);
    expect(res.mainItems.map((i) => i.id)).toEqual(['root', 'f1']);

    // Search in a context-less chat must also exclude all drafts!
    const hits = filterMobilePickerSearchItems(DUAL_PERSPECTIVE_ITEMS, '草稿', SELECTABLE, {
      mode: 'session',
      currentConversationId: '',
    });
    expect(hits).toEqual([]);

    // Formal docs remain searchable in a context-less chat
    const formalHits = filterMobilePickerSearchItems(DUAL_PERSPECTIVE_ITEMS, '正式', SELECTABLE, {
      mode: 'session',
      currentConversationId: '',
    });
    expect(formalHits.map((i) => i.id)).toEqual(['f1']);

    // Search with valid conversation context returns accessible drafts
    const draftHits = filterMobilePickerSearchItems(DUAL_PERSPECTIVE_ITEMS, '草稿', SELECTABLE, {
      mode: 'session',
      currentConversationId: 'conv_m1',
    });
    expect(draftHits.map((i) => i.id)).toEqual(['d1', 'd2']);
  });

  it('keeps legacy /tmp with formal docs in main tree while separating session-drafts-*', () => {
    const items: FlowDocTreeItem[] = [
      { id: 'root', name: 'Root', type: 'folder', parentId: null, level: 0, children: ['tmp'] },
      { id: 'tmp', name: 'tmp', type: 'folder', parentId: 'root', level: 1, children: ['leg', 'sf1'] },
      { id: 'leg', name: '旧临时文件', type: 'document', parentId: 'tmp', level: 2 },
      { id: 'sf1', name: 'session-drafts-conv_mix', type: 'folder', parentId: 'tmp', level: 2, children: ['dm'] },
      { id: 'dm', name: '会话草稿', type: 'document', parentId: 'sf1', level: 3 },
    ];
    const res = partitionMobileDocsDrafts(items, { mode: 'all' });
    expect(res.mainItems.map((i) => i.id)).toEqual(['root', 'tmp', 'leg']);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].items.map((i) => i.id)).toEqual(['dm']);
  });

  it('preserves an empty ordinary user /tmp folder (no systemRole, no session-drafts-* children) in main tree', () => {
    const items: FlowDocTreeItem[] = [
      { id: 'root', name: 'Root', type: 'folder', parentId: null, level: 0, children: ['plain_tmp'] },
      { id: 'plain_tmp', name: 'tmp', type: 'folder', parentId: 'root', level: 1, children: [] },
    ];
    const res = partitionMobileDocsDrafts(items, { mode: 'all' });
    expect(res.mainItems.map((i) => i.id)).toEqual(['root', 'plain_tmp']);
    expect(res.protectedContainerIds.has('plain_tmp')).toBe(false);
    expect(res.groups).toEqual([]);
  });

  it('uses friendly 未命名对话 fallback without IDs and disambiguates duplicate group titles', () => {
    const items: FlowDocTreeItem[] = [
      { id: 'root', name: 'Root', type: 'folder', parentId: null, level: 0, children: ['tmp'] },
      { id: 'tmp', name: 'tmp', type: 'folder', parentId: 'root', level: 1, meta: { systemRole: 'session_drafts_root' }, children: ['sf1', 'sf2', 'sf3'] },
      { id: 'sf1', name: 'session-drafts-cafe1111', type: 'folder', parentId: 'tmp', level: 2, meta: { systemRole: 'session_draft_area', sessionId: 'cafe1111', _draftSection: { role: 'session', sessionId: 'cafe1111', conversationTitle: '[encrypted title]' } }, children: ['d1'] },
      { id: 'd1', name: '稿1', type: 'document', parentId: 'sf1', level: 3, updatedAt: 300 },
      { id: 'sf2', name: 'session-drafts-cafe2222', type: 'folder', parentId: 'tmp', level: 2, meta: { systemRole: 'session_draft_area', sessionId: 'cafe2222' }, children: ['d2'] },
      { id: 'd2', name: '稿2', type: 'document', parentId: 'sf2', level: 3, updatedAt: 200 },
      { id: 'sf3', name: 'session-drafts-cafe3333', type: 'folder', parentId: 'tmp', level: 2, meta: { systemRole: 'session_draft_area', sessionId: 'cafe3333', _draftSection: { role: 'session', sessionId: 'cafe3333', conversationTitle: '产品会议' } }, children: ['d3'] },
      { id: 'd3', name: '稿3', type: 'document', parentId: 'sf3', level: 3, updatedAt: 100 },
    ];
    const res = partitionMobileDocsDrafts(items, { mode: 'all' });
    expect(res.groups.map((g) => g.label)).toEqual(['未命名对话', '未命名对话 (2)', '产品会议']);
    for (const g of res.groups) {
      expect(g.label).not.toMatch(/cafe1111|cafe2222|cafe3333|session-drafts|encrypted/i);
    }
  });

  it('resolves client-decrypted conversationTitleById in Docs and Chat modes, prevents duplicate collision, and strips short IDs', () => {
    const titleMap = buildMobileConversationTitleMap([
      { id: 'enc_1', title: '周报', locked_reason: null },
      { id: 'enc_2', title: '周报', locked_reason: null },
      { id: 'enc_3', title: '周报 (2)', locked_reason: null },
      { id: 'enc_locked', title: '子对话 · 待解锁', locked_reason: 'need_parent' },
      { id: 'enc_sent', title: '[encrypted title]', locked_reason: null },
      { id: 'abc', title: '对话 · abc', locked_reason: null },
    ]);
    expect(titleMap.get('enc_1')).toBe('周报');
    expect(titleMap.has('enc_locked')).toBe(false);
    expect(titleMap.has('enc_sent')).toBe(false);
    expect(titleMap.has('abc')).toBe(false);

    const items: FlowDocTreeItem[] = [
      { id: 'root', name: 'Root', type: 'folder', parentId: null, level: 0, children: ['tmp'] },
      { id: 'tmp', name: 'tmp', type: 'folder', parentId: 'root', level: 1, meta: { systemRole: 'session_drafts_root' }, children: ['sf1', 'sf2', 'sf3', 'sf4', 'sf5'] },
      { id: 'sf1', name: 'session-drafts-enc_1', type: 'folder', parentId: 'tmp', level: 2, meta: { systemRole: 'session_draft_area', sessionId: 'enc_1' }, children: ['d1'] },
      { id: 'd1', name: '稿1', type: 'document', parentId: 'sf1', level: 3, updatedAt: 500 },
      { id: 'sf2', name: 'session-drafts-enc_2', type: 'folder', parentId: 'tmp', level: 2, meta: { systemRole: 'session_draft_area', sessionId: 'enc_2' }, children: ['d2'] },
      { id: 'd2', name: '稿2', type: 'document', parentId: 'sf2', level: 3, updatedAt: 400 },
      { id: 'sf3', name: 'session-drafts-enc_3', type: 'folder', parentId: 'tmp', level: 2, meta: { systemRole: 'session_draft_area', sessionId: 'enc_3' }, children: ['d3'] },
      { id: 'd3', name: '稿3', type: 'document', parentId: 'sf3', level: 3, updatedAt: 300 },
      { id: 'sf4', name: 'session-drafts-enc_locked', type: 'folder', parentId: 'tmp', level: 2, meta: { systemRole: 'session_draft_area', sessionId: 'enc_locked' }, children: ['d4'] },
      { id: 'd4', name: '稿4', type: 'document', parentId: 'sf4', level: 3, updatedAt: 200 },
      { id: 'sf5', name: 'session-drafts-abc', type: 'folder', parentId: 'tmp', level: 2, meta: { systemRole: 'session_draft_area', sessionId: 'abc', _draftSection: { role: 'session', sessionId: 'abc', conversationTitle: '对话 · abc' } }, children: ['d5'] },
      { id: 'd5', name: '稿5', type: 'document', parentId: 'sf5', level: 3, updatedAt: 100 },
    ];

    const docsRes = partitionMobileDocsDrafts(items, {
      mode: 'all',
      conversationTitleById: titleMap,
    });
    expect(docsRes.groups.map((g) => g.label)).toEqual([
      '周报',
      '周报 (3)',
      '周报 (2)',
      '未命名对话',
      '未命名对话 (2)',
    ]);
    expect(new Set(docsRes.groups.map((g) => g.label)).size).toBe(docsRes.groups.length);

    // Chat mode with missing currentConversationId STILL fail-closes even when conversationTitleById is supplied
    const emptyCtxRes = partitionMobileDocsDrafts(items, {
      mode: 'session',
      currentConversationId: '',
      conversationTitleById: titleMap,
    });
    expect(emptyCtxRes.showSection).toBe(false);
    expect(emptyCtxRes.groups).toEqual([]);
  });

  it('DocsScreen, DocsDirectoryPane, DocsTreeSheet, DocsSidebar, and FlowDocPickerModal wire conversationTitleById from ConversationContext', () => {
    const fs = require('fs');
    const path = require('path');
    const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

    const docsScreen = read('src/screens/DocsScreen.tsx');
    expect(docsScreen).toMatch(/useConversations/);
    expect(docsScreen).toMatch(/buildMobileConversationTitleMap/);
    const paneMounts = docsScreen.match(/<DocsDirectoryPane[\s\S]*?\/>/g) || [];
    expect(paneMounts.length).toBe(2);
    for (const m of paneMounts) {
      expect(m).toMatch(/conversationTitleById=\{conversationTitleById\}/);
    }

    const dirPane = read('src/screens/docs/DocsDirectoryPane.tsx');
    expect(dirPane).toMatch(/conversationTitleById=\{conversationTitleById\}/);

    const treeSheet = read('src/components/DocsTreeSheet.tsx');
    expect(treeSheet).toMatch(/conversationTitleById=\{conversationTitleById\}/);

    const sidebar = read('src/screens/docs/DocsSidebar.tsx');
    expect(sidebar).toMatch(/partitionMobileDocsDrafts\(items,\s*\{[\s\S]*?conversationTitleById/);

    const picker = read('src/chat/FlowDocPickerModal.tsx');
    expect(picker).toMatch(/useConversations/);
    expect(picker).toMatch(/buildMobileConversationTitleMap/);
    expect(picker).toMatch(/conversationTitleById=\{conversationTitleById\}/);
    expect(picker).toMatch(/revokeConversationDraftVisibility/);
    expect(picker).toMatch(/onRevokeDraftVisibility=/);

    const chatScreen = read('src/screens/ChatScreen.tsx');
    expect(chatScreen).toMatch(/ConversationDraftVisibilityModal/);
    expect(chatScreen).toMatch(/id:\s*'draft_visibility'/);
    expect(chatScreen).toMatch(/草稿区可见授权/);
    expect(chatScreen).toMatch(/setDraftVisibilityModalOpen\(true\)/);

    const modalSrc = read('src/components/ConversationDraftVisibilityModal.tsx');
    expect(modalSrc).toMatch(/listConversationDraftVisibility/);
    expect(modalSrc).toMatch(/revokeConversationDraftVisibility/);
    expect(modalSrc).toMatch(/grantConversationDraftVisibility/);
    expect(modalSrc).toMatch(/移除不会撤销对话内容访问授权/);

    expect(sidebar).toMatch(/draftsSectionMode === 'session' && onRevokeDraftVisibility/);
  });
});
