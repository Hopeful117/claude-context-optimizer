import type { EvalEntry, EvalLog, UserAnnotation } from '../../types';

/** $.store key of the persisted evaluation log (ADR-006 §1). */
export const EVAL_STORE_KEY = 'eval-log';
/** Same data structure as evalAtom's shape. A stored log with another shape is left untouched. */
export const EVAL_SHAPE = 'eval-2';
export const MAX_EVAL_ENTRIES = 200;
const MAX_ATTEMPTS = 3;

export type StoredEvalLog = EvalLog & { shape: string };

/** The $.store calls this module needs, injected so failures can be tested. */
export type EvalStore = {
  read: () => Promise<unknown>;
  readVersioned: () => Promise<{ value: unknown; version: number }>;
  write: (value: StoredEvalLog, ifVersion: number) => Promise<{ isSet: boolean }>;
};

const ANNOTATIONS: readonly UserAnnotation[] = ['positive', 'negative', 'skipped', 'dismissed'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseEntry(v: unknown): EvalEntry | null {
  if (!isRecord(v)) return null;
  const userAnnotation = ANNOTATIONS.find(a => a === v.userAnnotation);
  if (
    typeof v.compactionId !== 'string' ||
    typeof v.wasGuided !== 'boolean' ||
    typeof v.trigger !== 'string' ||
    typeof v.timestampMs !== 'number' ||
    typeof v.turnsAtCompaction !== 'number' ||
    (v.turnsUntilAnnotation !== null && typeof v.turnsUntilAnnotation !== 'number') ||
    userAnnotation === undefined
  ) return null;
  return {
    compactionId: v.compactionId,
    wasGuided: v.wasGuided,
    trigger: v.trigger,
    timestampMs: v.timestampMs,
    turnsAtCompaction: v.turnsAtCompaction,
    turnsUntilAnnotation: v.turnsUntilAnnotation,
    userAnnotation,
  };
}

/**
 * Reads a stored value. Unset is an empty log.
 * Throws when the value is not a log this version understands, so it is never overwritten.
 */
export function parseStoredLog(value: unknown): EvalLog {
  if (value === undefined) return { entries: [], maxEntries: MAX_EVAL_ENTRIES };
  if (!isRecord(value) || value.shape !== EVAL_SHAPE || !Array.isArray(value.entries)) {
    throw new Error('unknown evaluation log format');
  }
  const entries = value.entries.map(parseEntry).filter((e): e is EvalEntry => e !== null);
  return { entries, maxEntries: MAX_EVAL_ENTRIES };
}

/**
 * Union of two logs, oldest first, capped to the newest entries.
 * On the same entry an annotation wins over 'skipped', and otherwise `local` wins.
 */
export function mergeLogs(stored: EvalLog, local: EvalLog): EvalLog {
  const byKey = new Map<string, EvalEntry>();
  for (const e of [...stored.entries, ...local.entries]) {
    const key = `${e.compactionId}@${e.timestampMs}`;
    if (byKey.has(key) && e.userAnnotation === 'skipped') continue;
    byKey.set(key, e);
  }
  const entries = [...byKey.values()].sort((a, b) => a.timestampMs - b.timestampMs);
  return { entries: entries.slice(-MAX_EVAL_ENTRIES), maxEntries: MAX_EVAL_ENTRIES };
}

/**
 * Merges `local` into the stored log and returns the result.
 * With nothing local, only reads. Rejects when the store cannot be read or written.
 */
export async function syncEvalLog(store: EvalStore, local: EvalLog): Promise<EvalLog> {
  if (local.entries.length === 0) return parseStoredLog(await store.read());
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const held = await store.readVersioned();
    const stored = parseStoredLog(held.value);
    const merged = mergeLogs(stored, local);
    if (JSON.stringify(merged.entries) === JSON.stringify(stored.entries)) return merged;
    const { isSet } = await store.write({ shape: EVAL_SHAPE, ...merged }, held.version);
    if (isSet) return merged;
  }
  throw new Error('evaluation log is busy');
}

/**
 * Index for the session's next compaction: above `count` and above every index already logged.
 * compactionCount restarts at 0 when session.start fires again under the same session ID.
 */
export function nextCompactionIndex(log: EvalLog, sessionId: string, count: number): number {
  const prefix = `${sessionId}:`;
  const last = log.entries.reduce(
    (max, e) => e.compactionId.startsWith(prefix)
      ? Math.max(max, Number(e.compactionId.slice(prefix.length)) || 0)
      : max,
    count,
  );
  return last + 1;
}
