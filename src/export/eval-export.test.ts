import { expect, test } from 'claude-code/testing';
import type { EvalEntry, EvalLog } from '../../types';
import { buildEvalExport, exportFileName, runEvalExport } from './eval-export';
import type { ExportDeps } from './eval-export';

const NOW = Date.UTC(2026, 10, 18, 13, 0, 0, 123);
const SESSION = '0b9d6c1e-raw-session-id';

function entry(overrides: Partial<EvalEntry> = {}): EvalEntry {
  return {
    compactionId: `${SESSION}:1`,
    wasGuided: true,
    trigger: 'manual',
    timestampMs: 1700000000000,
    turnsAtCompaction: 10,
    turnsUntilAnnotation: 3,
    userAnnotation: 'positive',
    ...overrides,
  };
}

const log = (...entries: EvalEntry[]): EvalLog => ({ entries, maxEntries: 200 });

// --- buildEvalExport ---

test('buildEvalExport: envelope and entry hold exactly the ADR-006 fields', () => {
  expect(buildEvalExport(log(entry()), NOW)).toEqual({
    schema: 'context-optimizer/eval-export-1',
    exportedAtMs: NOW,
    sourceShape: 'eval-2',
    entryCount: 1,
    maxEntries: 200,
    entries: [{
      session: 's1',
      compactionIndex: 1,
      wasGuided: true,
      trigger: 'manual',
      timestampMs: 1700000000000,
      turnsAtCompaction: 10,
      turnsUntilAnnotation: 3,
      userAnnotation: 'positive',
    }],
  });
});

test('buildEvalExport: an extra field never reaches the output', () => {
  const extra = { ...entry(), summary: 'conversation text' };
  expect(JSON.stringify(buildEvalExport(log(extra), NOW))).not.toContain('conversation text');
});

test('buildEvalExport: raw session IDs are replaced by labels stable within the file', () => {
  const out = buildEvalExport(log(
    entry(),
    entry({ compactionId: 'other:1' }),
    entry({ compactionId: `${SESSION}:2` }),
  ), NOW);
  expect(out.entries.map(e => [e.session, e.compactionIndex])).toEqual([['s1', 1], ['s2', 1], ['s1', 2]]);
  expect(JSON.stringify(out)).not.toContain(SESSION);
});

test('buildEvalExport: an unreadable compactionId is not leaked', () => {
  const out = buildEvalExport(log(
    entry({ compactionId: 'no-separator' }),
    entry({ compactionId: `${SESSION}:abc` }),
  ), NOW);
  expect(out.entries.map(e => e.compactionIndex)).toEqual([null, null]);
  expect(JSON.stringify(out)).not.toContain('no-separator');
  expect(JSON.stringify(out)).not.toContain('abc');
});

test('buildEvalExport: keeps order, precompute entries and nulls; masks unknown triggers', () => {
  const out = buildEvalExport(log(
    entry({ trigger: 'precompute', turnsUntilAnnotation: null, userAnnotation: 'skipped' }),
    entry({ trigger: 'something else' }),
    entry({ trigger: 'auto' }),
  ), NOW);
  expect(out.entries.map(e => e.trigger)).toEqual(['precompute', 'unknown', 'auto']);
  expect(out.entries[0]?.turnsUntilAnnotation).toBeNull();
});

test('buildEvalExport: 200 entries', () => {
  const entries = Array.from({ length: 200 }, (_, i) => entry({ compactionId: `${SESSION}:${i + 1}` }));
  expect(buildEvalExport(log(...entries), NOW).entryCount).toBe(200);
});

// --- exportFileName ---

test('exportFileName: UTC timestamp without forbidden characters', () => {
  expect(exportFileName(NOW)).toBe('eval-20261118T130000123Z.json');
});

// --- runEvalExport ---

function deps(overrides: Partial<ExportDeps> = {}) {
  const files: Array<{ path: string; text: string }> = [];
  const all: ExportDeps = {
    readLog: async () => log(entry()),
    home: async () => '/home/user/',
    now: async () => NOW,
    writeNew: async (path, text) => { files.push({ path, text }); return { isSet: true }; },
    ...overrides,
  };
  return { files, all };
}

const fail = async () => { throw new Error('simulated'); };

test('runEvalExport: writes one file in the home directory', async () => {
  const { files, all } = deps();
  const path = '/home/user/context-optimizer-exports/eval-20261118T130000123Z.json';
  expect(await runEvalExport(all)).toEqual({ ok: true, path, count: 1 });
  expect(files).toHaveLength(1);
  expect(files[0]?.path).toBe(path);
  expect(JSON.parse(files[0]?.text ?? '')).toEqual(buildEvalExport(log(entry()), NOW));
});

test('runEvalExport: an empty log or a missing home writes nothing', async () => {
  for (const [overrides, reason] of [
    [{ readLog: async () => log() }, 'no evaluation data'],
    [{ home: async () => undefined }, 'home directory not found'],
  ] as const) {
    const { files, all } = deps(overrides);
    expect(await runEvalExport(all)).toEqual({ ok: false, reason });
    expect(files).toHaveLength(0);
  }
});

test('runEvalExport: failures are reported, never thrown', async () => {
  expect(await runEvalExport(deps({ readLog: fail }).all)).toEqual({ ok: false, reason: 'evaluation data could not be read' });
  expect(await runEvalExport(deps({ home: fail }).all)).toEqual({ ok: false, reason: 'home directory not found' });
  expect(await runEvalExport(deps({ writeNew: fail }).all)).toEqual({ ok: false, reason: 'file could not be written' });
  expect(await runEvalExport(deps({ writeNew: async () => ({ isSet: false }) }).all)).toEqual({ ok: false, reason: 'file already exists' });
});
