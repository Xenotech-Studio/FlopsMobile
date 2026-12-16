import { nativeDecrypt, decryptNativeEnvelope } from '../test-support/flopsRefsTestSetup';
import wire from '../test-support/flops-refs-wire.json';
import { aesGcmEncrypt, base64ToBytes, bytesToBase64, decryptMessageLocal } from '../src/lib/srp';
import {
  DIRECT_SUBAGENT_COMMANDS,
  buildDirectSessionOptions,
  buildDirectSubagentAutoResumeRecoveryText,
  buildDirectSubagentSubmission,
  detectDirectSubagentCommand,
  extractPreviousTurnDirectSubagentTarget,
  filterAndSortDirectDevices,
  formatDirectSubagentDisplay,
  isDirectSubagentQueueItem,
  matchDirectSubagentCommands,
  parseDirectSubagentAutoResumeShortcut,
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
    expect(opts[0]).toMatchObject({ isNew: true, primaryLabel: '@new', cwd: '/repo/ws' });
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
      session: opts[0],
      rawPrompt: exactPrompt,
    });
    expect(submission.ok).toBe(true);
    if (submission.ok) {
      expect(submission.direct_subagent.prompt).toBe(exactPrompt);
      expect(submission.direct_subagent.device_id).toBe('dev-1');
      expect(submission.direct_subagent.mode).toBe('start');
      expect(submission.direct_subagent.background).toBe(false);
      expect(submission.direct_subagent.execution_mode).toBe('foreground');
    }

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
});
