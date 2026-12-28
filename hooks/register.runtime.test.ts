// Runtime tests: these drive the real hooks/register.tsx through the claude-code/testing
// kit — real event handlers, real pane renderer, real button presses.
//
// Each test names the MRV item(s) it automates. Passing here is NOT a confirmation in
// Claude Desktop: see docs/investigations/MRV-desktop-checklist.md for what remains.

import { expect, mock, test } from 'claude-code/testing';
import type { Engine } from 'claude-code/testing';
import type { On, SessionCompactTrigger } from 'claude-code';
import type { EvalEntry, EvalLog, PaneSnapshot } from '../types';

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

type Harness = {
  /** Last value the plugin successfully wrote to each atom. */
  pane: () => PaneSnapshot;
  evalEntries: () => readonly EvalEntry[];
  /** Atom keys whose writes / reads are refused from now on. */
  denyWrites: Set<string>;
  denyReads: Set<string>;
  /** Writes refused so far, so a failure test can prove the failure happened. */
  denied: string[];
  /** When true, the engine answers session.compact with a skip. */
  skipCompaction: (skip: boolean) => void;
  setSessionId: (id: string) => void;
};

/** Stubs what Claude Code answers. State goes to the kit's own $.state, observed in passing. */
function harness(on: On): Harness {
  const saved = new Map<string, unknown>();
  const denyWrites = new Set<string>();
  const denyReads = new Set<string>();
  const denied: string[] = [];
  let sessionId = 'sess-a';
  let skip = false;

  mock.clock(on, { now: 1700000000000 });
  on('state.set', async ($, e, next) => {
    if (denyWrites.has(e.key)) {
      denied.push(`set:${e.key}`);
      return { deny: 'simulated write failure' };
    }
    const result = await next(e);
    if (result.value?.isSet) saved.set(e.key, (e.value as { value: unknown }).value);
    return result;
  });
  on('state.get', ($, e, next) => {
    if (denyReads.has(e.key)) {
      denied.push(`get:${e.key}`);
      return { deny: 'simulated read failure' };
    }
    return next(e);
  });
  on('session.id', () => ({ value: sessionId }));
  on('session.model', () => ({ value: 'claude-test' }));
  on('session.usage', () => ({
    value: { startedAt: 0, context: { tokens: 50000, window: 200000, percent: 25 }, rateLimits: [] },
  }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  on('ui.status', () => ({ value: undefined }));
  on('session.start', () => ({ cwd: '/work' }));
  on('session.end', () => ({ sessionId }));
  on('turn.complete', () => ({ text: '' }));
  on('session.compact', () => (skip ? { skip: 'refused' } : { messages: MESSAGES }));

  return {
    pane: () => saved.get('pane') as PaneSnapshot,
    evalEntries: () => (saved.get('eval') as EvalLog | undefined)?.entries ?? [],
    denyWrites,
    denyReads,
    denied,
    skipCompaction: value => { skip = value; },
    setSessionId: id => { sessionId = id; },
  };
}

const start = ($: Engine) =>
  $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' });

const compact = ($: Engine, trigger: SessionCompactTrigger = 'manual') =>
  $.session.compact({ trigger, messages: MESSAGES });

const turn = ($: Engine, agentId?: string) =>
  $.turn.complete({
    turnId: 't', reason: 'answer', answer: '', durationMs: 0, isAborted: false,
    ...(agentId === undefined ? {} : { agentId }),
  });

const mount = ($: Engine) => $.ui.mount(PANE);
type Ui = Awaited<ReturnType<typeof mount>>;

/** All text of a drawn tree, concatenated. */
function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node !== null && typeof node === 'object' && 'children' in node) return textOf(node.children);
  return '';
}

const drawnText = async (ui: Ui) => textOf(await ui.drawn());

// ------------------------------------------------------------
// ES-014 — evaluation data collection
// ------------------------------------------------------------

test('MRV-006: each compaction appends one entry with its own compactionId', async ($, on) => {
  const h = harness(on);
  await start($);
  await turn($);
  await compact($, 'manual');
  await compact($, 'auto');

  expect(h.evalEntries()).toEqual([
    {
      compactionId: 'sess-a:1', wasGuided: false, trigger: 'manual', timestampMs: 1700000000000,
      turnsAtCompaction: 1, turnsUntilAnnotation: null, userAnnotation: 'skipped',
    },
    {
      compactionId: 'sess-a:2', wasGuided: false, trigger: 'auto', timestampMs: 1700000000000,
      turnsAtCompaction: 1, turnsUntilAnnotation: null, userAnnotation: 'skipped',
    },
  ]);
  expect(h.pane().compactionCount).toBe(2);
});

test('MRV-006: compactionId stays unique when a module reload fires session.start again', async ($, on) => {
  const h = harness(on);
  await start($);
  await compact($);
  await start($); // same session id, compactionCount back to 0
  await compact($);
  expect(h.evalEntries().map(e => e.compactionId)).toEqual(['sess-a:1', 'sess-a:2']);

  const ui = await mount($);
  await ui.press({ key: 'annotate-positive' });
  expect(h.evalEntries().map(e => e.userAnnotation)).toEqual(['skipped', 'positive']);
});

test('MRV-006/008: a skipped compaction records nothing and asks for no annotation', async ($, on) => {
  const h = harness(on);
  await start($);
  h.skipCompaction(true);
  const result = await compact($);
  expect(result).toEqual({ skip: 'refused' });
  expect(h.evalEntries()).toEqual([]);
  expect(h.pane().compactionCount).toBe(0);
  expect(h.pane().pendingAnnotationId).toBeNull();
});

test('MRV-007: only main-session turns after a compaction increment the counter', async ($, on) => {
  const h = harness(on);
  await start($);
  await turn($);
  expect(h.pane().turnsUntilAnnotation).toBe(0); // nothing pending yet
  await compact($);
  await turn($);
  await turn($, 'agent-1');
  await turn($);
  expect(h.pane().turnsUntilAnnotation).toBe(2);
  expect(h.pane().turns).toBe(3);
});

for (const [key, annotation, turns] of [
  ['annotate-positive', 'positive', 3],
  ['annotate-negative', 'negative', 3],
  ['annotate-dismiss', 'dismissed', null],
] as const) {
  test(`MRV-008/009/ES015-1: ${key} records ${annotation} and hides the widget`, async ($, on) => {
    const h = harness(on);
    await start($);
    const ui = await mount($);
    expect(await drawnText(ui)).not.toContain('Summary useful?');

    await compact($);
    expect(await drawnText(ui)).toContain('Summary useful?');
    await turn($);
    await turn($);
    await turn($);
    await ui.press({ key });

    expect(await drawnText(ui)).not.toContain('Summary useful?');
    expect(h.pane().pendingAnnotationId).toBeNull();
    expect(h.evalEntries()).toHaveLength(1);
    expect(h.evalEntries()[0]!.userAnnotation).toBe(annotation);
    expect(h.evalEntries()[0]!.turnsUntilAnnotation).toBe(turns);
  });
}

test('MRV-010: a failed annotation write is swallowed and the pane keeps rendering', async ($, on) => {
  const h = harness(on);
  await start($);
  await compact($);
  const ui = await mount($);
  h.denyWrites.add('eval');
  await ui.press({ key: 'annotate-positive' });

  expect(h.denied).toContain('set:eval');
  expect(h.evalEntries()[0]!.userAnnotation).toBe('skipped');
  const text = await drawnText(ui);
  expect(text).toContain('Session Overview');
  expect(text).not.toContain('render error');
});

// ------------------------------------------------------------
// ES-015 — signal reliability
// ------------------------------------------------------------

test('MRV-ES015-2/3: a second compaction leaves the first skipped, distinct from dismissed', async ($, on) => {
  const h = harness(on);
  await start($);
  await compact($);
  await turn($);
  await compact($);
  expect(h.pane().pendingAnnotationId).toBe('sess-a:2');
  expect(h.pane().turnsUntilAnnotation).toBe(0);

  const ui = await mount($);
  await ui.press({ key: 'annotate-dismiss' });
  expect(h.evalEntries().map(e => e.userAnnotation)).toEqual(['skipped', 'dismissed']);
});

test('MRV-ES015-3 (ES-015 report wording): /clear drops the pending annotation and its counter', async ($, on) => {
  const h = harness(on);
  await start($);
  await compact($);
  await turn($);
  h.setSessionId('sess-b');
  await $.session.end({ reason: 'clear', sessionId: 'sess-a', resume: { id: 'sess-a' } });
  expect(h.pane().sessionId).toBe('sess-b');
  expect(h.pane().pendingAnnotationId).toBeNull();
  expect(h.pane().turnsUntilAnnotation).toBe(0);
});

test('MRV-ES015-4/5: state saved under eval-1 and pane-4 is ignored', async ($, on) => {
  const stale: Record<string, unknown> = {
    eval: {
      shape: 'eval-1',
      value: {
        entries: [{
          compactionId: 'old:1', wasGuided: true, trigger: 'manual', timestampMs: 1,
          turnsAtCompaction: 1, turnsToResumption: 1, userAnnotation: 'positive',
        }],
        maxEntries: 200,
      },
    },
    pane: { shape: 'pane-4', value: { sessionId: 'STALE-SESSION', turns: 99, pendingAnnotationId: 'old:1' } },
  };
  on('state.get', ($, e, next) =>
    e.key in stale ? { value: { value: stale[e.key], version: 1 } } : next(e));

  const text = await drawnText(await mount($));
  expect(text).toContain('Session Overview');
  expect(text).not.toContain('Evaluation Data');
  expect(text).not.toContain('Summary useful?');
  expect(text).not.toContain('STALE');
  expect(text).toContain('turns: 0');
});

// ------------------------------------------------------------
// ES-017 — evaluation data display
// ------------------------------------------------------------

test('MRV-ES017-1/2: section absent when empty, then shows each compaction in its group', async ($, on) => {
  const h = harness(on);
  await start($);
  const ui = await mount($);
  expect(await drawnText(ui)).not.toContain('Evaluation Data');

  await compact($);
  let text = await drawnText(ui);
  expect(text).toContain('Evaluation Data (1 entry)');
  expect(text).toContain('Unguided (A)  total:1');
  expect(text).toContain('Guided (B)    total:0');

  await ui.press({ key: 'guide-toggle' });
  await compact($);
  text = await drawnText(ui);
  expect(h.evalEntries().map(e => e.wasGuided)).toEqual([false, true]);
  expect(text).toContain('Evaluation Data (2 entries)');
  expect(text).toContain('Unguided (A)  total:1');
  expect(text).toContain('Guided (B)    total:1');
});

test('MRV-ES017-3: rates follow 👍, 👎 and —', async ($, on) => {
  harness(on);
  await start($);
  const ui = await mount($);

  await compact($);
  expect(await drawnText(ui)).toContain('response: 0/1=0%   satisfaction: —');
  await ui.press({ key: 'annotate-positive' });
  expect(await drawnText(ui)).toContain('response: 1/1=100%   satisfaction: 1/1=100%');
  await compact($);
  await ui.press({ key: 'annotate-negative' });
  expect(await drawnText(ui)).toContain('response: 2/2=100%   satisfaction: 1/2=50%');
  await compact($);
  await ui.press({ key: 'annotate-dismiss' });
  const text = await drawnText(ui);
  expect(text).toContain('response: 3/3=100%   satisfaction: 1/3=33%');
  expect(text).toContain('pos:1  neg:1  dis:1');
});

test('MRV-ES017-4: precompute entries are left out of both groups', async ($, on) => {
  harness(on);
  await start($);
  const ui = await mount($);
  await compact($, 'manual');
  await compact($, 'precompute');
  const text = await drawnText(ui);
  // The header counts every logged entry and says how many are excluded (ES-017 plan).
  expect(text).toContain('Evaluation Data (2 entries, 1 precompute excl.)');
  expect(text).toContain('Unguided (A)  total:1');
  expect(text).toContain('Guided (B)    total:0');
});

test('MRV-ES017-5: an unreadable evalAtom hides the section and leaves the pane intact', async ($, on) => {
  const h = harness(on);
  await start($);
  await compact($);
  h.denyReads.add('eval');
  const text = await drawnText(await mount($));
  expect(h.denied).toContain('get:eval');
  expect(text).not.toContain('Evaluation Data');
  expect(text).not.toContain('render error');
  expect(text).toContain('Session Overview');
  expect(text).toContain('Compaction Guidance');
  expect(text).toContain('Summary useful?');
});
