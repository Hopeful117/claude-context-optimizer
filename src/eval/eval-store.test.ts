import { expect, test } from 'claude-code/testing';
import type { EvalEntry, EvalLog } from '../../types';
import {
  EVAL_SHAPE, MAX_EVAL_ENTRIES, mergeLogs, nextCompactionIndex, parseStoredLog, syncEvalLog,
} from './eval-store';
import type { EvalStore } from './eval-store';

function entry(n: number, overrides: Partial<EvalEntry> = {}): EvalEntry {
  return {
    compactionId: `sess:${n}`,
    wasGuided: false,
    trigger: 'manual',
    timestampMs: 1000 + n,
    turnsAtCompaction: 5,
    turnsUntilAnnotation: null,
    userAnnotation: 'skipped',
    ...overrides,
  };
}

const log = (...entries: EvalEntry[]): EvalLog => ({ entries, maxEntries: MAX_EVAL_ENTRIES });
const ids = (l: EvalLog) => l.entries.map(e => e.compactionId);

/** In-memory compare-and-set store. `beforeWrite` can simulate another session. */
function memoryStore(initial?: unknown, beforeWrite?: (attempt: number) => unknown) {
  const state = { value: initial, version: initial === undefined ? 0 : 1, writes: 0, attempts: 0 };
  const store: EvalStore = {
    read: async () => state.value,
    readVersioned: async () => ({ value: state.value, version: state.version }),
    write: async (value, ifVersion) => {
      const other = beforeWrite?.(++state.attempts);
      if (other !== undefined) { state.value = other; state.version++; }
      if (ifVersion !== state.version) return { isSet: false };
      state.value = value;
      state.version++;
      state.writes++;
      return { isSet: true };
    },
  };
  return { state, store };
}

const stored = (...entries: EvalEntry[]) => ({ shape: EVAL_SHAPE, ...log(...entries) });

// --- parseStoredLog ---

test('parseStoredLog: unset is an empty log', () => {
  expect(parseStoredLog(undefined)).toEqual(log());
});

test('parseStoredLog: drops malformed entries and unknown fields', () => {
  const parsed = parseStoredLog({
    shape: EVAL_SHAPE,
    entries: [{ ...entry(1), summary: 'secret' }, { compactionId: 'x' }, null, 'text'],
  });
  expect(parsed).toEqual(log(entry(1)));
});

test('parseStoredLog: rejects another shape', () => {
  expect(() => parseStoredLog({ shape: 'eval-3', entries: [] })).toThrow();
  expect(() => parseStoredLog(null)).toThrow();
});

// --- mergeLogs ---

test('mergeLogs: union, oldest first, without duplicates', () => {
  expect(ids(mergeLogs(log(entry(3), entry(1)), log(entry(2), entry(3))))).toEqual(['sess:1', 'sess:2', 'sess:3']);
});

test('mergeLogs: an annotation wins over skipped from either side', () => {
  const rated = entry(1, { userAnnotation: 'positive', turnsUntilAnnotation: 2 });
  expect(mergeLogs(log(rated), log(entry(1)))).toEqual(log(rated));
  expect(mergeLogs(log(entry(1)), log(rated))).toEqual(log(rated));
});

test('mergeLogs: entries sharing an ID at different times are both kept', () => {
  expect(mergeLogs(log(entry(1)), log(entry(1, { timestampMs: 9000 }))).entries).toHaveLength(2);
});

test('mergeLogs: keeps the newest entries at the cap', () => {
  const full = Array.from({ length: MAX_EVAL_ENTRIES }, (_, i) => entry(i + 1));
  const merged = mergeLogs(log(...full), log(entry(MAX_EVAL_ENTRIES + 1)));
  expect(merged.entries).toHaveLength(MAX_EVAL_ENTRIES);
  expect(merged.entries[0]?.compactionId).toBe('sess:2');
  expect(merged.entries.at(-1)?.compactionId).toBe('sess:201');
});

// --- syncEvalLog ---

test('syncEvalLog: nothing local only reads', async () => {
  const { state, store } = memoryStore(stored(entry(1)));
  expect(await syncEvalLog(store, log())).toEqual(log(entry(1)));
  expect(state.attempts).toBe(0);
});

test('syncEvalLog: first entry creates the stored log', async () => {
  const { state, store } = memoryStore();
  await syncEvalLog(store, log(entry(1)));
  expect(state.value).toEqual(stored(entry(1)));
});

test('syncEvalLog: does not write when nothing changed', async () => {
  const { state, store } = memoryStore(stored(entry(1)));
  await syncEvalLog(store, log(entry(1)));
  expect(state.attempts).toBe(0);
});

test('syncEvalLog: a concurrent write is merged, not lost', async () => {
  const { state, store } = memoryStore(undefined, n => (n === 1 ? stored(entry(1)) : undefined));
  const merged = await syncEvalLog(store, log(entry(2)));
  expect(ids(merged)).toEqual(['sess:1', 'sess:2']);
  expect(state.value).toEqual(stored(entry(1), entry(2)));
});

test('syncEvalLog: gives up after three conflicts', async () => {
  const { state, store } = memoryStore(undefined, n => stored(entry(n)));
  await expect(syncEvalLog(store, log(entry(9)))).rejects.toThrow('busy');
  expect(state.attempts).toBe(3);
  expect(state.writes).toBe(0);
});

test('syncEvalLog: never overwrites a log in an unknown format', async () => {
  const future = { shape: 'eval-3', entries: [] };
  const { state, store } = memoryStore(future);
  await expect(syncEvalLog(store, log(entry(1)))).rejects.toThrow();
  expect(state.value).toEqual(future);
  expect(state.attempts).toBe(0);
});

// --- nextCompactionIndex ---

test('nextCompactionIndex: continues after the highest index of the session', () => {
  const l = log(entry(1), entry(4), entry(9, { compactionId: 'other:9' }));
  expect(nextCompactionIndex(l, 'sess', 0)).toBe(5);
  expect(nextCompactionIndex(l, 'new', 0)).toBe(1);
  expect(nextCompactionIndex(l, 'sess', 7)).toBe(8);
});
