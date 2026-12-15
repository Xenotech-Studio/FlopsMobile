import {
  DEFAULT_MID_GEN_SEND_MODE,
  MID_GEN_SEND_MODE_BOTH_INTERJECT,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  normalizeMidGenerationSendMode,
  resolveMobileMidGenerationAction,
} from '../src/utils/midGenerationSendMode';

describe('midGenerationSendMode (Mobile parity with Web & Desktop)', () => {
  test('unset or unrecognized saved preference defaults to enter_interject', () => {
    expect(DEFAULT_MID_GEN_SEND_MODE).toBe(MID_GEN_SEND_MODE_ENTER_INTERJECT);
    expect(normalizeMidGenerationSendMode(undefined)).toBe(MID_GEN_SEND_MODE_ENTER_INTERJECT);
    expect(normalizeMidGenerationSendMode(null)).toBe(MID_GEN_SEND_MODE_ENTER_INTERJECT);
    expect(normalizeMidGenerationSendMode('')).toBe(MID_GEN_SEND_MODE_ENTER_INTERJECT);
    expect(normalizeMidGenerationSendMode('legacy')).toBe(MID_GEN_SEND_MODE_ENTER_INTERJECT);
    expect(resolveMobileMidGenerationAction(undefined)).toBe('interject');
  });

  test('all three explicit user-saved preferences are preserved without overriding', () => {
    expect(normalizeMidGenerationSendMode(MID_GEN_SEND_MODE_ENTER_QUEUE)).toBe(MID_GEN_SEND_MODE_ENTER_QUEUE);
    expect(resolveMobileMidGenerationAction(MID_GEN_SEND_MODE_ENTER_QUEUE)).toBe('queue');

    expect(normalizeMidGenerationSendMode(MID_GEN_SEND_MODE_ENTER_INTERJECT)).toBe(MID_GEN_SEND_MODE_ENTER_INTERJECT);
    expect(resolveMobileMidGenerationAction(MID_GEN_SEND_MODE_ENTER_INTERJECT)).toBe('interject');

    expect(normalizeMidGenerationSendMode(MID_GEN_SEND_MODE_BOTH_INTERJECT)).toBe(MID_GEN_SEND_MODE_BOTH_INTERJECT);
    expect(resolveMobileMidGenerationAction(MID_GEN_SEND_MODE_BOTH_INTERJECT)).toBe('interject');
  });
});
