import {
  baseTaskDay,
  civilDayKey,
  instantToPickerDate,
  mergePickerDate,
  parseUserInstant,
  userInstantParts,
} from '../src/utils/userTime';

describe('identity timezone primitives', () => {
  test('legacy naive values are Shanghai and epoch values retain their instant', () => {
    expect(parseUserInstant('2026-01-01T00:30:00')?.toISOString()).toBe('2025-12-31T16:30:00.000Z');
    expect(parseUserInstant(1767227400000)?.getTime()).toBe(1767227400000);
    expect(parseUserInstant(1767227400)?.getTime()).toBe(1767227400000);
  });

  test('the same instant has different user-local task days', () => {
    const now = new Date('2026-01-01T07:30:00Z');
    expect(civilDayKey(baseTaskDay('Asia/Shanghai', now))).toBe('2026-01-01');
    expect(civilDayKey(baseTaskDay('America/Los_Angeles', now))).toBe('2025-12-31');
  });

  test('native picker wall time resolves through the selected IANA zone and DST', () => {
    const zone = 'America/Los_Angeles';
    const base = new Date('2026-03-08T09:30:00Z'); // 01:30 before spring-forward
    const picker = instantToPickerDate(base, zone)!;
    picker.setHours(2, 30, 0, 0);
    const merged = mergePickerDate(base, picker, 'time', zone)!;
    expect(merged.toISOString()).toBe('2026-03-08T10:30:00.000Z');
    expect(userInstantParts(merged, zone)?.hour).toBe(3);
  });
});
