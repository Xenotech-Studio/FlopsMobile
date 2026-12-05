export type PinOperation = { op: 'add' | 'remove' | 'move' | 'initialize' | 'set_collapsed' | 'initialize_collapsed'; id?: string; anchor_id?: string; after?: boolean; start?: boolean; conversation_ids?: string[]; collapsed_ids?: string[]; collapsed?: boolean };
export type PinFrame = { conversation_ids: string[]; seq: number; initialized?: boolean; collapsed_ids?: string[] };
export function applyPinOperations(ids: string[], operations: PinOperation[]): string[];
export function projectPinState(state: PinFrame, operations: PinOperation[]): { conversation_ids: string[]; collapsed_ids: string[]; collapse_initialized: boolean };
export function pinOperationsBetween(previous: string[], next: string[]): PinOperation[];
export function buildVisiblePinMoveOperation(visibleIds: readonly string[], id: string, toIndex: number): PinOperation | null;
export function createPinSync(options: {
  request: (operations?: PinOperation[]) => Promise<PinFrame>;
  onChange: (ids: string[], seq: number, collapsedIds: string[], collapseInitialized: boolean) => void;
  onError: (error: unknown) => void;
  cachedIds?: string[];
  cachedCollapsedIds?: string[];
}): { receive: (frame: unknown) => void; start: (legacyIds?: string[], legacyCollapsedIds?: string[]) => Promise<void>; mutate: (operations: PinOperation[]) => void; dispose: () => void };
