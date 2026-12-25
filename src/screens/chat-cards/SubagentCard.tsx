import React, { useState } from 'react';
import { Dimensions, LayoutAnimation, Text, TouchableOpacity, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import Ionicons from 'react-native-vector-icons/Ionicons';
import LinearGradient from 'react-native-linear-gradient';
import { MarkdownContent } from '../../components/MarkdownContent';
import { computeMessageBlocksCodeRefSuppression } from '../../components/stableMarkdownTree';
import { ToolCardFrame } from './ToolCardFrame';
import { toolCardPropsEqual } from './toolCardMemo';
import type { StreamBlock } from '../../utils/chatLocalMessages';

/** 子 agent 标识图标（与 Web 一致：lucide Boxes 叠箱图标）。 */
function SubagentIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M2.97 12.92A2 2 0 0 0 2 14.63v3.24a2 2 0 0 0 .97 1.71l3 1.8a2 2 0 0 0 2.06 0L12 19v-5.5l-5-3-4.03 2.42Z" />
      <Path d="m7 16.5-4.74-2.85" />
      <Path d="m7 16.5 5-3" />
      <Path d="M7 16.5v5.17" />
      <Path d="M12 13.5V19l3.97 2.38a2 2 0 0 0 2.06 0l3-1.8a2 2 0 0 0 .97-1.71v-3.24a2 2 0 0 0-.97-1.71L17 10.5l-5 3Z" />
      <Path d="m17 16.5-5-3" />
      <Path d="m17 16.5 4.74-2.85" />
      <Path d="M17 16.5v5.17" />
      <Path d="M7.97 4.42A2 2 0 0 0 7 6.13v4.37l5 3 5-3V6.13a2 2 0 0 0-.97-1.71l-3-1.8a2 2 0 0 0-2.06 0l-3 1.8Z" />
      <Path d="M12 8 7.26 5.15" />
      <Path d="m12 8 4.74-2.85" />
      <Path d="M12 13.5V8" />
    </Svg>
  );
}

/** 工作量行图标：lucide Hammer 锤子。 */
function HammerIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Path d="m15 12-8.373 8.373a1 1 0 1 1-3-3L12 9" />
      <Path d="m18 15 4-4" />
      <Path d="m21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5" />
    </Svg>
  );
}

function withAlpha(hex: string, a: number): string {
  const h = String(hex || '').replace('#', '');
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const r = parseInt(n.slice(0, 2), 16);
  const g = parseInt(n.slice(2, 4), 16);
  const b = parseInt(n.slice(4, 6), 16);
  if ([r, g, b].some((x) => Number.isNaN(x))) return `rgba(255,255,255,${a})`;
  return `rgba(${r},${g},${b},${a})`;
}

type AuthRequest = NonNullable<Extract<StreamBlock, { type: 'tool' }>['auth_request']>;

type AnyBlock = {
  type: string;
  tool_name?: string;
  status?: string;
  arguments?: string;
  auth_request?: AuthRequest;
  authorization_error?: string;
  streaming_content?: string;
  content?: string;
  result?: unknown;
  review_id?: string;
  conversation_id?: string;
  review?: Record<string, unknown>;
  cwd?: string;
  index?: number;
};

type Props = {
  block: AnyBlock;
  cardKey: string;
  agentLabel: string;
  styles: Record<string, any>;
  colors: Record<string, any>;
  iconColor: string;
  getToolStatusLabel: (status: string) => string;
  renderToolCardSafetyActions: (reviewId: string, isSubmitting: boolean, cardConversationId?: string) => React.ReactNode;
  isSubmitting: boolean;
  renderToolCardAuthorizationActions?: (authReq: AuthRequest, isSubmitting: boolean, error?: string) => React.ReactNode;
  authSubmitting?: boolean;
  /** flops/claude/cursor/codex 型子agent：点「查看对话」时用子会话 id 打开 SubagentViewOverlay（由 ChatScreen 注入）。 */
  onOpenSubagentView?: (args: {
    sessionId: string;
    title?: string;
    agentType?: 'flops' | 'claude' | 'cursor' | 'codex' | 'agy';
    deviceId?: string;
    cwd?: string;
  }) => void;
  /** 「打开原对话」（仅 flops）：导航到该子对话作为独立会话（由 ChatScreen 注入）。 */
  onOpenConversation?: (conversationId: string) => void;
  /** 查看弹窗里以完全展开态复用本卡（宿主把子对话读取结果适配成 subagent block 传入）。 */
  defaultExpanded?: boolean;
};

function parseArgs(raw?: string): Record<string, unknown> {
  if (raw == null || raw === '') return {};
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : (raw as Record<string, unknown>);
  } catch {
    return {};
  }
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 未注册专卡的工具（claude 原生 Read/Grep/Glob/LS…）折叠行的一句话摘要：按工具名取关键字段。
 *  收**已解析好**的 args —— 调用方（InnerToolStep）上面已经 parseArgs 过一次，别再 parse 一遍。 */
function summarizeToolArgs(toolName: string, o: Record<string, unknown>): string {
  if (!o || typeof o !== 'object') return '';
  const s = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
  switch (toolName) {
    case 'Read':
      return s(o.file_path) || s(o.path);
    case 'Grep': {
      const pat = s(o.pattern);
      const where = s(o.path) || s(o.glob) || s(o.include);
      return where ? `${pat ? `"${pat}" ` : ''}于 ${where}` : pat ? `"${pat}"` : '';
    }
    case 'Glob':
      return s(o.pattern) + (s(o.path) ? ` 于 ${s(o.path)}` : '');
    case 'LS':
      return s(o.path);
    case 'WebFetch':
      return s(o.url);
    case 'WebSearch':
      return s(o.query);
    case 'Task':
      return s(o.description) || s(o.subagent_type);
    case 'NotebookEdit':
      return s(o.notebook_path);
    case 'TodoWrite':
      return Array.isArray(o.todos) ? `${o.todos.length} 项` : '';
    default: {
      const guess = s(o.file_path) || s(o.path) || s(o.pattern) || s(o.query) || s(o.url) || s(o.command) || s(o.description);
      if (guess) return guess;
      for (const k of Object.keys(o)) {
        const v = s(o[k]);
        if (v) return v;
      }
      return '';
    }
  }
}

/** 子 agent 内部一步工具的折叠卡（默认折叠成单行，点开看命令/输出/diff）。 */
export function InnerToolStep({
  blk,
  k,
  styles,
  getToolStatusLabel,
}: {
  blk: AnyBlock;
  k: string;
  styles: Record<string, any>;
  getToolStatusLabel: (status: string) => string;
}) {
  const [mode, setMode] = useState<'collapsed' | 'preview' | 'full'>('collapsed');
  const name = String(blk.tool_name || 'tool');
  const args = parseArgs(blk.arguments);
  const res = asObj(blk.result);
  // 工具结果可能是对象({stdout,...})或纯字符串(如 flops 子对话里 tool 消息 content 非 JSON)：
  // 两种都要能显示终端输出，否则字符串结果会被 asObj 判空 → 输出丢失。
  const stdout =
    res && typeof res.stdout === 'string'
      ? res.stdout
      : typeof blk.result === 'string'
        ? blk.result
        : '';
  const status = blk.status || 'completed';

  let title = name;
  let tail = '';
  let body: React.ReactNode = null;
  const filePath = String((args.file_path ?? args.path ?? '') as string).trim();

  if (name === 'Bash' || name === 'shell' || name === 'local_exec_command') {
    const cmd = String((args.command ?? '') as string).trim();
    title = '终端';
    tail = cmd;
    body = (
      <View>
        {cmd ? <Text style={styles.subInnerMono}>{cmd}</Text> : null}
        {stdout ? <Text style={[styles.subInnerMono, styles.subInnerOut]}>{stdout.slice(-4000)}</Text> : null}
      </View>
    );
  } else if (name === 'Edit' || name === 'MultiEdit' || name === 'edit' || name === 'local_edit_file') {
    title = '编辑';
    tail = filePath;
    const oldS = String((args.old_string ?? '') as string);
    const newS = String((args.new_string ?? '') as string);
    body = (
      <View>
        {filePath ? <Text style={styles.subInnerPath}>{filePath}</Text> : null}
        {oldS ? <Text style={[styles.subInnerMono, styles.subInnerDel]}>- {oldS.slice(0, 2000)}</Text> : null}
        {newS ? <Text style={[styles.subInnerMono, styles.subInnerAdd]}>+ {newS.slice(0, 2000)}</Text> : null}
      </View>
    );
  } else if (name === 'Write' || name === 'write' || name === 'local_write_file') {
    title = '写入';
    tail = filePath;
    const content = String((args.content ?? '') as string);
    body = (
      <View>
        {filePath ? <Text style={styles.subInnerPath}>{filePath}</Text> : null}
        {content ? <Text style={styles.subInnerMono}>{content.slice(0, 3000)}</Text> : null}
      </View>
    );
  } else if (name === 'Read' || name === 'local_read_file') {
    title = '读取';
    tail = filePath;
    body = filePath ? <Text style={styles.subInnerPath}>{filePath}</Text> : null;
  } else if (name === 'AskUserQuestion') {
    const qs = Array.isArray(args.questions) ? (args.questions as any[]) : [];
    title = '提问';
    tail = qs.length ? String(qs[0]?.question || '') : '已转交主对话';
    body = (
      <View>
        {qs.map((q, i) => (
          <Text key={i} style={styles.subInnerPath}>
            {String(q?.question || '')}
          </Text>
        ))}
        <Text style={styles.subInnerHint}>已转交主对话，请在下方选项卡片中选择。</Text>
      </View>
    );
  } else {
    // 未注册专卡：动作名用原工具名首字母大写，细节(读哪个文件 / grep 什么…)进 tail
    title = name ? name.charAt(0).toUpperCase() + name.slice(1) : name;
    tail = summarizeToolArgs(name, args);
    const resultText = blk.result != null ? (typeof blk.result === 'string' ? blk.result : JSON.stringify(blk.result, null, 2)) : '';
    body = resultText ? <Text style={styles.subInnerMono}>{resultText.slice(0, 3000)}</Text> : null;
  }

  return (
    <ToolCardFrame
      cardKey={k}
      viewMode={mode}
      styles={styles}
      status={status}
      collapsedName={title}
      collapsedTail={tail}
      collapsedSuccessStyle="ok"
      getToolStatusLabel={getToolStatusLabel}
      setToolCardMode={(_kk, m) => setMode(m)}
    >
      {body}
    </ToolCardFrame>
  );
}

/**
 * 跑动中最多渲染的**尾部**步数。子 agent 一跑起来这张卡就是 full 态（见下面的 isWorking），
 * 而执行端每 250ms 重发一次全量累积 agent_blocks —— 长任务攒到几百步时，每次刷新都要把
 * 全部 InnerToolStep 重建一遍，是 live 段卡顿的大头。跑动中只渲最后这些步、前面折成一行；
 * 跑完（completed）不设限，结果要能完整回看。
 */
const RUNNING_STEP_WINDOW = 20;

function AgentToolBlocks({
  blocks,
  cardKey,
  styles,
  getToolStatusLabel,
  collapseRunningTail,
  isStreaming,
}: {
  blocks: AnyBlock[];
  cardKey: string;
  styles: Record<string, any>;
  getToolStatusLabel: (status: string) => string;
  /** 是否启用「只渲尾部若干步」（= 子 agent 还在跑）。 */
  collapseRunningTail: boolean;
  isStreaming: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const blockRefScope = computeMessageBlocksCodeRefSuppression(blocks, isStreaming);
  const hiddenCount =
    collapseRunningTail && !showAll ? Math.max(0, blocks.length - RUNNING_STEP_WINDOW) : 0;
  const shown = hiddenCount > 0 ? blocks.slice(hiddenCount) : blocks;
  return (
    <View style={styles.subBlocks}>
      {hiddenCount > 0 ? (
        <TouchableOpacity onPress={() => setShowAll(true)} activeOpacity={0.7}>
          <Text style={styles.subInnerHint}>已折叠前 {hiddenCount} 步 · 查看全部</Text>
        </TouchableOpacity>
      ) : null}
      {shown.map((blk, si) => {
        /* key 用**原始下标**（不是 shown 里的位置）：窗口随新步骤滑动、点开「查看全部」时，
           同一步的 key 不变 → InnerToolStep 的展开态不会被重挂丢掉。 */
        const i = hiddenCount + si;
        const k = `${cardKey}-ab-${i}`;
        if (blk && blk.type === 'tool') {
          return <InnerToolStep key={k} blk={blk} k={k} styles={styles} getToolStatusLabel={getToolStatusLabel} />;
        }
        if (blk && blk.type === 'thinking') {
          const t = typeof blk.content === 'string' ? blk.content : '';
          if (!t.trim()) return null;
          return (
            <Text key={k} style={styles.subThinking}>
              {t}
            </Text>
          );
        }
        const t = blk && typeof blk.content === 'string' ? blk.content : '';
        if (!t.trim()) return null;
        return (
          <View key={k} style={styles.subTextBlock}>
            <MarkdownContent
              text={t}
              showCopyButton={false}
              isStreaming={isStreaming}
              suppressCodeRefs={blockRefScope.suppressByIndex[i]}
              initialOpenFence={blockRefScope.initialOpenFenceByIndex[i]}
            />
          </View>
        );
      })}
    </View>
  );
}

function fmtDur(s: number): string {
  return s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`;
}

function SubagentCardImpl({
  block,
  cardKey,
  agentLabel,
  styles,
  colors,
  iconColor,
  getToolStatusLabel,
  renderToolCardSafetyActions,
  isSubmitting,
  renderToolCardAuthorizationActions,
  authSubmitting,
  onOpenSubagentView,
  onOpenConversation,
  defaultExpanded,
}: Props) {
  const [viewOverride, setViewOverride] = useState<'collapsed' | 'preview' | 'full' | null>(
    defaultExpanded ? 'full' : null,
  );
  const [promptH, setPromptH] = useState(0);
  const [previewH, setPreviewH] = useState(0);

  const args = parseArgs(block.arguments);
  const prompt = String((args.prompt ?? '') as string).trim();
  const cwd = String((args.cwd ?? '') as string).trim();
  const resumeSid = String((args.resume_session_id ?? args.session_id ?? '') as string).trim();
  const isResumed = Boolean(resumeSid) || block.tool_name === 'subagent_continue';

  const isAwaiting = block.status === 'awaiting_confirmation' && Boolean(block.review_id);
  // 工具授权（flops 型 subagent_continue 向无钥加密对话发消息 / subagent_get_session 读无钥对话）：
  // 挂起等用户放行，按钮内嵌本卡（复用 ChatScreen.renderToolCardAuthorizationActions）。
  const isAwaitingAuth =
    block.status === 'awaiting_authorization' && Boolean(block.auth_request && block.auth_request.request_id);
  const res = asObj(block.result);

  if (isAwaitingAuth && block.auth_request && renderToolCardAuthorizationActions) {
    return (
      <View key={cardKey} style={styles.toolCard}>
        <Text style={styles.toolCardHeader}>{agentLabel} · 待授权</Text>
        {renderToolCardAuthorizationActions(block.auth_request, Boolean(authSubmitting), block.authorization_error)}
      </View>
    );
  }

  if (isAwaiting) {
    const review = block.review as { reason?: string; advice?: string; decision?: string } | undefined;
    return (
      <View key={cardKey} style={styles.toolCard}>
        <Text style={styles.toolCardHeader}>{agentLabel} · 待确认</Text>
        {cwd ? <Text style={styles.toolCardSafetyMeta}>cwd: {cwd}</Text> : null}
        {review?.reason ? <Text style={styles.toolCardSafetyReason}>{review.reason}</Text> : null}
        {review?.advice ? (
          <Text style={[styles.toolCardSafetyAdvice, review.decision === 'need_confirm_after_warning' && styles.toolCardSafetyAdviceDanger]}>
            {review.advice}
          </Text>
        ) : null}
        {renderToolCardSafetyActions(block.review_id!, isSubmitting, block.conversation_id)}
      </View>
    );
  }

  const sid = isResumed ? resumeSid : String((res?.session_id as string) || '').trim();
  const sidShort = sid ? sid.slice(0, 8) : '';

  // 有效 agent 类型：local_claude/cursor/codex_agent → claude/cursor/codex；否则取 agent_type 参数，缺省 flops。
  // flops / claude / cursor / codex 四种均可查看其子对话（各走不同后端端点）。
  const agentTypeArg = String((args.agent_type ?? '') as string).trim().toLowerCase();
  const effectiveType: 'flops' | 'claude' | 'cursor' | 'codex' | 'agy' =
    block.tool_name === 'local_claude_agent'
      ? 'claude'
      : block.tool_name === 'local_cursor_agent'
        ? 'cursor'
        : block.tool_name === 'local_codex_agent'
          ? 'codex'
          : block.tool_name === 'local_agy_agent'
            ? 'agy'
            : agentTypeArg === 'claude'
              ? 'claude'
              : agentTypeArg === 'cursor'
                ? 'cursor'
                : agentTypeArg === 'codex'
                  ? 'codex'
                  : agentTypeArg === 'agy'
                    ? 'agy'
                    : 'flops';
  const childSessionId = String(
    (res?.session_id as string) || (res?.child_conversation_id as string) || sid || ''
  ).trim();
  // 「查看对话」显示条件（只要有子会话 id 就显示——父 run 进行中拿到 id 就能点开看已落库内容）：
  //  - flops：子对话工作**永远在独立 child 会话里**，无论 track/进行中都需弹窗；
  //  - claude/cursor/codex：只有后台跑(notify/none)的才需要——sync 型父卡内联 agent_blocks 已完整可见。
  // track 取自 arguments（subagent_start 必填），回落 result.track（继续会话 / local CLI 型）。
  const trackArg = String((args.track ?? '') as string).trim().toLowerCase();
  const resTrack = String((res?.track as string) || '').trim().toLowerCase();
  const isBackgroundTrack =
    trackArg === 'notify' || trackArg === 'none' || resTrack === 'notify' || resTrack === 'none';
  const canViewChild = Boolean(
    childSessionId &&
      onOpenSubagentView &&
      (effectiveType === 'flops' ||
        ((effectiveType === 'claude' ||
          effectiveType === 'cursor' ||
          effectiveType === 'codex' ||
          effectiveType === 'agy') &&
          isBackgroundTrack)),
  );
  const verb = isResumed ? '继续会话' : '新建会话';
  const deviceName = String((res?.device_name as string) || (res?.device_id as string) || '').trim();

  const agentBlocks =
    res && Array.isArray((res as any).agent_blocks) && (res as any).agent_blocks.length
      ? ((res as any).agent_blocks as AnyBlock[])
      : null;
  const replyText = block.streaming_content ?? (res && typeof res.stdout === 'string' ? res.stdout : '') ?? '';
  const errorMsg = res && typeof res.error === 'string' ? res.error : null;
  const hasError = Boolean(errorMsg || (res && res.success === false));
  const isRunning = block.status === 'running';

  // 半展开预览：最后一条纯文本（无工具）消息；同步基于完整 agentBlocks 传播前置未闭合/歧义引用与未闭合围栏态；
  // 失败态 result.error 诊断预览同样继承前序作用域（不同消息彼此隔离），无法可信判定时保守禁止点击。
  let lastText = '';
  let lastTextIdx = -1;
  if (agentBlocks) {
    for (let bi = 0; bi < agentBlocks.length; bi += 1) {
      const b = agentBlocks[bi];
      if (b && b.type === 'text' && typeof b.content === 'string' && b.content.trim()) {
        lastText = b.content;
        lastTextIdx = bi;
      }
    }
  }
  if (!lastText && replyText) lastText = replyText;
  const previewRawText = String((hasError && errorMsg ? errorMsg : lastText) || '');
  const previewText = previewRawText.trim();
  const isWorking = ['running', 'pending', 'waiting'].includes(String(block.status || ''));
  const agentBlocksRefScope = agentBlocks
    ? computeMessageBlocksCodeRefSuppression(agentBlocks, isWorking)
    : hasError && errorMsg && replyText
      ? computeMessageBlocksCodeRefSuppression([{ type: 'text', content: replyText }], isWorking)
      : null;
  const previewSuppressCodeRefs =
    hasError && errorMsg
      ? Boolean(agentBlocksRefScope?.tailUnresolved || agentBlocksRefScope?.tailOpenFence)
      : agentBlocks && agentBlocksRefScope && lastTextIdx >= 0
        ? agentBlocksRefScope.suppressByIndex[lastTextIdx]
        : false;
  const previewInitialOpenFence =
    !(hasError && errorMsg) && agentBlocks && agentBlocksRefScope && lastTextIdx >= 0
      ? agentBlocksRefScope.initialOpenFenceByIndex[lastTextIdx]
      : null;

  const stepCount = agentBlocks ? agentBlocks.filter((b) => b && b.type === 'tool').length : 0;
  const durationSec = res && typeof (res as any).duration_seconds === 'number' ? ((res as any).duration_seconds as number) : null;
  const showSteps = block.status === 'completed' && (stepCount > 0 || durationSec != null);

  const statusLabel =
    block.status === 'completed'
      ? hasError ? '失败' : '成功'
      : block.status === 'running' ? '执行中'
        : block.status === 'waiting' ? '等待执行'
          : block.status === 'pending' ? '参数生成中'
            : String(block.status || '');

  // 三态：工作时 full、结束后自动 preview；点 header 折成单行（collapsed）
  const view = viewOverride !== null ? viewOverride : isWorking ? 'full' : 'preview';
  const setView = (v: 'collapsed' | 'preview' | 'full') => {
    LayoutAnimation.configureNext(LayoutAnimation.create(200, LayoutAnimation.Types.easeInEaseOut, LayoutAnimation.Properties.opacity));
    setViewOverride(v);
  };

  const winH = Dimensions.get('window').height;
  const promptMax = Math.round(winH * 0.1);
  const previewMax = Math.round(winH * 0.2);
  const promptClamped = view !== 'full';
  const promptClipped = promptClamped && promptH > promptMax + 2;
  const previewClipped = previewH > previewMax + 2;

  return (
    <View key={cardKey} style={styles.subCard}>
      <TouchableOpacity
        style={styles.subHeader}
        onPress={() => setView(view === 'collapsed' ? 'preview' : 'collapsed')}
        activeOpacity={0.6}
      >
        <View style={styles.subIcon}>
          <SubagentIcon size={14} color={iconColor} />
        </View>
        <Text style={styles.subAgentLabel} numberOfLines={1}>
          {agentLabel}
        </Text>
        <Text style={styles.subSessionBadge} numberOfLines={1}>
          {sidShort ? `${verb}:${sidShort}` : verb}
        </Text>
        {(() => {
          const m = String(((res as any)?.model as string) || '').trim();
          if (!m) return null;
          const short = m.replace(/^claude-/, '').replace(/-\d{8}$/, '');
          return (
            <Text style={styles.subModelBadge} numberOfLines={1}>
              {short}
            </Text>
          );
        })()}
        <View style={{ flex: 1 }} />
        {deviceName ? (
          <Text style={styles.subExecutor} numberOfLines={1}>
            {deviceName}
          </Text>
        ) : null}
        <Text style={[styles.subStatus, hasError && styles.subStatusErr]}>{statusLabel}</Text>
      </TouchableOpacity>

      {view !== 'collapsed' ? (
        <>
          {/* 提问：非完全展开时限高 + 底部渐变 */}
          <View style={styles.subPromptZone}>
            <View style={[styles.subPrompt, promptClamped ? { maxHeight: promptMax, overflow: 'hidden' } : null]}>
              <View onLayout={(e) => setPromptH(e.nativeEvent.layout.height)}>
                <Text style={styles.subPromptLabel}>提问</Text>
                <Text style={styles.subPromptText}>{prompt || '(无 prompt)'}</Text>
                {cwd ? <Text style={styles.subPromptMeta}>cwd: {cwd}</Text> : null}
              </View>
              {promptClipped ? (
                <LinearGradient
                  colors={[withAlpha(colors.surface, 0), colors.surface]}
                  style={styles.subFade}
                  pointerEvents="none"
                />
              ) : null}
            </View>
          </View>

          {/* 步骤数·耗时行（锤子图标 + 右侧展开完整） */}
          {showSteps ? (
            <TouchableOpacity
              style={styles.subSteps}
              onPress={() => setView(view === 'full' ? 'preview' : 'full')}
              activeOpacity={0.7}
            >
              <View style={styles.subStepsIcon}>
                <HammerIcon size={13} color={colors.textMuted} />
              </View>
              <Text style={styles.subStepsName}>{agentLabel} 工作</Text>
              <Text style={styles.subStepsTail} numberOfLines={1}>
                {stepCount > 0 ? `${stepCount} 步` : ''}
                {stepCount > 0 && durationSec != null ? ' · ' : ''}
                {durationSec != null ? `耗时 ${fmtDur(durationSec)}` : ''}
              </Text>
              <Text style={styles.subStepsAction}>{view === 'full' ? '收起 ›' : '展开完整 ›'}</Text>
            </TouchableOpacity>
          ) : null}

          {/* 回答：完全展开=完整；半展开=最后回复 markdown 限高+渐变 */}
          {view === 'full' ? (
            <View style={styles.subReply}>
              <Text style={styles.subReplyLabel}>回答</Text>
              {hasError && errorMsg ? (
                <Text style={styles.cursorAgentReplyError}>{errorMsg}</Text>
              ) : agentBlocks ? (
                <AgentToolBlocks
                  blocks={agentBlocks}
                  cardKey={cardKey}
                  styles={styles}
                  getToolStatusLabel={getToolStatusLabel}
                  collapseRunningTail={isWorking}
                  isStreaming={isWorking}
                />
              ) : replyText ? (
                <View style={styles.cursorAgentReplyBody}>
                  <MarkdownContent text={replyText} showCopyButton isStreaming={isWorking} />
                </View>
              ) : isRunning ? (
                <Text style={styles.cursorAgentReplyLoading}>{agentLabel} 正在分析并输出…</Text>
              ) : (
                <Text style={styles.cursorAgentReplyEmpty}>暂无输出</Text>
              )}
            </View>
          ) : previewText ? (
            <View style={styles.subPreviewZone}>
              <View style={[styles.subPreview, { maxHeight: previewMax }]}>
                <View onLayout={(e) => setPreviewH(e.nativeEvent.layout.height)}>
                  <MarkdownContent
                    text={previewRawText}
                    showCopyButton={false}
                    isStreaming={isWorking}
                    suppressCodeRefs={previewSuppressCodeRefs}
                    initialOpenFence={previewInitialOpenFence}
                  />
                </View>
                {previewClipped ? (
                  <LinearGradient
                    colors={[withAlpha(colors.chatScreenBackground, 0), colors.chatScreenBackground]}
                    style={styles.subFade}
                    pointerEvents="none"
                  />
                ) : null}
              </View>
            </View>
          ) : null}

          {/* flops 子agent 卡右下角 icon 按钮组（无边框/无底、靠右、灰色）：查看对话（全屏）在前，
              打开原对话（跳转，仅 flops）在后。 */}
          {canViewChild || (childSessionId && effectiveType === 'flops' && onOpenConversation) ? (
            <View
              style={{
                flexDirection: 'row',
                justifyContent: 'flex-end',
                alignItems: 'center',
                marginHorizontal: 12,
                marginTop: 6,
                paddingVertical: 4,
                gap: 4,
              }}
            >
              {canViewChild ? (
                <TouchableOpacity
                  onPress={() =>
                    onOpenSubagentView?.({
                      sessionId: childSessionId,
                      title: agentLabel,
                      agentType: effectiveType,
                      deviceId: String(res?.device_id || ''),
                      cwd: String((args.cwd as string) || res?.cwd || ''),
                    })
                  }
                  activeOpacity={0.6}
                  accessibilityLabel="查看对话"
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  style={{ paddingHorizontal: 2 }}
                >
                  <Ionicons
                    name="expand-outline"
                    size={16}
                    color={(colors?.textMuted as string) || (colors?.textSecondary as string) || '#9ca3af'}
                  />
                </TouchableOpacity>
              ) : null}
              {childSessionId && effectiveType === 'flops' && onOpenConversation ? (
                <TouchableOpacity
                  onPress={() => onOpenConversation(childSessionId)}
                  activeOpacity={0.6}
                  accessibilityLabel="打开原对话"
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  style={{ paddingHorizontal: 2 }}
                >
                  <Ionicons
                    name="open-outline"
                    size={16}
                    color={(colors?.textMuted as string) || (colors?.textSecondary as string) || '#9ca3af'}
                  />
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}

          {/* 底部展开/收起 bar */}
          <TouchableOpacity
            style={styles.subBar}
            onPress={() => setView(view === 'full' ? 'preview' : 'full')}
            activeOpacity={0.7}
          >
            <Text style={styles.subBarChevron}>{view === 'full' ? '▴' : '▾'}</Text>
          </TouchableOpacity>
        </>
      ) : null}
    </View>
  );
}

/* memo：只比值 prop，忽略 ChatScreen 每次 render 新建的函数 prop 标识（见 toolCardMemo.ts）。
   流式期间没变的卡直接短路，不再跟着整棵消息区全量 reconcile。 */
export const SubagentCard = React.memo(
  SubagentCardImpl,
  toolCardPropsEqual<Props>(['block', 'cardKey', 'agentLabel', 'styles', 'colors', 'iconColor', 'isSubmitting', 'authSubmitting'])
);
