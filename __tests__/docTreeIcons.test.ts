import fs from 'node:fs';
import path from 'node:path';
import {
  COOPERATE_INBOX_FOLDER_ID,
  getDocTreeGlyph,
  isCooperateInboxNode,
} from '../src/screens/docs/DocTreeIcons';

describe('DocTreeIcons cooperateInbox lucide Inbox glyph', () => {
  it('returns lucide Inbox glyph for cooperateInbox regardless of expand/children state', () => {
    const collapsed = getDocTreeGlyph('cooperateInbox', true, false, false);
    const expanded = getDocTreeGlyph('cooperateInbox', true, true, false);
    const empty = getDocTreeGlyph('cooperateInbox', false, false, true);
    const byId = getDocTreeGlyph('document', true, true, false, COOPERATE_INBOX_FOLDER_ID);

    expect(isCooperateInboxNode('cooperateInbox')).toBe(true);
    expect(isCooperateInboxNode('document', COOPERATE_INBOX_FOLDER_ID)).toBe(true);
    expect(isCooperateInboxNode('folder', 'f1')).toBe(false);

    for (const g of [collapsed, expanded, empty, byId]) {
      expect(g).not.toBeNull();
      expect(g?.viewBox).toBe('0 0 24 24');
      expect(g?.paths).toEqual([
        'M22 12h-6l-2 3h-4l-2-3H2',
        'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
      ]);
    }
  });

  it('preserves folder, document, and ionicon fallback glyphs unchanged', () => {
    const folderOpen = getDocTreeGlyph('folder', true, true, false);
    const folderClosed = getDocTreeGlyph('folder', true, false, false);
    const folderEmpty = getDocTreeGlyph('folder', false, false, true);
    const docLeaf = getDocTreeGlyph('document', false, false, false);
    const docWithKids = getDocTreeGlyph('document', true, true, false);

    expect(folderOpen?.paths[0]).toContain('m6 14 1.5-2.9');
    expect(folderClosed?.paths).toContain('M2 10h20');
    expect(folderEmpty?.paths).toHaveLength(1);
    expect(docLeaf?.paths).toContain('M16 17H8');
    expect(docWithKids?.viewBox).toBe('0 0 26 28');
    expect(getDocTreeGlyph('paper', false, false, false)).toBeNull();
  });

  it('wires item.id in DocsSidebar and Inbox icon in FolderView', () => {
    const docsDir = path.resolve(__dirname, '../src/screens/docs');
    const sidebarSrc = fs.readFileSync(path.join(docsDir, 'DocsSidebar.tsx'), 'utf8');
    const folderViewSrc = fs.readFileSync(path.join(docsDir, 'FolderView.tsx'), 'utf8');

    expect(sidebarSrc).toContain('getDocTreeGlyph(item.type, hasChildren, isExpanded, isEmpty, item.id)');
    expect(sidebarSrc).toContain('id={item.id}');
    expect(folderViewSrc).toContain('isCooperateInboxNode(folder.type, folder.id)');
  });
});
