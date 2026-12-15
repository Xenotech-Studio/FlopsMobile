/**
 * Mobile TypeScript mirror of `flops-chat-ui/directSubagent.js`.
 * Must stay in 3-way parity with `backend/agent/tools/direct_subagent.py` and
 * `flops-chat-ui/directSubagent.js`.
 */

export const DIRECT_SUBAGENT_SOURCE = 'direct_subagent_slash';
export const DIRECT_SUBAGENT_CALL_ID_SUFFIX = '_flops_direct_subagent';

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
  device_id: string;
  device_name_snapshot?: string;
  mode: 'start' | 'continue';
  session_id?: string;
  session_title_snapshot?: string;
  cwd?: string;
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
  if (!q || 'new'.includes(q) || '新建'.includes(q)) {
    options.push({
      key: '__new__',
      isNew: true,
      session_id: '',
      title: null,
      primaryLabel: '@new',
      secondaryLabel: defaultCwd ? `新建会话 · ${compactCwdLabel(defaultCwd)}` : '新建会话',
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
  hasAttachments?: boolean;
}): { ok: true; direct_subagent: DirectSubagentPayload; displayMessage: string } | { ok: false; error: string } {
  const { command, device, session, rawPrompt, hasAttachments = false } = input;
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
    return { ok: false, error: '所选会话 ID 非法，请重新选择已有会话或 @new。' };
  }
  if (!session.isNew && (session.cwd_unknown || session.selectable === false)) {
    return {
      ok: false,
      error: session.disabledReason || '该外部会话未记录原始工作目录（cwd_unknown），为避免在错误仓库执行，暂不支持直接续聊；请使用 @new 新建。',
    };
  }
  const promptStr = typeof rawPrompt === 'string' ? rawPrompt : '';
  if (!promptStr.trim()) {
    return { ok: false, error: `正文不能为空：请输入要直接发送给 ${command.label} 的原始指令。` };
  }

  const deviceNameSnap = String(device.device_name || device.device_id).trim();
  const mode = session.isNew ? 'start' : 'continue';
  const direct_subagent: DirectSubagentPayload = {
    version: 1,
    command: command.command,
    agent_type: command.agent_type,
    device_id: device.device_id,
    device_name_snapshot: deviceNameSnap,
    mode,
    prompt: promptStr,
  };
  if (mode === 'continue') {
    direct_subagent.session_id = session.session_id;
    if (session.title && session.title.trim()) {
      direct_subagent.session_title_snapshot = session.title.trim();
    }
  }
  if (session.cwd && session.cwd.trim()) {
    direct_subagent.cwd = session.cwd.trim();
  }

  const sessionToken = session.isNew ? 'new' : (session.title && session.title.trim()) || session.session_id;
  const displayMessage = `${command.command} @${deviceNameSnap} @${sessionToken}\n${promptStr}`;
  return { ok: true, direct_subagent, displayMessage };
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
  const sessionTitle = String(directMeta.session_title_snapshot || '').trim();
  const sessionLabel = isNew
    ? '@new'
    : sessionTitle
      ? `@${sessionTitle}`
      : sessionId
        ? `@${sessionId.length > 14 ? `${sessionId.slice(0, 12)}…` : sessionId}`
        : '@会话';
  return {
    command,
    deviceLabel: deviceLabel ? `@${deviceLabel}` : '',
    sessionLabel,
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
