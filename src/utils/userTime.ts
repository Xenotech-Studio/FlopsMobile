/**
 * Mobile adapter for the shared FlowTask timezone primitives.
 *
 * Absolute timestamps stay as UTC/epoch values. Historic ISO strings without
 * an offset are parsed as Asia/Shanghai wall clocks by flowtask-core. Calendar
 * days are UTC-noon tokens whose epoch is intentionally not persisted.
 */

export const LEGACY_NAIVE_TIME_ZONE = 'Asia/Shanghai';
export const DEFAULT_USER_TIME_ZONE = LEGACY_NAIVE_TIME_ZONE;

export type CivilDateParts = { year: number; month: number; day: number };
export type UserInstantParts = CivilDateParts & {
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
};

type SharedTime = {
  normalizeTimeZone: (value: unknown, fallback?: string) => string;
  configureTimeZoneGetter: (getter?: () => string) => void;
  parseInstant: (value: unknown) => Date | null;
  civilDate: (year: number, monthIndex: number, day: number) => Date;
  civilDateParts: (value: unknown) => CivilDateParts | null;
  civilDateFromInstant: (value: unknown, timeZone?: string) => Date | null;
  todayCivilDate: (timeZone?: string, now?: Date) => Date;
  civilDayKey: (value: unknown) => string;
  addCivilDays: (value: unknown, days: number) => Date | null;
  instantParts: (value: unknown, timeZone?: string) => UserInstantParts | null;
  zonedWallTimeToDate: (parts: Partial<UserInstantParts> & CivilDateParts, timeZone?: string) => Date;
  endOfCivilDayIso: (value: unknown, timeZone?: string) => string | null;
  formatInstant: (
    value: unknown,
    locale?: string,
    options?: Intl.DateTimeFormatOptions,
    timeZone?: string,
  ) => string;
};

const shared = require('../flowtask-core/utils/timezone.js') as SharedTime;

export const configureCoreTimeZoneGetter = shared.configureTimeZoneGetter;
export const parseUserInstant = shared.parseInstant;
export const civilDate = shared.civilDate;
export const civilDateParts = shared.civilDateParts;
export const civilDateFromInstant = shared.civilDateFromInstant;
export const todayCivilDate = shared.todayCivilDate;
export const civilDayKey = shared.civilDayKey;
export const addCivilDays = shared.addCivilDays;
export const userInstantParts = shared.instantParts;

export function normalizeUserTimeZone(value: unknown): string {
  return shared.normalizeTimeZone(value, DEFAULT_USER_TIME_ZONE);
}

/** Validate user input without silently turning a typo into the default. */
export function requireUserTimeZone(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('请输入 IANA 时区，例如 Asia/Shanghai。');
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone || raw;
  } catch {
    throw new Error('请输入有效的 IANA 时区，例如 Asia/Shanghai。');
  }
}

export function formatUserInstant(
  value: unknown,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
  locale = 'zh-CN',
): string {
  return shared.formatInstant(value, locale, options, normalizeUserTimeZone(timeZone));
}

export function endOfUserDay(value: unknown, timeZone: string): Date | null {
  const iso = shared.endOfCivilDayIso(value, normalizeUserTimeZone(timeZone));
  return iso ? shared.parseInstant(iso) : null;
}

/** Convert an absolute instant to a host-local shell used only by native pickers. */
export function instantToPickerDate(value: unknown, timeZone: string): Date | null {
  const parts = shared.instantParts(value, normalizeUserTimeZone(timeZone));
  if (!parts) return null;
  return new Date(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond,
  );
}

/** Merge native-picker wall fields back into a true instant in the user's zone. */
export function mergePickerDate(
  baseInstant: unknown,
  picked: Date,
  mode: 'date' | 'time',
  timeZone: string,
): Date | null {
  const base = shared.instantParts(baseInstant, normalizeUserTimeZone(timeZone));
  if (!base || Number.isNaN(picked.getTime())) return null;
  const next = mode === 'date'
    ? { ...base, year: picked.getFullYear(), month: picked.getMonth() + 1, day: picked.getDate() }
    : {
        ...base,
        hour: picked.getHours(),
        minute: picked.getMinutes(),
        second: picked.getSeconds(),
        millisecond: picked.getMilliseconds(),
      };
  return shared.zonedWallTimeToDate(next, normalizeUserTimeZone(timeZone));
}

export function civilDateForEarlyMorning(
  value: unknown,
  timeZone: string,
  boundaryHour = 4,
): Date | null {
  const parts = shared.instantParts(value, normalizeUserTimeZone(timeZone));
  const day = shared.civilDateFromInstant(value, normalizeUserTimeZone(timeZone));
  if (!parts || !day) return null;
  return parts.hour < boundaryHour ? shared.addCivilDays(day, -1) : day;
}

export function baseTaskDay(timeZone: string, now = new Date()): Date {
  const zone = normalizeUserTimeZone(timeZone);
  const today = shared.todayCivilDate(zone, now);
  const parts = shared.instantParts(now, zone);
  return parts && parts.hour < 4 ? (shared.addCivilDays(today, -1) ?? today) : today;
}
