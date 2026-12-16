import { nativeDecrypt, decryptNativeEnvelope } from '../test-support/flopsRefsTestSetup';
import fs from 'node:fs';
import path from 'node:path';
import wire from '../test-support/flops-refs-wire.json';
import { aesGcmEncrypt, base64ToBytes, bytesToBase64, decryptMessageLocal } from '../src/lib/srp';
import { enqueueSendQueue, streamChatV2Loop, type Session } from '../src/api';
import { getStoredKUser } from '../src/lib/kUserStorage';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
import { discardInput, listInputs, retainInput } from '../src/utils/inputOutbox';
import {
  DIRECT_SUBAGENT_COMMANDS,
  applyMobileDirectCancel,
  applyMobileDirectDeviceSelect,
  applyMobileDirectSessionSelect,
  beginMobileAutoResumeRecovery,
  buildDirectSessionOptions,
  buildDirectSubagentAutoResumeRecoveryText,
  buildDirectSubagentAutoResumeSubmission,
  buildDirectSubagentSubmission,
  detectDirectSubagentCommand,
  extractMobileAutoResumeRecoveryContext,
  extractPreviousTurnDirectSubagentTarget,
  filterAndSortDirectDevices,
  formatDirectSubagentDisplay,
  isDirectSubagentQueueItem,
  isDirectSubagentTurnBoundary,
  matchDirectSubagentCommands,
  openMobileDirectDevicePicker,
  parseDirectSubagentAutoResumeShortcut,
  shouldMobileRecoverDirectRejection,
  validateDirectSubagentTitle,
} from '../src/chat/directSubagent';

const key = base64ToBytes(wire.key_base64);
const encrypt = (value: unknown) =>
  bytesToBase64(aesGcmEncrypt(new TextEncoder().encode(JSON.stringify(value)), key));

beforeEach(() => nativeDecrypt.mockReset().mockReturnValue(null));

describe('FlopsMobile directSubagent helpers', () => {
  test('matches /codex, /cc, /cursor, /agy without leaking unrelated agents', () => {
    expect(DIRECT_SUBAGENT_COMMANDS.map(c => c.command)).toEqual(['/codex', '/cc', '/cursor', '/agy']);
    expect(matchDirectSubagentCommands('c').map(c => c.agent_type)).toEqual(['codex', 'claude', 'cursor']);
    expect(matchDirectSubagentCommands('a').map(c => c.agent_type)).toEqual(['agy']);
    expect(detectDirectSubagentCommand('/cc @mac @new hello')?.agent_type).toBe('claude');
    expect(detectDirectSubagentCommand('/agy')?.agent_type).toBe('agy');
    expect(detectDirectSubagentCommand('/unknown hi')).toBeNull();
  });

  test('ranks devices online-first & disambiguates duplicate names while keeping stable device_id', () => {
    const ranked = filterAndSortDirectDevices(
      [
        { device_id: 'dev_bbb222', device_name: 'MacBook', online: false, capabilities: ['executor.codex.agent'] },
        { device_id: 'dev_aaa111', device_name: 'MacBook', online: true, capabilities: ['executor.codex.agent'] },
        { device_id: 'dev_ccc333@shared:u2', device_name: 'LabBox', online: true, shared: true, capabilities: ['executor.codex.agent'] },
      ],
      'codex',
      '',
      { defaultExecutorId: 'dev_ccc333@shared:u2' },
    );
    expect(ranked[0].device_id).toBe('dev_ccc333@shared:u2');
    expect(ranked[0].shared).toBe(true);
    expect(ranked[1].device_id).toBe('dev_aaa111');
    expect(ranked[1].disambiguator).toBe('aaa111');
    expect(ranked[2].disambiguator).toBe('bbb222');
    expect(ranked[1].display_label).not.toBe(ranked[2].display_label);
  });

  test('builds honest session options without fabricating titles and preserves prompt byte-for-byte', () => {
    const opts = buildDirectSessionOptions({
      default_cwd: '/repo/ws',
      sessions: [
        { session_id: 'agy-1', prompt_preview: 'Analyze AGY', cwd: '', running: true },
        { session_id: 'agy-2', title: 'Explicit Title', cwd: '/repo' },
      ],
    });
    expect(opts[0]).toMatchObject({ isNew: true, primaryLabel: '@new:预期标题', cwd: '/repo/ws' });
    expect(opts[1]).toMatchObject({ isNew: false, session_id: 'agy-1', title: null, cwd_unknown: true, selectable: false });
    expect(opts[2]).toMatchObject({ isNew: false, session_id: 'agy-2', title: 'Explicit Title', cwd_unknown: false, selectable: true });

    // Unknown-cwd external session MUST NOT silently submit
    const blockedUnknown = buildDirectSubagentSubmission({
      command: DIRECT_SUBAGENT_COMMANDS[3],
      device: {
        device_id: 'dev-1',
        device_name: 'MyMac',
        disambiguator: '',
        display_label: 'MyMac',
        online: true,
        shared: false,
        supported: true,
        selectable: true,
        isDefault: false,
        workspace_root: '/repo/ws',
        capabilities: ['executor.agy.agent'],
        disabledReason: '',
      },
      session: opts[1],
      rawPrompt: 'should be blocked',
    });
    expect(blockedUnknown.ok).toBe(false);

    const exactPrompt = '  line 1 @foo /bar\n`code`\nline 3  ';
    // New session without explicit title MUST be blocked cleanly (never fabricates title from prompt!)
    const blockedNoTitle = buildDirectSubagentSubmission({
      command: DIRECT_SUBAGENT_COMMANDS[3],
      device: {
        device_id: 'dev-1',
        device_name: 'MyMac',
        disambiguator: '',
        display_label: 'MyMac',
        online: true,
        shared: false,
        supported: true,
        selectable: true,
        isDefault: false,
        workspace_root: '/repo/ws',
        capabilities: ['executor.agy.agent'],
        disabledReason: '',
      },
      session: opts[0],
      rawPrompt: exactPrompt,
    });
    expect(blockedNoTitle.ok).toBe(false);
    expect(validateDirectSubagentTitle('  排查 OAuth 回调  ')).toEqual({ ok: true, title: '排查 OAuth 回调' });
    expect(validateDirectSubagentTitle('   ').ok).toBe(false);
    expect(validateDirectSubagentTitle('a\nb').ok).toBe(false);

    const submission = buildDirectSubagentSubmission({
      command: DIRECT_SUBAGENT_COMMANDS[3],
      device: {
        device_id: 'dev-1',
        device_name: 'MyMac',
        disambiguator: '',
        display_label: 'MyMac',
        online: true,
        shared: false,
        supported: true,
        selectable: true,
        isDefault: false,
        workspace_root: '/repo/ws',
        capabilities: ['executor.agy.agent'],
        disabledReason: '',
      },
      session: { ...opts[0], title: '排查 OAuth 回调' },
      rawPrompt: exactPrompt,
    });
    expect(submission.ok).toBe(true);
    if (submission.ok) {
      expect(submission.direct_subagent.prompt).toBe(exactPrompt);
      expect(submission.direct_subagent.device_id).toBe('dev-1');
      expect(submission.direct_subagent.mode).toBe('start');
      expect(submission.direct_subagent.title).toBe('排查 OAuth 回调');
      expect(submission.direct_subagent.background).toBe(false);
      expect(submission.direct_subagent.execution_mode).toBe('foreground');
      expect(submission.displayMessage).toContain('@new:排查 OAuth 回调\n');
    }
    expect(
      formatDirectSubagentDisplay({
        command: '/agy',
        device_name_snapshot: 'MyMac',
        mode: 'start',
        title: '排查 OAuth 回调',
        prompt: 'body',
      }),
    ).toMatchObject({ sessionLabel: '@new:排查 OAuth 回调' });

    // Bare `/` returns all 4 commands, auto-resume shortcut parses foreground vs --background without swallowing body flags
    expect(matchDirectSubagentCommands('').map((c) => c.command)).toEqual(['/codex', '/cc', '/cursor', '/agy']);
    const scFg = parseDirectSubagentAutoResumeShortcut('/codex explain --background flag');
    expect(scFg).toMatchObject({ background: false, rawPrompt: 'explain --background flag' });
    const scBg = parseDirectSubagentAutoResumeShortcut('/codex --background run tests');
    expect(scBg).toMatchObject({ background: true, rawPrompt: 'run tests' });
    expect(buildDirectSubagentAutoResumeRecoveryText({ command: '/codex', rawPrompt: '修复测试' })).toEqual({
      text: '/codex @ 修复测试',
      caretOffset: 8,
    });
    const prevHit = extractPreviousTurnDirectSubagentTarget(
      [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          blocks: [
            {
              type: 'tool',
              tool_name: 'subagent_start',
              arguments: JSON.stringify({ agent_type: 'codex', device_id: 'dev-1', cwd: '/repo/ws' }),
              result: { ok: true, agent_type: 'codex', device_id: 'dev-1', session_id: 'codex-m1', cwd: '/repo/ws' },
            },
          ],
        },
      ],
      'codex',
    );
    expect(prevHit).toMatchObject({ ok: true, device_id: 'dev-1', session_id: 'codex-m1' });
    expect(extractPreviousTurnDirectSubagentTarget([], 'codex')).toMatchObject({ ok: false, code: 'no_previous_turn_session' });
  });

  test('blocks incomplete direct slash commands and identifies queued direct items', () => {
    expect(buildDirectSubagentSubmission({ command: null, device: null, session: null, rawPrompt: '' }).ok).toBe(false);
    expect(
      buildDirectSubagentSubmission({
        command: DIRECT_SUBAGENT_COMMANDS[1],
        device: null,
        session: null,
        rawPrompt: 'hi',
      }).ok,
    ).toBe(false);
    expect(
      buildDirectSubagentSubmission({
        command: DIRECT_SUBAGENT_COMMANDS[3],
        device: {
          device_id: 'd1',
          device_name: 'Mac',
          disambiguator: '',
          display_label: 'Mac',
          online: true,
          shared: false,
          supported: true,
          selectable: true,
          isDefault: false,
          workspace_root: '/ws',
          capabilities: ['executor.agy.agent'],
          disabledReason: '',
        },
        session: {
          key: '__new__',
          isNew: true,
          session_id: '',
          title: null,
          primaryLabel: '@new',
          secondaryLabel: '新建会话',
          cwd: '/ws',
          running: false,
          source: 'new',
          updated_at: '',
        },
        rawPrompt: '   \n ',
      }).ok,
    ).toBe(false);
    expect(isDirectSubagentQueueItem({ metadata: { direct_subagent_kind: 'direct_subagent_slash' } })).toBe(true);
    expect(isDirectSubagentQueueItem({ metadata: { direct_subagent_ciphertext: 'ct' } })).toBe(true);
    expect(isDirectSubagentQueueItem({ metadata: {} })).toBe(false);
  });

  test('decryptMessageLocal decrypts metadata.direct_subagent_ciphertext & fails closed on wrong/missing key', () => {
    nativeDecrypt.mockImplementation(decryptNativeEnvelope);
    const ds = {
      version: 1,
      command: '/codex',
      agent_type: 'codex',
      device_id: 'dev-1',
      device_name_snapshot: 'Mac',
      mode: 'start',
      prompt: 'mobile secret prompt',
    };
    const ct = encrypt(ds);
    const stored = {
      role: 'user',
      content_ciphertext: encrypt('/codex @Mac @new\nmobile secret prompt'),
      metadata: {
        direct_subagent_ciphertext: ct,
        direct_subagent_kind: 'direct_subagent_slash',
      },
    };
    const dec = decryptMessageLocal(stored, key) as Record<string, unknown>;
    const meta = dec.metadata as Record<string, unknown>;
    expect(meta.direct_subagent).toEqual(ds);
    expect(meta.direct_subagent_ciphertext).toBeUndefined();
    expect(formatDirectSubagentDisplay(meta.direct_subagent as Record<string, unknown>)).toEqual({
      command: '/codex',
      deviceLabel: '@Mac',
      sessionLabel: '@new',
      background: false,
      prompt: 'mobile secret prompt',
    });

    const wrong = decryptMessageLocal(stored, new Uint8Array(32).fill(9)) as Record<string, unknown>;
    const wmeta = wrong.metadata as Record<string, unknown>;
    expect(wmeta.direct_subagent).toBeUndefined();
    expect(wmeta.direct_subagent_decryption_error).toBe('decrypt_failed');
    expect(wmeta.direct_subagent_ciphertext).toBe(ct);

    const missing = decryptMessageLocal(stored, null) as Record<string, unknown>;
    expect((missing.metadata as Record<string, unknown>).direct_subagent_decryption_error).toBe('missing_key');
  });

  test('mobile auto-resume recovery keeps device list non-empty, preserves prompt without /codex prefix, and aligns turn boundaries', () => {
    const rawDevices = [
      { device_id: 'dev-1', device_name: 'MyMac', online: true, capabilities: ['executor.codex.agent'] },
      { device_id: 'dev-2', device_name: 'LinuxBox', online: true, capabilities: ['executor.codex.agent'] },
    ];
    const shortcut = parseDirectSubagentAutoResumeShortcut('/codex fix auth bug');
    expect(shortcut).not.toBeNull();

    // 1. Recovery MUST clear composer filter text so ALL accessible devices appear (NOT 0!)
    const rec = beginMobileAutoResumeRecovery({
      command: shortcut!.command,
      background: shortcut!.background,
      rawPrompt: shortcut!.rawPrompt,
      errorMessage: '上一轮未调用 codex',
    });
    expect(rec.composerText).toBe('');
    expect(rec.recoveredPrompt).toBe('fix auth bug');
    const ranked = filterAndSortDirectDevices(rawDevices, rec.directCmd!.agent_type, rec.composerText);
    expect(ranked.length).toBe(2);

    // 2. Selecting device clears only search filter, keeping recoveredPrompt intact
    const myMac = ranked.find((d) => d.device_id === 'dev-1')!;
    const afterDev = applyMobileDirectDeviceSelect({ ...rec, composerText: 'My' }, myMac);
    expect(afterDev.directDev?.device_id).toBe('dev-1');
    expect(afterDev.composerText).toBe('');
    expect(afterDev.recoveredPrompt).toBe('fix auth bug');

    // 3. Selecting session restores verbatim prompt WITHOUT `/codex ` prefix!
    const sessOpts = buildDirectSessionOptions({ default_cwd: '/repo', sessions: [] }, '');
    const afterSess = applyMobileDirectSessionSelect(afterDev, sessOpts[0]);
    expect(afterSess.directSess?.isNew).toBe(true);
    expect(afterSess.composerText).toBe('fix auth bug');
    expect(afterSess.recoveredPrompt).toBe('');

    // 4. Cancelling during recovery restores full command + escaped prompt so nothing is lost
    const recBg = beginMobileAutoResumeRecovery({
      command: DIRECT_SUBAGENT_COMMANDS[0],
      background: false,
      rawPrompt: '--background keep_me',
      errorMessage: 'offline',
    });
    const cancelled = applyMobileDirectCancel(recBg);
    expect(cancelled.directCmd).toBeNull();
    expect(cancelled.composerText).toBe('/codex -- --background keep_me');

    // 5. Auto-resume submission ALWAYS sends authoritative `mode: 'auto_resume'`
    const autoSub = buildDirectSubagentAutoResumeSubmission({
      command: DIRECT_SUBAGENT_COMMANDS[0],
      deviceNameSnapshot: 'MyMac',
      sessionId: 'codex-1',
      rawPrompt: 'continue work',
    });
    expect(autoSub.ok).toBe(true);
    if (autoSub.ok) {
      expect(autoSub.direct_subagent.mode).toBe('auto_resume');
      expect(autoSub.direct_subagent.auto_resumed).toBe(true);
      expect(autoSub.direct_subagent.device_id).toBeUndefined();
      expect(autoSub.direct_subagent.session_id).toBeUndefined();
    }

    // 6. Trigger task_event is a turn boundary; injection stays in turn; undelivered continue is rejected
    expect(isDirectSubagentTurnBoundary({ role: 'task_event', arrival: 'trigger' })).toBe(true);
    expect(isDirectSubagentTurnBoundary({ role: 'user', arrival: 'injection' })).toBe(false);
    const triggerBlocked = extractPreviousTurnDirectSubagentTarget(
      [
        { role: 'user', content: '/codex @MyMac @new run' },
        {
          role: 'assistant',
          blocks: [{ type: 'tool', tool_name: 'subagent_start', arguments: JSON.stringify({ agent_type: 'codex', device_id: 'dev-1' }), result: { ok: true, agent_type: 'codex', device_id: 'dev-1', session_id: 'sid-1', cwd: '/repo' } }],
        },
        { role: 'task_event', arrival: 'trigger', content: 'done' },
        { role: 'assistant', content: 'summary' },
      ],
      'codex',
    );
    expect(triggerBlocked.ok).toBe(false);

    // 7. Same-agent subagent_done trigger with authoritative device_id + session_id IS resumable;
    //    missing device_id, wrong agent, ordinary follow-up, and multi-target batch are strictly rejected!
    const doneHit = extractPreviousTurnDirectSubagentTarget(
      [
        {
          role: 'task_event',
          arrival: 'trigger',
          task_event: {
            kind: 'subagent_done',
            subagent_kind: 'agy',
            session_id: 'agy-mobile-1',
            device_id: 'dev-1',
            device_name: 'MyMac',
            title: '移动端排查',
            status: 'done',
            agent_ok: true,
          },
        },
        { role: 'assistant', content: '已完成' },
      ],
      'agy',
    );
    expect(doneHit.ok).toBe(true);
    if (doneHit.ok) {
      expect(doneHit.device_id).toBe('dev-1');
      expect(doneHit.session_id).toBe('agy-mobile-1');
      expect(doneHit.session_title_snapshot).toBe('移动端排查');
    }

    const doneMissingDev = extractPreviousTurnDirectSubagentTarget(
      [
        {
          role: 'task_event',
          arrival: 'trigger',
          task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-mobile-1', status: 'done', agent_ok: true },
        },
      ],
      'agy',
    );
    expect(doneMissingDev.ok).toBe(false);

    const doneWrongAgent = extractPreviousTurnDirectSubagentTarget(
      [
        {
          role: 'task_event',
          arrival: 'trigger',
          task_event: { kind: 'subagent_done', subagent_kind: 'codex', session_id: 'codex-1', device_id: 'dev-1', status: 'done', agent_ok: true },
        },
      ],
      'agy',
    );
    expect(doneWrongAgent.ok).toBe(false);

    const doneMultiBatch = extractPreviousTurnDirectSubagentTarget(
      [
        { role: 'task_event', arrival: 'trigger', task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-1', device_id: 'dev-1', status: 'done', agent_ok: true } },
        { role: 'task_event', arrival: 'trigger', task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-2', device_id: 'dev-1', status: 'done', agent_ok: true } },
      ],
      'agy',
    );
    expect(doneMultiBatch.ok).toBe(false);

    // c093ed75 regressions: encrypted title extraction, failed/unknown refusal, mid-turn injection ambiguity, wake=false boundary
    const encDoneTitle = extractPreviousTurnDirectSubagentTarget(
      [
        {
          role: 'task_event',
          arrival: 'trigger',
          content: '【子 agent 完成】\n- 标题: Mobile 加密标题\n\n【它的结论】\n完成',
          task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-enc-m1', device_id: 'dev-1', status: 'done', agent_ok: true, encrypted_content_only: true },
        },
      ],
      'agy',
    );
    expect(encDoneTitle.ok).toBe(true);
    if (encDoneTitle.ok) expect(encDoneTitle.session_title_snapshot).toBe('Mobile 加密标题');

    const encFailedRefused = extractPreviousTurnDirectSubagentTarget(
      [
        {
          role: 'task_event',
          arrival: 'trigger',
          task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-enc-bad', device_id: 'dev-1', status: 'failed', agent_ok: false, encrypted_content_only: true },
        },
      ],
      'agy',
    );
    expect(encFailedRefused.ok).toBe(false);

    const deliveryUnknownRefused = extractPreviousTurnDirectSubagentTarget(
      [
        {
          role: 'task_event',
          arrival: 'trigger',
          task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-unk', device_id: 'dev-1', status: 'done', agent_ok: true, delivery: { status: 'unknown' } },
        },
      ],
      'agy',
    );
    expect(deliveryUnknownRefused.ok).toBe(false);

    const midTurnInjectAmbiguous = extractPreviousTurnDirectSubagentTarget(
      [
        { role: 'task_event', arrival: 'trigger', task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-f1', device_id: 'dev-1', status: 'done', agent_ok: true } },
        {
          role: 'assistant',
          blocks: [
            { type: 'task_event', arrival: 'injection', task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-f2', device_id: 'dev-1', status: 'done', agent_ok: true } },
          ],
        },
      ],
      'agy',
    );
    expect(midTurnInjectAmbiguous.ok).toBe(false);
    if (!midTurnInjectAmbiguous.ok) expect(midTurnInjectAmbiguous.code).toBe('previous_turn_ambiguous');

    const wakeBoundaryMsgs = [
      { role: 'task_event', arrival: 'trigger', task_event: { kind: 'subagent_done', subagent_kind: 'codex', session_id: 'codex-q1', device_id: 'dev-1', status: 'done', agent_ok: true, wake: false } },
      { role: 'task_event', arrival: 'trigger', task_event: { kind: 'subagent_done', subagent_kind: 'agy', session_id: 'agy-w2', device_id: 'dev-1', status: 'done', agent_ok: true } },
      { role: 'assistant', content: 'done' },
    ];
    expect(extractPreviousTurnDirectSubagentTarget(wakeBoundaryMsgs, 'codex').ok).toBe(false);
    const wakeAgyRes = extractPreviousTurnDirectSubagentTarget(wakeBoundaryMsgs, 'agy');
    expect(wakeAgyRes.ok).toBe(true);
    if (wakeAgyRes.ok) expect(wakeAgyRes.session_id).toBe('agy-w2');

    const undeliveredContinue = extractPreviousTurnDirectSubagentTarget(
      [
        { role: 'user', content: '/codex @MyMac @bad-sid retry' },
        {
          role: 'assistant',
          blocks: [{ type: 'tool', tool_name: 'subagent_continue', arguments: JSON.stringify({ agent_type: 'codex', device_id: 'dev-1', session_id: 'bad-sid' }), result: { ok: false, success: false, agent_type: 'codex', device_id: 'dev-1', error: 'session_not_found', delivery: { status: 'not_delivered' } } }],
        },
      ],
      'codex',
    );
    expect(undeliveredContinue.ok).toBe(false);
  });

  test('Round 2 3A: tapping device picker after typing prompt preserves prompt and lists ALL devices', () => {
    const rawDevices = [
      { device_id: 'dev-1', device_name: 'MyMac', online: true, capabilities: ['executor.codex.agent'] },
      { device_id: 'dev-2', device_name: 'LinuxBox', online: true, capabilities: ['executor.codex.agent'] },
    ];
    // User picked `/codex` chip, then typed a normal prompt `fix auth bug`
    const initial = {
      directCmd: DIRECT_SUBAGENT_COMMANDS[0],
      directDev: null,
      directSess: null,
      directBg: false,
      recoveredPrompt: '',
      composerText: 'fix auth bug',
      directError: '',
    };
    // Tapping "输入 @ 或点此选设备…" MUST move prompt into recoveredPrompt and clear composer filter
    const opened = openMobileDirectDevicePicker(initial);
    expect(opened.recoveredPrompt).toBe('fix auth bug');
    expect(opened.composerText).toBe('');
    const ranked = filterAndSortDirectDevices(rawDevices, opened.directCmd!.agent_type, opened.composerText);
    expect(ranked.length).toBe(2);

    // Selecting device + session restores exact verbatim prompt
    const afterDev = applyMobileDirectDeviceSelect(opened, ranked[0]);
    expect(afterDev.recoveredPrompt).toBe('fix auth bug');
    const sessOpts = buildDirectSessionOptions({ default_cwd: '/repo', sessions: [] }, '');
    const afterSess = applyMobileDirectSessionSelect(afterDev, sessOpts[0]);
    expect(afterSess.composerText).toBe('fix auth bug');
    expect(afterSess.recoveredPrompt).toBe('');

    // Explicit `@mac` typed before tapping picker stays as filter text (not treated as prompt)
    const openedWithAt = openMobileDirectDevicePicker({
      ...initial,
      composerText: '@My',
    });
    expect(openedWithAt.recoveredPrompt).toBe('');
    expect(openedWithAt.composerText).toBe('@My');
    expect(filterAndSortDirectDevices(rawDevices, 'codex', openedWithAt.composerText).map(d => d.device_id)).toEqual(['dev-1']);

    // Already-recovered prompt is NOT clobbered if user taps picker again with filter text
    const openedAgain = openMobileDirectDevicePicker({
      ...initial,
      recoveredPrompt: 'original prompt',
      composerText: 'Linux',
    });
    expect(openedAgain.recoveredPrompt).toBe('original prompt');
    expect(openedAgain.composerText).toBe('Linux');
  });

  test('Round 2 3B: API HTTP 400/403 errors preserve status+code, discardInput clears outbox, and rejection guard respects input_accepted', async () => {
    const request = fetchWithDebugLog as jest.MockedFunction<typeof fetchWithDebugLog>;
    request.mockReset();
    (getStoredKUser as jest.Mock).mockResolvedValue(wire.user_key_base64);
    const session = { user_id: 'u-mobile-r2', server_base_url: 'https://example.invalid/', access_token: 'tok' } as Session;
    const autoSub = buildDirectSubagentAutoResumeSubmission({
      command: DIRECT_SUBAGENT_COMMANDS[0],
      rawPrompt: 'keep this prompt verbatim',
      background: true,
    });
    expect(autoSub.ok).toBe(true);
    if (!autoSub.ok) return;

    const ctx = extractMobileAutoResumeRecoveryContext(autoSub.direct_subagent as unknown as Record<string, unknown>);
    expect(ctx).not.toBeNull();
    expect(ctx!.command.command).toBe('/codex');
    expect(ctx!.background).toBe(true);
    expect(ctx!.rawPrompt).toBe('keep this prompt verbatim');

    // Guard decision matrix:
    expect(shouldMobileRecoverDirectRejection({ recoveryContext: ctx, inputAccepted: false, isManualStop: false, isSilentBackgroundAbort: false, errorStatus: 400 })).toBe(true);
    expect(shouldMobileRecoverDirectRejection({ recoveryContext: ctx, inputAccepted: false, isManualStop: false, isSilentBackgroundAbort: false, errorStatus: 403 })).toBe(true);
    // NEVER recover after input_accepted or on network/500/manual stop/abort
    expect(shouldMobileRecoverDirectRejection({ recoveryContext: ctx, inputAccepted: true, isManualStop: false, isSilentBackgroundAbort: false, errorStatus: 400 })).toBe(false);
    expect(shouldMobileRecoverDirectRejection({ recoveryContext: ctx, inputAccepted: false, isManualStop: false, isSilentBackgroundAbort: false, errorStatus: 500 })).toBe(false);
    expect(shouldMobileRecoverDirectRejection({ recoveryContext: ctx, inputAccepted: false, isManualStop: false, isSilentBackgroundAbort: false, errorStatus: undefined })).toBe(false);
    expect(shouldMobileRecoverDirectRejection({ recoveryContext: ctx, inputAccepted: false, isManualStop: true, isSilentBackgroundAbort: false, errorStatus: 400 })).toBe(false);
    expect(shouldMobileRecoverDirectRejection({ recoveryContext: ctx, inputAccepted: false, isManualStop: false, isSilentBackgroundAbort: false, errorStatus: 400, errorName: 'AbortError' })).toBe(false);

    // Real enqueueSendQueue preserves HTTP 400 status & X-Flops-Direct-Subagent-Code header
    request
      // requireDurableProtocol -> GET /send_queue
      .mockResolvedValueOnce({ ok: true, json: async () => ({ protocol: 2, items: [] }) } as unknown as Response)
      // fetchConversationMeta -> GET /meta
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'conv-r2', encrypted: false }) } as unknown as Response)
      // POST /send_queue -> 400 active_run_blocks_auto_resume
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        headers: { get: (h: string) => (h.toLowerCase() === 'x-flops-direct-subagent-code' ? 'active_run_blocks_auto_resume' : null) },
        json: async () => ({ detail: '当前对话有正在执行的任务，无法自动续接上一轮。' }),
      } as unknown as Response);

    const cmid = 'cmid-r2-queue-400';
    let caughtQueueErr: (Error & { status?: number; directSubagentCode?: string }) | null = null;
    try {
      await enqueueSendQueue(session, 'conv-r2', autoSub.displayMessage, [], cmid, autoSub.direct_subagent as unknown as Record<string, unknown>);
    } catch (e) {
      caughtQueueErr = e as Error & { status?: number; directSubagentCode?: string };
    }
    expect(caughtQueueErr).not.toBeNull();
    expect(caughtQueueErr!.status).toBe(400);
    expect(caughtQueueErr!.directSubagentCode).toBe('active_run_blocks_auto_resume');

    // Outbox record retained before POST is cleanly removed by discardInput
    expect((await listInputs(session, 'conv-r2')).some((i) => i.id === cmid)).toBe(true);
    await discardInput(session, cmid);
    expect((await listInputs(session, 'conv-r2')).some((i) => i.id === cmid)).toBe(false);

    // Real streamChatV2Loop preserves HTTP 403 status & header on admission rejection
    await retainInput(session, {
      id: 'cmid-r2-chat-403',
      conversationId: 'conv-r2',
      message: autoSub.displayMessage,
      flops_refs: [],
      direct_subagent: autoSub.direct_subagent as unknown as Record<string, unknown>,
      direct_input: true,
      createdAt: Date.now(),
    });
    request
      // requireDurableProtocol -> GET /send_queue
      .mockResolvedValueOnce({ ok: true, json: async () => ({ protocol: 2, items: [] }) } as unknown as Response)
      // POST /chat_v2 -> 403 device_forbidden
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: { get: (h: string) => (h.toLowerCase() === 'x-flops-direct-subagent-code' ? 'device_forbidden' : null) },
        json: async () => ({ detail: '无权访问目标设备' }),
      } as unknown as Response);
    let caughtChatErr: (Error & { status?: number; directSubagentCode?: string }) | null = null;
    try {
      await streamChatV2Loop(
        session,
        'conv-r2',
        {
          tag: 'new_message',
          client_msg_id: 'cmid-r2-chat-403',
          message: autoSub.displayMessage,
          direct_subagent: autoSub.direct_subagent as unknown as Record<string, unknown>,
        },
        () => {},
      );
    } catch (e) {
      caughtChatErr = e as Error & { status?: number; directSubagentCode?: string };
    }
    expect(caughtChatErr).not.toBeNull();
    expect(caughtChatErr!.status).toBe(403);
    expect(caughtChatErr!.directSubagentCode).toBe('device_forbidden');
    await discardInput(session, 'cmid-r2-chat-403');
    expect((await listInputs(session, 'conv-r2')).some((i) => i.id === 'cmid-r2-chat-403')).toBe(false);

    // Verify ChatScreen.tsx host wiring for both 3A and 3B
    const chatScreenSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'screens', 'ChatScreen.tsx'), 'utf8');
    expect(chatScreenSrc).toContain('onPress={handleOpenDirectDevicePicker}');
    expect(chatScreenSrc).not.toContain('onPress={() => setDirectDevicePickerOpen(true)}');
    expect(chatScreenSrc).toContain('openMobileDirectDevicePicker(');
    expect(chatScreenSrc).toContain('acceptedInputIdsRef.current.add(');
    expect((chatScreenSrc.match(/shouldMobileRecoverDirectRejection\(/g) || []).length).toBeGreaterThanOrEqual(2);
    expect((chatScreenSrc.match(/discardInput\(/g) || []).length).toBeGreaterThanOrEqual(2);
  });
});
