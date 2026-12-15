export const MID_GEN_SEND_MODE_ENTER_QUEUE = 'enter_queue' as const;
export const MID_GEN_SEND_MODE_ENTER_INTERJECT = 'enter_interject' as const;
export const MID_GEN_SEND_MODE_BOTH_INTERJECT = 'both_interject' as const;

export type MidGenerationSendMode =
  | typeof MID_GEN_SEND_MODE_ENTER_QUEUE
  | typeof MID_GEN_SEND_MODE_ENTER_INTERJECT
  | typeof MID_GEN_SEND_MODE_BOTH_INTERJECT;

/** Unset / unknown defaults to immediate interjection, aligned with Web and Desktop. */
export const DEFAULT_MID_GEN_SEND_MODE: MidGenerationSendMode = MID_GEN_SEND_MODE_ENTER_INTERJECT;

export function normalizeMidGenerationSendMode(value: unknown): MidGenerationSendMode {
  if (value === MID_GEN_SEND_MODE_ENTER_QUEUE) return MID_GEN_SEND_MODE_ENTER_QUEUE;
  if (value === MID_GEN_SEND_MODE_ENTER_INTERJECT) return MID_GEN_SEND_MODE_ENTER_INTERJECT;
  if (value === MID_GEN_SEND_MODE_BOTH_INTERJECT) return MID_GEN_SEND_MODE_BOTH_INTERJECT;
  return DEFAULT_MID_GEN_SEND_MODE;
}

export function resolveMobileMidGenerationAction(mode: unknown): 'interject' | 'queue' {
  return normalizeMidGenerationSendMode(mode) === MID_GEN_SEND_MODE_ENTER_QUEUE
    ? 'queue'
    : 'interject';
}
