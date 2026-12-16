/**
 * Mobile TypeScript mirror of `flops-chat-ui/directSubagent.js`.
 * Must stay in 3-way parity with `backend/agent/tools/direct_subagent.py` and
 * `flops-chat-ui/directSubagent.js`.
 */

export const DIRECT_SUBAGENT_SOURCE = 'direct_subagent_slash';
export const DIRECT_SUBAGENT_CALL_ID_SUFFIX = '_flops_direct_subagent';
export const MAX_DIRECT_SUBAGENT_TITLE_LEN = 200;

export function validateDirectSubagentTitle(
  rawTitle: unknown,
): { ok: true; title: string } | { ok: false; error: string } {
  if (typeof rawTitle !== 'string') {
    return { ok: false, error: '新建会话必须填写预期标题（格式：@new:预期标题）。' };
  }
  for (let i = 0; i < rawTitle.length; i += 1) {
    const code = rawTitle.charCodeAt(i);
    if (code < 32 || code === 127) {
      return { ok: false, error: '新建会话标题不能包含换行或控制字符。' };
    }
  }
  const cleaned = rawTitle.trim();
  if (!cleaned) {
    return { ok: false, error: '新建会话必须填写预期标题（格式：@new:预期标题）。' };
  }
  if (cleaned.length > MAX_DIRECT_SUBAGENT_TITLE_LEN) {
    return {
      ok: false,
      error: `新建会话标题过长（最多 ${MAX_DIRECT_SUBAGENT_TITLE_LEN} 字符），请精简后重试。`,
    };
  }
  return { ok: true, title: cleaned };
}

export type DirectSubagentAgentType = 'codex' | 'claude' | 'cursor' | 'agy';

export type DirectSubagentCommandSpec = {
  command: '/codex' | '/cc' | '/cursor' | '/agy';
  agent_type: DirectSubagentAgentType;
  label: string;
  capability: string;
  description: string;
};

export type DirectSubagentPayload = {
  version: 1;
  command: '/codex' | '/cc' | '/cursor' | '/agy';
  agent_type: DirectSubagentAgentType;
  device_id?: string;
  device_name_snapshot?: string;
  mode: 'start' | 'continue' | 'auto_resume';
  title?: string;
  session_id?: string;
  session_title_snapshot?: string;
  cwd?: string;
  background?: boolean;
  execution_mode?: 'foreground' | 'background';
  auto_resumed?: boolean;
  prompt: string;
};

export type DirectDeviceOption = {
  device_id: string;
  device_name: string;
  disambiguator: string;
  display_label: string;
  online: boolean;
  shared: boolean;
  supported: boolean;
  selectable: boolean;
  isDefault: boolean;
  workspace_root: string;
  capabilities: string[];
  disabledReason: string;
};

export type DirectSessionOption = {
  key: string;
  isNew: boolean;
  session_id: string;
  title: string | null;
  title_source?: string | null;
  prompt_preview?: string;
  primaryLabel: string;
  secondaryLabel: string;
  cwd: string;
  cwd_unknown?: boolean;
  selectable?: boolean;
  disabledReason?: string;
  running: boolean;
  source: string;
  model?: string | null;
  updated_at: string;
};

export const DIRECT_SUBAGENT_COMMANDS: ReadonlyArray<DirectSubagentCommandSpec> = [
  {
    command: '/codex',
    agent_type: 'codex',
    label: 'Codex CLI',
    capability: 'executor.codex.agent',
    description: '直调 Codex（不经过主模型）',
  },
  {
    command: '/cc',
    agent_type: 'claude',
    label: 'Claude Code',
    capability: 'executor.claude.agent',
    description: '直调 Claude Code（不经过主模型）',
  },
  {
    command: '/cursor',
    agent_type: 'cursor',
    label: 'Cursor',
    capability: 'executor.cursor.agent',
    description: '直调 Cursor CLI（不经过主模型）',
  },
  {
    command: '/agy',
    agent_type: 'agy',
    label: 'Antigravity CLI',
    capability: 'executor.agy.agent',
    description: '直调 Antigravity CLI（不经过主模型）',
  },
];

const DIRECT_CMD_PREFIX_RE = /^\/(codex|cc|cursor|agy)(?=\s|$)/i;
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

export function detectDirectSubagentCommand(text: string): DirectSubagentCommandSpec | null {
  if (typeof text !== 'string' || !text) return null;
  const m = text.match(DIRECT_CMD_PREFIX_RE);
  if (!m) return null;
  const slash = `/${m[1].toLowerCase()}`;
  return DIRECT_SUBAGENT_COMMANDS.find((c) => c.command === slash) || null;
}

export function matchDirectSubagentCommands(slashQuery: string): DirectSubagentCommandSpec[] {
  const q = String(slashQuery || '').trim().toLowerCase();
  if (!q) return [...DIRECT_SUBAGENT_COMMANDS];
  return DIRECT_SUBAGENT_COMMANDS.filter((item) => {
    const slug = item.command.slice(1);
    return slug.startsWith(q) || item.agent_type.startsWith(q);
  });
}

export function normalizeMentionQuery(rawText: string): string {
  const s = String(rawText || '').trim();
  return s.startsWith('@') ? s.slice(1).trim().toLowerCase() : s.toLowerCase();
}

export function compactCwdLabel(cwd: string): string {
  const s = String(cwd || '').trim();
  if (!s) return '';
  const parts = s.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 2) return s;
  return `…/${parts.slice(-2).join('/')}`;
}

export function filterAndSortDirectDevices(
  devices: Array<Record<string, unknown>>,
  agentType: DirectSubagentAgentType,
  query = '',
  opts: { defaultExecutorId?: string } = {},
): DirectDeviceOption[] {
  const list = Array.isArray(devices) ? devices : [];
  const spec = DIRECT_SUBAGENT_COMMANDS.find((c) => c.agent_type === agentType) || null;
  const requiredCap = spec?.capability || '';
  const defaultId = String(opts.defaultExecutorId || '').trim();
  const q = normalizeMentionQuery(query);

  const nameCounts = new Map<string, number>();
  for (const dev of list) {
    const n = String(dev?.device_name || dev?.device_id || '').trim().toLowerCase();
    if (n) nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
  }

  const enriched: DirectDeviceOption[] = [];
  for (const dev of list) {
    if (!dev || typeof dev !== 'object') continue;
    const deviceId = String(dev.device_id || '').trim();
    if (!deviceId) continue;
    const deviceName = String(dev.device_name || deviceId).trim();
    const caps = Array.isArray(dev.capabilities) ? dev.capabilities.map(String) : [];
    const online = Boolean(dev.online);
    const shared = Boolean(dev.shared);
    const supported = !requiredCap || caps.includes(requiredCap);
    const selectable = online && supported;
    const isDefault = Boolean(defaultId && deviceId === defaultId);
    const dup = (nameCounts.get(deviceName.toLowerCase()) || 0) > 1;
    const rawShort = deviceId.includes('@shared:') ? deviceId.split('@shared:')[0] : deviceId;
    const disambiguator = dup ? rawShort.slice(-6) : '';

    if (q) {
      const hay = `${deviceName} ${deviceId} ${String(dev.workspace_root || '')}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    let disabledReason = '';
    if (!online) disabledReason = '设备离线';
    else if (!supported) disabledReason = `未安装 ${spec?.label || agentType}`;

    enriched.push({
      device_id: deviceId,
      device_name: deviceName,
      disambiguator,
      display_label: disambiguator ? `${deviceName} (${disambiguator})` : deviceName,
      online,
      shared,
      supported,
      selectable,
      isDefault,
      workspace_root: String(dev.workspace_root || ''),
      capabilities: caps,
      disabledReason,
    });
  }

  enriched.sort((a, b) => {
    const score = (x: DirectDeviceOption) =>
      (x.selectable ? 100 : 0) +
      (x.isDefault && x.selectable ? 50 : 0) +
      (!x.shared && x.selectable ? 20 : 0) +
      (x.online ? 10 : 0);
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    return a.device_name.localeCompare(b.device_name);
  });

  return enriched;
}

export function buildDirectSessionOptions(
  sessionResponse: Record<string, unknown> | null,
  query = '',
): DirectSessionOption[] {
  const q = normalizeMentionQuery(query);
  const defaultCwd = String(sessionResponse?.default_cwd || sessionResponse?.workspace_root || '').trim();
  const rawSessions = Array.isArray(sessionResponse?.sessions)
    ? (sessionResponse!.sessions as Array<Record<string, unknown>>)
    : [];

  const options: DirectSessionOption[] = [];
  if (!q || 'new'.includes(q) || 'new:'.includes(q) || q.startsWith('new:') || '新建'.includes(q)) {
    options.push({
      key: '__new__',
      isNew: true,
      session_id: '',
      title: null,
      primaryLabel: '@new:预期标题',
      secondaryLabel: defaultCwd ? `新建会话（需填写标题） · ${compactCwdLabel(defaultCwd)}` : '新建会话（需填写标题）',
      cwd: defaultCwd,
      running: false,
      source: 'new',
      updated_at: '',
    });
  }

  for (const s of rawSessions) {
    if (!s || typeof s !== 'object') continue;
    const sid = String(s.session_id || '').trim();
    if (!sid || !SESSION_ID_RE.test(sid)) continue;
    const realTitle = typeof s.title === 'string' && s.title.trim() ? s.title.trim() : null;
    const preview = typeof s.prompt_preview === 'string' ? s.prompt_preview.trim() : '';
    const cwd = typeof s.cwd === 'string' ? s.cwd.trim() : '';
    const updatedAt = typeof s.updated_at === 'string' ? s.updated_at.trim() : '';

    if (q) {
      const hay = `${sid} ${realTitle || ''} ${preview} ${cwd}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const cwdUnknown = Boolean(s.cwd_unknown) || !cwd;
    const shortId = sid.length > 14 ? `${sid.slice(0, 12)}…` : sid;
    const primaryLabel = realTitle ? `@${realTitle}` : `@${shortId}`;
    const secondaryParts: string[] = [];
    if (realTitle) secondaryParts.push(shortId);
    if (preview) secondaryParts.push(preview.slice(0, 64));
    if (cwd) secondaryParts.push(compactCwdLabel(cwd));
    else if (cwdUnknown) secondaryParts.push('工作目录未知（不可直接续聊，请用 @new）');

    options.push({
      key: sid,
      isNew: false,
      session_id: sid,
      title: realTitle,
      title_source: realTitle ? String(s.title_source || '') || null : null,
      prompt_preview: preview,
      primaryLabel,
      secondaryLabel: secondaryParts.join(' · '),
      cwd,
      cwd_unknown: cwdUnknown,
      selectable: !cwdUnknown,
      disabledReason: cwdUnknown ? '外部会话未记录原工作目录，为避免错目录执行，请使用 @new' : '',
      running: Boolean(s.running),
      source: String(s.source || 'native'),
      model: s.model ? String(s.model) : null,
      updated_at: updatedAt,
    });
  }
  return options;
}

export function buildDirectSubagentSubmission(input: {
  command: DirectSubagentCommandSpec | null;
  device: DirectDeviceOption | null;
  session: DirectSessionOption | null;
  rawPrompt: string;
  background?: boolean;
  hasAttachments?: boolean;
}): { ok: true; direct_subagent: DirectSubagentPayload; displayMessage: string } | { ok: false; error: string } {
  const { command, device, session, rawPrompt, background = false, hasAttachments = false } = input;
  if (hasAttachments) {
    return { ok: false, error: '直调 Coding Agent 暂不支持附带图片或文件附件，请移除附件后发送。' };
  }
  if (!command) {
    return { ok: false, error: '请先选择直调命令（/codex、/cc、/cursor 或 /agy）。' };
  }
  if (!device || !device.device_id) {
    return { ok: false, error: `命令 ${command.command} 不完整：请选择目标 @设备名。` };
  }
  if (!device.selectable) {
    return {
      ok: false,
      error: `目标设备 ${device.device_name} 当前不可用（${device.disabledReason || '离线或未安装 CLI'}）。`,
    };
  }
  if (!session) {
    return {
      ok: false,
      error: `命令 ${command.command} @${device.device_name} 不完整：请选择 @会话 或 @new。`,
    };
  }
  if (!session.isNew && (!session.session_id || !SESSION_ID_RE.test(session.session_id))) {
    return { ok: false, error: '所选会话 ID 非法，请重新选择已有会话或 @new:预期标题。' };
  }
  if (!session.isNew && (session.cwd_unknown || session.selectable === false)) {
    return {
      ok: false,
      error: session.disabledReason || '该外部会话未记录原始工作目录（cwd_unknown），为避免在错误仓库执行，暂不支持直接续聊；请使用 @new:预期标题 新建。',
    };
  }
  let startTitle = '';
  if (session.isNew) {
    const titleCheck = validateDirectSubagentTitle(session.title);
    if (!titleCheck.ok) {
      return { ok: false, error: titleCheck.error };
    }
    startTitle = titleCheck.title;
  }
  const promptStr = typeof rawPrompt === 'string' ? rawPrompt : '';
  if (!promptStr.trim()) {
    return { ok: false, error: `正文不能为空：请输入要直接发送给 ${command.label} 的原始指令。` };
  }

  const isBg = Boolean(background);
  const deviceNameSnap = String(device.device_name || device.device_id).trim();
  const mode = session.isNew ? 'start' : 'continue';
  const direct_subagent: DirectSubagentPayload = {
    version: 1,
    command: command.command,
    agent_type: command.agent_type,
    device_id: device.device_id,
    device_name_snapshot: deviceNameSnap,
    mode,
    background: isBg,
    execution_mode: isBg ? 'background' : 'foreground',
    prompt: promptStr,
  };
  if (mode === 'start') {
    direct_subagent.title = startTitle;
  }
  if (mode === 'continue') {
    direct_subagent.session_id = session.session_id;
    if (session.title && session.title.trim()) {
      direct_subagent.session_title_snapshot = session.title.trim();
    }
  }
  if (session.cwd && session.cwd.trim()) {
    direct_subagent.cwd = session.cwd.trim();
  }

  const sessionToken = session.isNew ? `new:${startTitle}` : (session.title && session.title.trim()) || session.session_id;
  const bgFlag = isBg ? ' --background' : '';
  const displayMessage = `${command.command}${bgFlag} @${deviceNameSnap} @${sessionToken}\n${promptStr}`;
  return { ok: true, direct_subagent, displayMessage };
}

export function buildDirectSubagentAutoResumeRecoveryText(input: {
  command: string;
  background?: boolean;
  rawPrompt?: string;
}): { text: string; caretOffset: number } {
  const cmd = String(input.command || '').trim();
  const prefix = `${cmd}${input.background ? ' --background' : ''} @`;
  const body = typeof input.rawPrompt === 'string' ? input.rawPrompt : '';
  return {
    text: body ? `${prefix} ${body}` : prefix,
    caretOffset: prefix.length,
  };
}

export function parseDirectSubagentAutoResumeShortcut(
  rawText: string,
): { command: DirectSubagentCommandSpec; background: boolean; rawPrompt: string } | null {
  const cmd = detectDirectSubagentCommand(rawText);
  if (!cmd) return null;
  const after = rawText.slice(cmd.command.length);
  if (!after || !/^([ \t]|\r?\n)/.test(after)) return null;
  const sep = after.startsWith('\r\n') ? '\r\n' : after[0];
  let cursor = after.slice(sep.length);
  let background = false;
  let horizontal = sep === ' ' || sep === '\t';

  if (horizontal) {
    const trimmed = cursor.replace(/^[ \t]+/, '');
    const m = trimmed.match(/^(--background|--bg)([ \t]|\r?\n)([\s\S]*)$/i);
    if (m) {
      background = true;
      horizontal = m[2] === ' ' || m[2] === '\t';
      cursor = m[3];
    } else if (/^(--background|--bg)$/i.test(trimmed)) {
      return null;
    }
  }
  if (horizontal && cursor.replace(/^[ \t]+/, '').startsWith('@')) {
    return null;
  }
  if (horizontal) {
    const esc = cursor.match(/^--([ \t]|\r?\n)([\s\S]*)$/);
    if (esc) cursor = esc[2];
  }
  if (!cursor.trim()) return null;
  return { command: cmd, background, rawPrompt: cursor };
}

function parseJsonObj(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s.startsWith('{') && s.endsWith('}')) {
      try {
        const p = JSON.parse(s);
        if (p && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function isDirectSubagentTurnBoundary(msg: Record<string, unknown> | null | undefined): boolean {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.arrival === 'injection') return false;
  if (msg.role === 'task_event' || (msg.role === 'user' && msg.kind === 'task_event')) {
    return true;
  }
  if (msg.role === 'user' && !msg.isMeta) {
    return true;
  }
  return false;
}

function isSubagentDoneEventMsg(msg: Record<string, unknown> | null | undefined): boolean {
  if (!msg || typeof msg !== 'object') return false;
  if (!(msg.role === 'task_event' || (msg.role === 'user' && msg.kind === 'task_event'))) {
    return false;
  }
  const te = msg.task_event as Record<string, unknown> | null | undefined;
  if (!te || typeof te !== 'object') return false;
  return String(te.kind || '').trim().toLowerCase() === 'subagent_done';
}

function isSubagentDoneTriggerBoundary(msg: Record<string, unknown> | null | undefined): boolean {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.arrival === 'injection') return false;
  return isSubagentDoneEventMsg(msg);
}

function subagentDoneWakePolarity(msg: Record<string, unknown> | null | undefined): boolean {
  const te = msg?.task_event as Record<string, unknown> | null | undefined;
  if (!te || typeof te !== 'object') return true;
  return te.wake !== false;
}

function isSubagentDoneFailedOrUnconfirmed(te: Record<string, unknown> | null | undefined): boolean {
  if (!te || typeof te !== 'object') return true;
  const doneStatus = String(te.status || '').trim().toLowerCase();
  if (
    te.agent_ok === false ||
    te.ok === false ||
    doneStatus === 'failed' ||
    doneStatus === 'error' ||
    doneStatus === 'errored' ||
    doneStatus === 'cancelled' ||
    doneStatus === 'canceled' ||
    doneStatus === 'aborted' ||
    doneStatus === 'interrupted' ||
    doneStatus === 'partial'
  ) {
    return true;
  }
  const delivery = te.delivery as Record<string, unknown> | undefined;
  const deliveryStatus = String(delivery?.status || '').trim().toLowerCase();
  if (
    deliveryStatus === 'not_delivered' ||
    deliveryStatus === 'unknown' ||
    deliveryStatus === 'failed' ||
    deliveryStatus === 'rejected'
  ) {
    return true;
  }
  const termErr = te.terminal_error as Record<string, unknown> | undefined;
  const errCode = String(te.error_code || termErr?.code || '').trim().toLowerCase();
  if (
    errCode &&
    (errCode === 'session_not_found' ||
      errCode.endsWith('_session_not_found') ||
      te.agent_ok !== true)
  ) {
    return true;
  }
  return false;
}

function parseEncryptedSubagentDoneTitle(rawContent: unknown): string {
  const text = typeof rawContent === 'string' ? rawContent.trim() : '';
  if (!text || text === '[加密消息]' || text === '[已加密]' || /^\[encrypted\b/i.test(text)) {
    return '';
  }
  const footerIdx = text.lastIndexOf('\n\n要看完整过程/结果：');
  const body = (footerIdx >= 0 ? text.slice(0, footerIdx) : text).trim();
  const titleMatch = body.match(/^- 标题:\s*(.+)$/m);
  return titleMatch ? titleMatch[1].trim() : '';
}

export function extractPreviousTurnDirectSubagentTarget(
  messages: Array<Record<string, unknown>>,
  agentType: DirectSubagentAgentType,
):
  | { ok: true; device_id: string; session_id: string; cwd: string; device_name_snapshot: string | null; session_title_snapshot: string | null }
  | { ok: false; code: string; reason: string } {
  const target = String(agentType || '').trim().toLowerCase();
  const list = Array.isArray(messages) ? messages : [];
  let lastTurnIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (isDirectSubagentTurnBoundary(m)) {
      lastTurnIdx = i;
      break;
    }
  }
  if (lastTurnIdx < 0) {
    return { ok: false, code: 'no_previous_turn_session', reason: '当前对话尚无上一轮记录，请选择目标 @设备 与 @会话/@new。' };
  }
  if (isSubagentDoneTriggerBoundary(list[lastTurnIdx])) {
    const latestWake = subagentDoneWakePolarity(list[lastTurnIdx]);
    while (
      lastTurnIdx > 0 &&
      isSubagentDoneTriggerBoundary(list[lastTurnIdx - 1]) &&
      subagentDoneWakePolarity(list[lastTurnIdx - 1]) === latestWake
    ) {
      lastTurnIdx -= 1;
    }
  }
  const turnMsgs = list.slice(lastTurnIdx);
  const prevMeta = (turnMsgs[0]?.direct_subagent ||
    (turnMsgs[0]?.metadata as Record<string, unknown> | undefined)?.direct_subagent) as Record<string, unknown> | undefined;

  const toolResultsById = new Map<string, Record<string, unknown>>();
  for (const m of turnMsgs) {
    if (m.role !== 'tool') continue;
    const tcid = String(m.tool_call_id || '').trim();
    const parsed = parseJsonObj(m.content);
    if (tcid && parsed) toolResultsById.set(tcid, parsed);
  }

  const otherAgents: string[] = [];
  let sameAgentAttempted = false;
  const incompleteDoneSids: string[] = [];
  const byKey = new Map<string, { device_id: string; session_id: string; cwd: string; device_name_snapshot: string | null; session_title_snapshot: string | null }>();

  const ingestSubagentDone = (te: Record<string, unknown> | null | undefined, rawContent: unknown) => {
    if (!te || typeof te !== 'object') return;
    if (String(te.kind || '').trim().toLowerCase() !== 'subagent_done') return;
    const doneAgent = String(te.subagent_kind || '').trim().toLowerCase();
    if (!doneAgent) return;
    if (doneAgent !== target) {
      if (!otherAgents.includes(doneAgent)) otherAgents.push(doneAgent);
      return;
    }
    sameAgentAttempted = true;
    if (isSubagentDoneFailedOrUnconfirmed(te)) {
      return;
    }
    const sid = String(te.session_id || '').trim();
    const devId = String(te.device_id || '').trim();
    if (!sid || !SESSION_ID_RE.test(sid) || !devId) {
      incompleteDoneSids.push(sid);
      return;
    }
    const devName = String(te.device_name || '').trim() || null;
    let title = String(te.title || '').trim() || null;
    if (!title && te.encrypted_content_only) {
      const encTitle = parseEncryptedSubagentDoneTitle(rawContent);
      if (encTitle) title = encTitle;
    }
    const key = `${devId}\0${sid}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { device_id: devId, session_id: sid, cwd: '', device_name_snapshot: devName, session_title_snapshot: title });
    } else {
      if (devName && !existing.device_name_snapshot) existing.device_name_snapshot = devName;
      if (title && !existing.session_title_snapshot) existing.session_title_snapshot = title;
    }
  };

  for (const m of turnMsgs) {
    if (!isSubagentDoneEventMsg(m)) continue;
    ingestSubagentDone(m.task_event as Record<string, unknown>, m.content);
  }

  const ingest = (fnName: string, argsObj: Record<string, unknown> | null, resObj: Record<string, unknown> | null) => {
    if (fnName !== 'subagent_start' && fnName !== 'subagent_continue') return;
    const callAgent = String(argsObj?.agent_type || resObj?.agent_type || '').trim().toLowerCase();
    if (!callAgent) return;
    if (callAgent !== target) {
      if (!otherAgents.includes(callAgent)) otherAgents.push(callAgent);
      return;
    }
    sameAgentAttempted = true;
    if (resObj) {
      const resFailed = resObj.success === false || resObj.ok === false;
      const delivery = resObj.delivery as Record<string, unknown> | undefined;
      const deliveryStatus = String(delivery?.status || '').trim().toLowerCase();
      const errCode = String(resObj.error_code || '').trim().toLowerCase();
      const errText = String(resObj.error || '').trim().toLowerCase();
      if (
        resFailed &&
        (deliveryStatus === 'not_delivered' ||
          errCode === 'session_not_found' ||
          errText === 'session_not_found')
      ) {
        return;
      }
      if (resFailed && fnName === 'subagent_start' && !String(resObj.session_id || '').trim()) {
        return;
      }
    }
    const sid = String(resObj?.session_id || (fnName === 'subagent_continue' ? argsObj?.session_id : '') || '').trim();
    if (!sid || !SESSION_ID_RE.test(sid)) return;
    const devId = String(
      resObj?.device_id || resObj?.executor_device_id || argsObj?.device_id ||
      (prevMeta && String(prevMeta.agent_type || '').toLowerCase() === target ? prevMeta.device_id : '') || '',
    ).trim();
    if (!devId) return;
    const cwd = String(resObj?.cwd || argsObj?.cwd || (prevMeta && String(prevMeta.device_id || '') === devId ? prevMeta.cwd : '') || '').trim();
    const devName = String(resObj?.device_name || resObj?.executor_device_name || (prevMeta && String(prevMeta.device_id || '') === devId ? prevMeta.device_name_snapshot : '') || '').trim() || null;
    const title = String(resObj?.title || argsObj?.update_title || argsObj?.title || (prevMeta && String(prevMeta.session_id || '') === sid ? prevMeta.session_title_snapshot : '') || '').trim() || null;
    const key = `${devId}\0${sid}`;
    if (!byKey.has(key)) {
      byKey.set(key, { device_id: devId, session_id: sid, cwd, device_name_snapshot: devName, session_title_snapshot: title });
    }
  };

  for (const m of turnMsgs) {
    if (m.role !== 'assistant') continue;
    const tcs = Array.isArray(m.tool_calls) ? (m.tool_calls as Array<Record<string, unknown>>) : [];
    for (const tc of tcs) {
      const fn = tc?.function as Record<string, unknown> | undefined;
      if (!fn) continue;
      const tcid = String(tc.id || '').trim();
      ingest(String(fn.name || ''), parseJsonObj(fn.arguments), tcid ? toolResultsById.get(tcid) || null : null);
    }
    const blocks = (Array.isArray(m.callSourceBlocks) ? m.callSourceBlocks : Array.isArray(m.blocks) ? m.blocks : []) as Array<Record<string, unknown>>;
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'task_event' && b.task_event && typeof b.task_event === 'object') {
        ingestSubagentDone(b.task_event as Record<string, unknown>, b.content);
        continue;
      }
      if (b.type !== 'tool') continue;
      ingest(String(b.tool_name || b.name || ''), parseJsonObj(b.arguments ?? b.args), parseJsonObj(b.result));
    }
  }

  const resolvedSids = new Set(Array.from(byKey.values()).map((c) => c.session_id));
  const hasUnresolvedOtherDone = incompleteDoneSids.some((s) => !s || !resolvedSids.has(s));
  if (byKey.size === 1 && !hasUnresolvedOtherDone) {
    return { ok: true, ...byKey.values().next().value! };
  }
  if (byKey.size > 1 || (byKey.size >= 1 && hasUnresolvedOtherDone)) {
    return { ok: false, code: 'previous_turn_ambiguous', reason: `上一轮同时涉及多个 ${target} 会话，请选择目标 @设备 与 @会话。` };
  }
  if (sameAgentAttempted) {
    return { ok: false, code: 'previous_turn_no_session_id', reason: `上一轮调用 ${target} 未产生可续接会话，请选择目标 @设备 与 @会话/@new。` };
  }
  if (otherAgents.length > 0) {
    return { ok: false, code: 'previous_turn_wrong_agent', reason: `上一轮调用的是 ${otherAgents.join('、')} 而非 ${target}，请选择目标 @设备 与 @会话/@new。` };
  }
  return { ok: false, code: 'no_previous_turn_session', reason: `上一轮未调用 ${target}，请选择目标 @设备 与 @会话/@new。` };
}

export function needsDirectSubagentOptionEscape(rawPrompt = ''): boolean {
  return /^[ \t]*(?:--background|--bg|--)(?=\s|$)/i.test(String(rawPrompt || ''));
}

export function buildDirectSubagentAutoResumeSubmission(input: {
  command: DirectSubagentCommandSpec;
  deviceNameSnapshot?: string | null;
  sessionTitleSnapshot?: string | null;
  sessionId?: string | null;
  rawPrompt: string;
  background?: boolean;
  hasAttachments?: boolean;
}): { ok: true; direct_subagent: DirectSubagentPayload; displayMessage: string } | { ok: false; error: string } {
  if (input.hasAttachments) {
    return { ok: false, error: '直调 Coding Agent 暂不支持附带图片或文件附件，请移除附件后发送。' };
  }
  const promptStr = typeof input.rawPrompt === 'string' ? input.rawPrompt : '';
  if (!promptStr.trim()) {
    return { ok: false, error: '正文不能为空：请补充要直接发送给 Coding Agent 的原始指令。' };
  }
  const isBg = Boolean(input.background);
  const bgFlag = isBg ? ' --background' : '';
  const devSnap = String(input.deviceNameSnapshot || '').trim();
  const sessSnap = String(input.sessionTitleSnapshot || '').trim();
  const sessToken = sessSnap || String(input.sessionId || '').trim();
  const direct_subagent: DirectSubagentPayload = {
    version: 1,
    command: input.command.command,
    agent_type: input.command.agent_type,
    mode: 'auto_resume',
    auto_resumed: true,
    background: isBg,
    execution_mode: isBg ? 'background' : 'foreground',
    prompt: promptStr,
    ...(devSnap ? { device_name_snapshot: devSnap } : {}),
    ...(sessSnap ? { session_title_snapshot: sessSnap } : {}),
  };
  const displayMessage =
    devSnap && sessToken
      ? `${input.command.command}${bgFlag} @${devSnap} @${sessToken}\n${promptStr}`
      : `${input.command.command}${bgFlag}\n${promptStr}`;
  return { ok: true, direct_subagent, displayMessage };
}

/**
 * Pure state-transition helpers for Mobile auto-resume recovery so the composer filter text
 * NEVER collides with the preserved verbatim prompt (and selecting device/session or cancelling
 * NEVER wipes or leaves stale `/codex ` prefixes in the user's draft).
 */
export type MobileDirectRecoveryState = {
  directCmd: DirectSubagentCommandSpec | null;
  directDev: DirectDeviceOption | null;
  directSess: DirectSessionOption | null;
  directBg: boolean;
  recoveredPrompt: string;
  composerText: string;
  directError: string;
};

export function beginMobileAutoResumeRecovery(input: {
  command: DirectSubagentCommandSpec;
  background: boolean;
  rawPrompt: string;
  errorMessage: string;
}): MobileDirectRecoveryState {
  return {
    directCmd: input.command,
    directDev: null,
    directSess: null,
    directBg: Boolean(input.background),
    recoveredPrompt: typeof input.rawPrompt === 'string' ? input.rawPrompt : '',
    // Clear composer input so device filter query starts empty and lists ALL accessible devices!
    composerText: '',
    directError: input.errorMessage,
  };
}

/**
 * Explicit tap on "输入 @ 或点此选设备…" after selecting `/codex` and typing normal prompt text:
 * stash any non-`@` prompt text into `recoveredPrompt` and clear `composerText` so the device
 * picker lists ALL accessible devices instead of filtering by the prompt text (and does not wipe
 * the prompt when a device is chosen).
 */
export function openMobileDirectDevicePicker(
  state: MobileDirectRecoveryState,
): MobileDirectRecoveryState {
  if (!state.directCmd || state.directDev) {
    return state;
  }
  const trimmedStart = state.composerText.replace(/^[ \t]+/, '');
  if (!state.recoveredPrompt && state.composerText.trim() && !trimmedStart.startsWith('@')) {
    return {
      ...state,
      recoveredPrompt: state.composerText,
      composerText: '',
      directError: '',
    };
  }
  return {
    ...state,
    directError: '',
  };
}

export type MobileAutoResumeRecoveryContext = {
  command: DirectSubagentCommandSpec;
  background: boolean;
  rawPrompt: string;
};

export function extractMobileAutoResumeRecoveryContext(
  payload: Record<string, unknown> | null | undefined,
): MobileAutoResumeRecoveryContext | null {
  if (!payload || typeof payload !== 'object') return null;
  if (String(payload.mode || '').toLowerCase() !== 'auto_resume') return null;
  const cmdStr = String(payload.command || '').trim().toLowerCase();
  const agentStr = String(payload.agent_type || '').trim().toLowerCase();
  const command =
    DIRECT_SUBAGENT_COMMANDS.find((c) => c.command === cmdStr) ||
    DIRECT_SUBAGENT_COMMANDS.find((c) => c.agent_type === agentStr) ||
    null;
  if (!command) return null;
  const background = Boolean(
    payload.background === true || String(payload.execution_mode || '').toLowerCase() === 'background',
  );
  const rawPrompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  return { command, background, rawPrompt };
}

export function shouldMobileRecoverDirectRejection(input: {
  recoveryContext: MobileAutoResumeRecoveryContext | null;
  inputAccepted: boolean;
  isManualStop: boolean;
  isSilentBackgroundAbort: boolean;
  errorStatus?: number;
  errorName?: string;
}): boolean {
  if (!input.recoveryContext) return false;
  if (input.inputAccepted) return false;
  if (input.isManualStop || input.isSilentBackgroundAbort) return false;
  if (input.errorName === 'AbortError') return false;
  return input.errorStatus === 400 || input.errorStatus === 403;
}

export function applyMobileDirectDeviceSelect(
  state: MobileDirectRecoveryState,
  dev: DirectDeviceOption,
): MobileDirectRecoveryState {
  return {
    ...state,
    directDev: dev,
    directSess: null,
    composerText: '',
    directError: '',
  };
}

export function applyMobileDirectSessionSelect(
  state: MobileDirectRecoveryState,
  sess: DirectSessionOption,
): MobileDirectRecoveryState {
  return {
    ...state,
    directSess: sess,
    // Restore preserved verbatim prompt (WITHOUT `/codex ` prefix) as soon as session is chosen!
    composerText: state.recoveredPrompt || '',
    recoveredPrompt: '',
    directError: '',
  };
}

export function applyMobileDirectCancel(state: MobileDirectRecoveryState): MobileDirectRecoveryState {
  let restoredText = state.composerText;
  if (state.recoveredPrompt && state.directCmd) {
    const bgPart = state.directBg ? ' --background' : '';
    const body = needsDirectSubagentOptionEscape(state.recoveredPrompt)
      ? `-- ${state.recoveredPrompt}`
      : state.recoveredPrompt;
    restoredText = `${state.directCmd.command}${bgPart} ${body}`;
  }
  return {
    directCmd: null,
    directDev: null,
    directSess: null,
    directBg: false,
    recoveredPrompt: '',
    composerText: restoredText,
    directError: '',
  };
}

export function isDirectSubagentQueueItem(item: { metadata?: Record<string, unknown> } | null | undefined): boolean {
  const meta = item?.metadata;
  if (!meta || typeof meta !== 'object') return false;
  return Boolean(
    meta.direct_subagent_kind === DIRECT_SUBAGENT_SOURCE ||
      meta.direct_subagent ||
      meta.direct_subagent_ciphertext,
  );
}

export function formatDirectSubagentDisplay(directMeta: Record<string, unknown> | null | undefined) {
  if (!directMeta || typeof directMeta !== 'object') return null;
  const command = String(directMeta.command || '').trim();
  const deviceLabel = String(directMeta.device_name_snapshot || directMeta.device_id || '').trim();
  const isNew = directMeta.mode === 'start';
  const sessionId = String(directMeta.session_id || '').trim();
  const newTitle = isNew ? String(directMeta.title || '').trim() : '';
  const sessionTitle = String(directMeta.session_title_snapshot || '').trim();
  const sessionLabel = isNew
    ? (newTitle ? `@new:${newTitle}` : '@new')
    : sessionTitle
      ? `@${sessionTitle}`
      : sessionId
        ? `@${sessionId.length > 14 ? `${sessionId.slice(0, 12)}…` : sessionId}`
        : directMeta.mode === 'auto_resume'
          ? '@续接上一轮'
          : '@会话';
  const background = Boolean(
    directMeta.background === true || String(directMeta.execution_mode || '').toLowerCase() === 'background',
  );
  return {
    command,
    deviceLabel: deviceLabel ? `@${deviceLabel}` : '',
    sessionLabel,
    background,
    prompt: typeof directMeta.prompt === 'string' ? directMeta.prompt : null,
  };
}

export type ParsedEncryptedSubagentDone = {
  title: string;
  errorText: string;
  conclusion: string;
  fallbackBody: string;
  lockedNotice: string;
};

export function parseEncryptedSubagentDoneContent(
  rawContent: unknown,
  opts?: { locked?: boolean },
): ParsedEncryptedSubagentDone {
  const locked = Boolean(opts?.locked);
  const text = typeof rawContent === 'string' ? rawContent.trim() : '';
  const looksUndecrypted =
    locked ||
    !text ||
    text === '[加密消息]' ||
    text === '[已加密]' ||
    /^\[encrypted\b/i.test(text);
  if (looksUndecrypted) {
    return {
      title: '',
      errorText: '',
      conclusion: '',
      fallbackBody: '',
      lockedNotice: '对话尚未解锁，解锁后可查看加密完成内容。',
    };
  }

  const footerIdx = text.lastIndexOf('\n\n要看完整过程/结果：');
  const body = (footerIdx >= 0 ? text.slice(0, footerIdx) : text).trim();

  const titleMatch = body.match(/^- 标题:\s*(.+)$/m);
  const title = titleMatch ? titleMatch[1].trim() : '';

  let errorText = '';
  const errMarker = '【原始终止错误】\n';
  const errIdx = body.indexOf(errMarker);
  if (errIdx >= 0) {
    const rest = body.slice(errIdx + errMarker.length);
    const nextSection = rest.search(/\n【|\n\n/);
    const rawErr = (nextSection >= 0 ? rest.slice(0, nextSection) : rest).trim();
    if (rawErr) {
      try {
        const parsed = JSON.parse(rawErr) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          errorText = String(parsed.message || parsed.code || rawErr).trim();
        } else {
          errorText = rawErr;
        }
      } catch {
        errorText = rawErr;
      }
    }
  }

  let conclusion = '';
  const concMatch = body.match(/【它的结论[^】]*】\n([\s\S]*)$/);
  if (concMatch) {
    conclusion = concMatch[1].trim();
  }

  let fallbackBody = '';
  if (!conclusion) {
    const lines = body.split('\n');
    const stripped =
      lines.length > 1 && lines[0].startsWith('【子 agent 完成')
        ? lines.slice(1).join('\n').trim()
        : body;
    fallbackBody = stripped || body;
  }

  return {
    title,
    errorText,
    conclusion,
    fallbackBody,
    lockedNotice: '',
  };
}
