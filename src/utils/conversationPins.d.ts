export type PinOperation = { op: 'add' | 'remove' | 'move' | 'initialize'; id?: string; anchor_id?: string; after?: boolean; start?: boolean; conversation_ids?: string[] };
export type PinFrame = { conversation_ids: string[]; seq: number; initialized?: boolean };
export function applyPinOperations(ids: string[], operations: PinOperation[]): string[];
export function pinOperationsBetween(previous: string[], next: string[]): PinOperation[];
export function createPinSync(options: {
  request: (operations?: PinOperation[]) => Promise<PinFrame>;
  onChange: (ids: string[], seq: number) => void;
  onError: (error: unknown) => void;
}): { receive: (frame: unknown) => void; start: (legacyIds?: string[]) => Promise<void>; mutate: (operations: PinOperation[]) => void; dispose: () => void };
