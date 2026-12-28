// Runtime tests for ES-018: they drive the real hooks/register.tsx through the
// claude-code/testing kit. What is stored is observed through the exported file.

import { expect, mock, test } from 'claude-code/testing';
import type { Engine } from 'claude-code/testing';
import type { On } from 'claude-code';
import type { EvalExport } from '../src/export/eval-export';

const PANE = {
  plugin: 'context-optimizer',
  surface: 'desktop',
  component: 'Pane',
  requestId: 'context-optimizer',
  viewport: { columns: 100, rows: 60 },
  props: {
    title: 'Context Optimizer',
    isFocused: true,
    bodyColumns: 60,
    placement: 'inline',
    scroll: { offset: 0, bodyRows: 50 },
    view: {},
  },
} as const;

// The engine refuses a compaction whose messages are empty, on the way in and out.
const MESSAGES = [{ role: 'user' as const, text: 'hello', toolUses: [] }];

function harness(on: On, stored: Record<string, unknown> = {}, home: Record<string, string> = { HOME: '/home/user' }) {
  const h = {
    files: [] as Array<{ path: string; text: string; ifVersion?: number }>,
    toasts: [] as string[],
    denyStoreWrites: false,
    denyFileWrites: false,
  };
  // The matcher is required: mock.store registers the bare 'store.set'.
  on('store.set', { key: 'eval-log' }, ($, e, next) => (h.denyStoreWrites ? { deny: 'simulated store failure' } : next(e)));
  mock.store(on, stored);
  mock.env(on, home);
  mock.clock(on, { now: 1700000000000 });
  on('fs.write', ($, e) => {
    if (h.denyFileWrites) return { deny: 'simulated write failure' };
    h.files.push({ path: e.path, text: e.text, ifVersion: e.ifVersion });
    return { value: { isSet: true, version: 1 } };
  });
  on('ui.toast', ($, e) => { h.toasts.push(e.text); return { value: undefined }; });
  on('session.id', () => ({ value: 'raw-session' }));
  on('session.model', () => ({ value: 'claude-test' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  on('ui.status', () => ({ value: undefined }));
  on('session.start', () => ({ cwd: '/work' }));
  on('classic.SessionStart', () => ({}));
  on('session.compact', () => ({ messages: MESSAGES }));
  return h;
}

const start = ($: Engine) => $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' });
const compact = ($: Engine) => $.session.compact({ trigger: 'manual', messages: MESSAGES });
const press = async ($: Engine) => {
  const ui = await $.ui.mount(PANE);
  await ui.press({ key: 'export-eval' });
  await ui.unmount(); // a pane can only be mounted once at a time
};

const STORED = {
  'eval-log': {
    shape: 'eval-2',
    maxEntries: 200,
    entries: [{
      compactionId: 'earlier-session:1', wasGuided: true, trigger: 'auto', timestampMs: 1600000000000,
      turnsAtCompaction: 4, turnsUntilAnnotation: 1, userAnnotation: 'positive',
    }],
  },
};

test('ES-018: the export button is absent without data', async ($, on) => {
  harness(on);
  await start($);
  const ui = await $.ui.mount(PANE);
  await expect(ui.press({ key: 'export-eval' })).rejects.toThrow();
});

test('ES-018: earlier sessions and the current one are exported together', async ($, on) => {
  const h = harness(on, STORED);
  await start($);
  await compact($);
  await press($);

  expect(h.files).toHaveLength(1);
  expect(h.files[0]!.path).toContain('context-optimizer-exports/eval-20231114T221320000Z.json');
  expect(h.files[0]!.ifVersion).toBe(0);
  expect(h.files[0]!.text).not.toContain('raw-session');
  expect(h.files[0]!.text).not.toContain('earlier-session');
  const out = JSON.parse(h.files[0]!.text) as EvalExport;
  expect(out.entries.map(e => [e.session, e.trigger, e.userAnnotation])).toEqual([
    ['s1', 'auto', 'positive'],
    ['s2', 'manual', 'skipped'],
  ]);
  expect(h.toasts).toHaveLength(1);
  expect(h.toasts[0]!).toContain('Exported 2 evaluation entries');
});

test('ES-018: the stored log is reloaded after /clear', async ($, on) => {
  const h = harness(on, STORED);
  await $.classic.SessionStart({ source: 'clear' });
  await press($);
  expect((JSON.parse(h.files[0]!.text) as EvalExport).entryCount).toBe(1);
});

test('ES-018: a store failure does not block compaction, and the export reports it', async ($, on) => {
  const h = harness(on);
  await start($);
  h.denyStoreWrites = true;
  expect(await compact($)).toEqual({ messages: MESSAGES });
  await press($);
  expect(h.files).toEqual([]);
  expect(h.toasts).toEqual(['Evaluation export failed: evaluation data could not be read']);

  h.denyStoreWrites = false;
  await press($); // the entry stayed in the atom and is saved on the next attempt
  expect((JSON.parse(h.files[0]!.text) as EvalExport).entryCount).toBe(1);
});

test('ES-018: a missing home directory is reported', async ($, on) => {
  const h = harness(on, STORED, {});
  await start($);
  await press($);
  expect(h.files).toEqual([]);
  expect(h.toasts).toEqual(['Evaluation export failed: home directory not found']);
});

test('ES-018: a refused file write is reported', async ($, on) => {
  const h = harness(on, STORED);
  await start($);
  h.denyFileWrites = true;
  await press($);
  expect(h.toasts).toEqual(['Evaluation export failed: file could not be written']);
});
