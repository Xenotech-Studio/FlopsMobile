/**
 * DocBodyView
 *
 * 单个 FlowDoc item 主区渲染。支持类型：
 *  - document：拉 Y.Doc 快照、解码、FlowDocBlocks 渲染
 *  - folder：renderFolder 占位（由 DocsHomeScreen 替换为 FolderView）；这里不直接处理
 *  - 其它（webpage / paper / transcription / cooperateInbox）：暂不支持占位
 *
 * 抽出来给 DocsHomeScreen / 任何"看一个 doc"的场景复用。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { getFlowDocSnapshot } from '../../api';
import {
  FlowDocBlocks,
  documentToMarkdown,
  type FlowDocDocument,
} from '../../flowdoc-native-input';
import { decodeFlowDocSnapshotToDocument } from '../../flowdoc-native-input/yjsToDocument';
import { useSession } from '../../context/SessionContext';
import { useAppTheme } from '../../context/ThemeContext';
import type { AppColors } from '../../theme/appColors';
import { useResponsive, READING_MAX_WIDTH } from '../../hooks/useResponsive';
import { PaperView, type ViewMode } from './PaperView';
import { FlowBaseScreen } from '../../flowbase/FlowBaseScreen';

const EMPTY_DOC: FlowDocDocument = [
  { type: 'paragraph', children: [{ text: '' }] },
];

/** 叶子文本块类型：这些块全是空白文本才可能算「空文档」；其它块（divider/image/list/quote 等）= 有内容。 */
const LEAF_TEXT_TYPES = new Set([
  'paragraph',
  'heading-1',
  'heading-2',
  'heading-3',
  'heading-4',
  'heading-5',
  'heading-6',
  'code',
]);

/** 文档是否为空（无正文）：null/空数组，或所有块都是「空白文本的叶子文本块」。 */
function documentIsEmpty(doc: FlowDocDocument | null): boolean {
  if (!doc || doc.length === 0) return true;
  return doc.every((b) => {
    const type = (b as { type?: string }).type;
    if (!type || !LEAF_TEXT_TYPES.has(type)) return false; // 非叶子文本块 → 有内容
    const children = (b as { children?: unknown }).children;
    if (!Array.isArray(children) || children.length === 0) return false;
    return children.every((c) => {
      const t = (c as { text?: unknown }).text;
      return typeof t === 'string' && t.trim() === ''; // 非文本 inline(pill 等) → 有内容
    });
  });
}

const SUPPORTED_TYPES = new Set(['document']);

const UNSUPPORTED_TYPE_LABEL: Record<string, string> = {
  webpage: '网页',
  paper: '论文',
  transcription: '语音转写',
  folder: '文件夹',
  cooperateInbox: '协作收件箱',
};

export type DocBodyViewHandle = {
  /** 把当前文档复制到剪贴板（markdown）。仅 document 类型有效，返回是否复制成功。 */
  copyMarkdown: () => boolean;
  /** 重新拉取当前 item 的快照 */
  reload: () => void;
};

export type DocBodyViewProps = {
  docId: string;
  docType: string;
  /** 文档标题：在正文顶部用一行大标题显示（对齐 web 版）。 */
  title?: string;
  /** item.meta（paper 用 pdf_url / arxiv_html_url；其它类型忽略）。 */
  meta?: Record<string, unknown> | null;
  /** paper 视图模式（切换器在 header 居中，由 DocPreviewScreen 受控下发）。 */
  paperViewMode?: ViewMode;
  /** 正文上下额外内边距：让内容贯穿顶/底渐变遮罩。 */
  contentTopInset?: number;
  contentBottomInset?: number;
  /**
   * 居中类内容用的底部 inset = 聊天 sheet **当前档**实际占掉的高度（+ 走马灯），只透给
   * FlowBaseScreen 的居中态。contentBottomInset 取的是 sheet **最低档**（滚动类页面要能继续
   * 滚到 sheet 底下去），拿它算居中会把被 sheet 盖住的那块也算进可视区。不传则退回
   * contentBottomInset —— 全屏读文档那条路没有分栏，两者等价。
   */
  contentViewportBottomInset?: number;
  /**
   * 正文基准字号（透传给 FlowDocBlocks，默认 16）。协同工作区传 14 跟聊天正文对齐；
   * 全屏读文档（DocPreviewScreen）不传，保持 16。六级标题按它等比缩放。
   */
  baseFontSize?: number;
  /** 正文行高比（透传，默认 1.6）。协同工作区传 1.45 → 14×1.45≈20，与聊天 markdown 一致。 */
  bodyLineHeightRatio?: number;
  /**
   * 正文列最大宽度 + 居中。协同工作区传 380 跟聊天消息列同宽 —— 否则同样字号下文档一行
   * 字数明显更多，"排版不一致"有一半来自这里而不是字号。
   * 不传 = 沿用原行为（窄屏满宽、宽屏 READING_MAX_WIDTH）。
   */
  maxContentWidth?: number;
};

export const DocBodyView = React.forwardRef<DocBodyViewHandle, DocBodyViewProps>(
  function DocBodyView(
    {
      docId,
      docType,
      title,
      meta,
      paperViewMode,
      contentTopInset,
      contentBottomInset,
      contentViewportBottomInset,
      baseFontSize,
      bodyLineHeightRatio,
      maxContentWidth,
    },
    ref,
  ) {
    const { session } = useSession();
    const { colors } = useAppTheme();
    const styles = useMemo(() => createStyles(colors), [colors]);
    /** 宽屏（iPad）：正文限到舒适 measure 居中，两侧留白，避免行宽过长难读（沉浸阅读）。 */
    const { expanded } = useResponsive();

    const isSupported = SUPPORTED_TYPES.has(docType);

    const [doc, setDoc] = useState<FlowDocDocument | null>(null);
    const [loading, setLoading] = useState(isSupported);
    const [error, setError] = useState<string | null>(null);

    /* 切换文档（docId 变）时在渲染期同步清空旧 doc + 回到 loading：否则会用「新 docId + 旧 doc」
     *  先挂一次 FlowDocBlocks，之后 doc 更新但内部 FlowDocInput 的 key 不变被复用、
     *  initialContent 只在挂载应用一次 → 残留上一篇第一块文本。清空后先 spinner，load 完再挂新 doc。 */
    const lastDocIdRef = useRef(docId);
    if (lastDocIdRef.current !== docId) {
      lastDocIdRef.current = docId;
      setDoc(null);
      setLoading(isSupported);
      setError(null);
    }

    const load = useCallback(async () => {
      if (!isSupported) return;
      if (!session || !docId) {
        setError('缺少 docId 或登录状态');
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const bytes = await getFlowDocSnapshot(session, docId);
        if (bytes == null) {
          setDoc(EMPTY_DOC);
        } else {
          const decoded = decodeFlowDocSnapshotToDocument(bytes);
          setDoc(decoded.length > 0 ? decoded : EMPTY_DOC);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    }, [session, docId, isSupported]);

    useEffect(() => {
      load();
    }, [load]);

    React.useImperativeHandle(
      ref,
      () => ({
        copyMarkdown: () => {
          if (!doc) return false;
          const md = documentToMarkdown(doc);
          Clipboard.setString(md);
          return true;
        },
        reload: () => {
          load();
        },
      }),
      [doc, load],
    );

    // paper：PDF/HTML 查看器（独立组件，自带数据加载；不走上面的 flowdoc 快照逻辑）
    if (docType === 'paper') {
      return (
        <PaperView
          docId={docId}
          meta={meta}
          viewMode={paperViewMode ?? 'pdf'}
          contentTopInset={contentTopInset}
          contentBottomInset={contentBottomInset}
        />
      );
    }

    // flowbase：多维表格（独立组件，自带数据加载；base_id 存在 flowdoc 节点 meta.base_id）
    if (docType === 'flowbase') {
      const baseId =
        (typeof meta?.base_id === 'string' && meta.base_id) ||
        (typeof meta?.baseId === 'string' && meta.baseId) ||
        null;
      return (
        <FlowBaseScreen
          docId={docId}
          baseId={baseId}
          contentTopInset={contentTopInset}
          contentBottomInset={contentBottomInset}
          contentViewportBottomInset={contentViewportBottomInset}
        />
      );
    }

    if (!isSupported) {
      return (
        <View style={styles.centered}>
          <Ionicons
            name="document-attach-outline"
            size={56}
            color={colors.placeholder}
            style={styles.unsupportedIcon}
          />
          <Text style={styles.unsupportedTitle}>暂不支持在 mobile 端打开</Text>
          <Text style={styles.unsupportedSubtitle}>
            类型：{UNSUPPORTED_TYPE_LABEL[docType] || docType}
          </Text>
          <Text style={styles.unsupportedHint}>
            目前 mobile 端只渲染富文本类文档（document），其它类型请在 web / desktop 查看
          </Text>
        </View>
      );
    }

    if (loading) {
      return (
        <View style={styles.centered}>
          <ActivityIndicator color={colors.textMuted} />
        </View>
      );
    }

    if (error) {
      return (
        <View style={styles.centered}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity style={styles.retryBtn} onPress={() => load()}>
            <Text style={styles.retryText}>重试</Text>
          </TouchableOpacity>
        </View>
      );
    }

    if (documentIsEmpty(doc)) {
      return (
        <View style={styles.centered}>
          <Ionicons
            name="document-text-outline"
            size={48}
            color={colors.placeholder}
            style={styles.emptyIcon}
          />
          <Text style={styles.emptyTitle}>空文档</Text>
          <Text style={styles.emptyHint}>这篇文档还没有内容</Text>
        </View>
      );
    }

    /* 虚拟化：FlowDocBlocks 自带 FlatList 滚动（只挂可视区+缓冲），长文档省内存/首屏快/拖侧栏不全量重排。
       标题作为 ListHeaderComponent；key={docId} 切文档时重挂，避免原生残留上一篇首块文本的 bug。 */
    return (
      <FlowDocBlocks
        key={docId}
        document={doc ?? EMPTY_DOC}
        editable={false}
        virtualized
        baseFontSize={baseFontSize}
        bodyLineHeightRatio={bodyLineHeightRatio}
        style={styles.scroll}
        contentContainerStyle={[
          styles.scrollContent,
          expanded && styles.scrollContentWide,
          /* 排在 scrollContentWide 之后：协同工作区要的 380 得盖过宽屏那档的 720。 */
          maxContentWidth != null
            ? { width: '100%' as const, maxWidth: maxContentWidth, alignSelf: 'center' as const }
            : null,
          contentTopInset != null ? { paddingTop: contentTopInset } : null,
          contentBottomInset != null ? { paddingBottom: contentBottomInset } : null,
        ]}
        ListHeaderComponent={
          title?.trim() ? <Text style={styles.docTitle}>{title.trim()}</Text> : null
        }
      />
    );
  },
);

function createStyles(c: AppColors) {
  return StyleSheet.create({
    scroll: { flex: 1 },
    scrollContent: {
      paddingHorizontal: 16,
      paddingVertical: 12,
      paddingBottom: 64,
    },
    /** 文档标题行（正文顶部一行大标题，对齐 web 版）。marginTop 让标题与顶部 header 拉开距离。 */
    docTitle: {
      fontSize: 26,
      fontWeight: '700',
      color: c.textHeader,
      lineHeight: 32,
      marginTop: 40,
      marginBottom: 24,
    },
    /** 宽屏沉浸阅读：限宽居中 + 更宽松的横向 / 纵向留白 */
    scrollContentWide: {
      width: '100%',
      maxWidth: READING_MAX_WIDTH,
      alignSelf: 'center',
      paddingHorizontal: 40,
      paddingTop: 24,
      paddingBottom: 96,
    },
    centered: {
      flex: 1,
      justifyContent: 'center',
      alignItems: 'center',
      paddingHorizontal: 32,
    },
    errorText: {
      color: c.placeholder,
      fontSize: 13,
      marginBottom: 12,
      textAlign: 'center',
      paddingHorizontal: 24,
    },
    retryBtn: {
      paddingVertical: 6,
      paddingHorizontal: 18,
      borderRadius: 14,
      backgroundColor: c.surfaceMuted,
    },
    retryText: { fontSize: 13, color: c.textPrimary },
    emptyIcon: { marginBottom: 12, opacity: 0.5 },
    emptyTitle: {
      fontSize: 15,
      fontWeight: '600',
      color: c.textMuted,
      marginBottom: 4,
    },
    emptyHint: { fontSize: 13, color: c.placeholder },
    unsupportedIcon: { marginBottom: 16, opacity: 0.6 },
    unsupportedTitle: {
      fontSize: 16,
      fontWeight: '600',
      color: c.textPrimary,
      marginBottom: 6,
    },
    unsupportedSubtitle: {
      fontSize: 13,
      color: c.textMuted,
      marginBottom: 12,
    },
    unsupportedHint: {
      fontSize: 12,
      color: c.placeholder,
      textAlign: 'center',
      lineHeight: 18,
    },
  });
}
