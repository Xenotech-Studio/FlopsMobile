import {
  createThinkingHeartbeatController,
  isValidThinkingOutputEvent,
} from '../src/utils/thinkingHeartbeatState';

describe('thinkingHeartbeatState (Mobile)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('waits 1s on round 1 and tool follow-up round; fast turns cause zero flicker', () => {
    const seen: Array<string | null> = [];
    const ctrl = createThinkingHeartbeatController({
      onChange: (text) => seen.push(text),
    });

    const call1 = { run_id: 'r1', request_id: 'q1', step: 1, attempt: 1 };
    const call2 = { run_id: 'r1', request_id: 'q2', step: 2, attempt: 1 };

    // Fast round 1 (500ms) -> zero flicker.
    ctrl.beginRun();
    ctrl.onEvent({ type: 'llm_call_start', llm_call: call1 });
    jest.advanceTimersByTime(500);
    ctrl.onEvent({ type: 'tool_call_start', name: 'get_time', llm_call: call1 });
    jest.advanceTimersByTime(1500);
    expect(seen).toEqual([]);

    ctrl.onEvent({ type: 'llm_call_end', llm_call: call1 });
    ctrl.onEvent({ type: 'step_complete', llm_call: call1 });

    // Slow round 2 -> hidden until 1000ms, then animates at 0.5s, hides immediately on text.
    ctrl.onEvent({ type: 'llm_call_start', llm_call: call2 });
    ctrl.onEvent({ type: 'prefill_progress', text: 'Thinking', elapsed_ms: 0, llm_call: call2 });
    jest.advanceTimersByTime(500);
    ctrl.onEvent({ type: 'prefill_progress', text: 'Thinking .', elapsed_ms: 500, llm_call: call2 });
    expect(seen).toEqual([]);

    jest.advanceTimersByTime(500);
    expect(seen).toEqual(['Thinking .']);
    ctrl.onEvent({ type: 'prefill_progress', text: 'Thinking ..', elapsed_ms: 1000, llm_call: call2 });
    expect(seen).toEqual(['Thinking .', 'Thinking ..']);

    ctrl.onEvent({ content: 'Answer', done: false, llm_call: call2 });
    expect(seen).toEqual(['Thinking .', 'Thinking ..', null]);
  });

  test('ignores empty/usage frames, late heartbeats, and replayed ticks; calibrates resume via elapsed_ms', () => {
    const seen: Array<string | null> = [];
    const ctrl = createThinkingHeartbeatController({
      onChange: (text) => seen.push(text),
    });

    expect(isValidThinkingOutputEvent({ content: '', done: false })).toBe(false);
    expect(isValidThinkingOutputEvent({ type: 'thinking_delta', content: '' })).toBe(false);
    expect(isValidThinkingOutputEvent({ type: 'usage' })).toBe(false);
    expect(isValidThinkingOutputEvent({ type: 'thinking_delta', content: 'x' })).toBe(true);

    const call2 = { run_id: 'r2', request_id: 'q2', step: 2, attempt: 1 };
    ctrl.beginRun({ resume: true });
    ctrl.onEvent({ type: 'prefill_progress', text: 'Thinking ...', elapsed_ms: 3000, llm_call: call2 }, { replayed: true });
    jest.advanceTimersByTime(2000);
    expect(seen).toEqual([]);

    // Live tick with elapsed_ms >= 1000 shows immediately.
    ctrl.onEvent({ type: 'prefill_progress', text: 'Thinking ..', elapsed_ms: 1800, llm_call: call2 }, { replayed: false });
    expect(seen).toEqual(['Thinking ..']);

    // Retry & dispose clean up cleanly.
    ctrl.onEvent({ type: 'llm_retrying', llm_call: call2 });
    expect(seen).toEqual(['Thinking ..', null]);
    ctrl.onEvent({ type: 'prefill_progress', text: 'Thinking ...', elapsed_ms: 2500, llm_call: call2 });
    expect(ctrl.getSnapshot().visible).toBe(false);
    ctrl.dispose();
  });
});
