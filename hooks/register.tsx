import { atom, read, update } from 'claude-code';
import type { EngineInterface, Register } from 'claude-code';
import type { PaneSnapshot, EvalLog, EvalEntry } from '../types';
import type { MetricsHistory } from '../src/metrics/types';
import { composeInstructions } from '../src/guide/instructions';
import { makeEntry, MAX_HISTORY } from '../src/metrics/normalize';
import { makeHistory, appendEntry, recordCompaction } from '../src/metrics/history';
import { evaluate } from '../src/advisor/engine';
import { recordTiming, getAllStats } from '../src/perf/timing';
import { contextTrend } from '../src/pane/trend';
import { evidenceLine } from '../src/pane/format';
import { computeEvalSummary } from '../src/pane/eval-summary';
import { EVAL_STORE_KEY, mergeLogs, nextCompactionIndex, syncEvalLog } from '../src/eval/eval-store';
import { runEvalExport } from '../src/export/eval-export';

const PANE = 'context-optimizer';

// --- Reactive atoms ---

// Migration shim: v0.2.0 stored state under key 'metrics' (shape 'metrics-1').
// Declaring the atom here lets the engine safely access and discard old state.
// The shape 'compat-clear-1' doesn't match 'metrics-1', so old state is dropped.
// This atom is never read or written by hooks. Remove after all sessions restart.
const _legacyMetricsCompat = atom(
  { plugin: 'context-optimizer', key: 'metrics' } as const,
  null as null,
  { shape: 'compat-clear-1' },
);
void _legacyMetricsCompat; // silence unused-variable warnings

// Current display state — drives the pane, updated on every event.
// Shape bumped to 'pane-5': turnsSinceCompaction renamed turnsUntilAnnotation (ES-015).
const paneAtom = atom(
  { plugin: 'context-optimizer', key: 'pane' } as const,
  {
    turns: 0,
    measurements: 0,
    compactionCount: 0,
    sessionId: null,
    model: null,
    context: null,
    apiUsage: null,
    rateLimits: [],
    costUsd: null,
    lastCompactTrigger: null,
    guideEnabled: false,
    autoGuideEnabled: false,
    rememberPrefs: false,
    pendingAnnotationId: null,
    turnsUntilAnnotation: 0,
  } satisfies PaneSnapshot,
  { shape: 'pane-5' },
);

// Persistent preferences — never reset on session start or end.
// Stores the user's guidance preference when rememberPrefs is true (ES-012).
const prefsAtom = atom(
  { plugin: 'context-optimizer', key: 'prefs' } as const,
  { rememberPrefs: false, guideEnabled: false },
  { shape: 'prefs-1' },
);

// Bounded history — updated on every event, capped at MAX_HISTORY entries.
// Not rendered directly; available for future analysis hooks.
const historyAtom = atom(
  { plugin: 'context-optimizer', key: 'history' } as const,
  makeHistory('', MAX_HISTORY) satisfies MetricsHistory,
  { shape: 'history-1' },
);

// Bounded evaluation log — one entry per compaction event (ES-014/ES-015).
// Atoms last for the session only: $.store holds the lasting copy (ES-018, ADR-006).
// turnsUntilAnnotation: turns from compaction to annotation click (null if no annotation).
// userAnnotation: positive/negative = rated; dismissed = explicit "—"; skipped = never reached.
// Shape eval-2: turnsToResumption renamed turnsUntilAnnotation, dismissed added (ES-015).
const evalAtom = atom(
  { plugin: 'context-optimizer', key: 'eval' } as const,
  { entries: [], maxEntries: 200 } satisfies EvalLog,
  { shape: 'eval-2' },
);

// --- Helpers ---

function pct(v: number | null | undefined): string {
  return v !== null && v !== undefined ? `${v}%` : 'N/A';
}

function na(v: number | null | undefined): string {
  return v !== null && v !== undefined ? v.toLocaleString() : 'N/A';
}

// --- Visual theme helpers ---

/** Fill bar: 10-char Unicode block indicator. */
function fillBar(pct: number | null): string {
  if (pct === null) return '──────────';
  const filled = Math.min(10, Math.round(pct / 10));
  return '█'.repeat(filled) + '░'.repeat(10 - filled);
}

/** Theme color key based on context fill level. */
function fillColor(pct: number | null): 'success' | 'warning' | 'error' | 'inactive' {
  if (pct === null) return 'inactive';
  if (pct >= 85) return 'error';
  if (pct >= 70) return 'warning';
  return 'success';
}

/** Theme color for the trend arrow. */
function trendColor(trend: string): 'warning' | 'success' | 'subtle' | 'inactive' {
  if (trend.startsWith('↑')) return 'warning';
  if (trend.startsWith('→')) return 'success';
  if (trend.startsWith('↓')) return 'subtle';
  return 'inactive';
}

/** Compact token count: 164000 → '164k'. */
function shortTok(v: number | null): string {
  if (v === null) return 'N/A';
  if (v >= 1000) return `${Math.round(v / 1000)}k`;
  return v.toString();
}

// --- Evaluation log persistence (ES-018, ADR-006) ---

/** Merges evalAtom with the log kept in $.store, both ways. Rejects when the store fails. */
async function syncEval($: EngineInterface): Promise<EvalLog> {
  const synced = await syncEvalLog({
    read: () => $.store.get(EVAL_STORE_KEY),
    readVersioned: () => $.store.get(EVAL_STORE_KEY, { isVersioned: true }),
    write: (value, ifVersion) => $.store.set(EVAL_STORE_KEY, value, { ifVersion }),
  }, await read($, evalAtom));
  // Merge again: the atom may have changed while the store was being written.
  await update($, evalAtom, log => mergeLogs(synced, log));
  return synced;
}

/** Exports the log to a new local file, on an explicit press only. Never throws. */
async function exportEval($: EngineInterface): Promise<void> {
  const result = await runEvalExport({
    readLog: () => syncEval($),
    home: async () => (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')),
    now: () => $.clock.now(),
    writeNew: (path, text) => $.fs.write(path, text, { ifVersion: 0 }),
  });
  try {
    $.ui.toast(result.ok
      ? `Exported ${result.count} evaluation entr${result.count === 1 ? 'y' : 'ies'} to ${result.path}`
      : `Evaluation export failed: ${result.reason}`);
  } catch { /* ignore feedback-only failure */ }
}

// --- Event handlers ---

export const register: Register = (on) => {
  on('session.start', async ($, event, next) => {
    // Observability errors must never stall the pipeline — always call next(event).
    const t0 = Date.now();
    try {
      const sid = await $.session.id();
      const model = await $.session.model();
      const now = await $.clock.now();

      const prefs = await read($, prefsAtom).catch(() => ({ rememberPrefs: false, guideEnabled: false }));
      await update($, paneAtom, () => ({
        turns: 0,
        measurements: 0,
        compactionCount: 0,
        sessionId: sid,
        model: model ?? null,
        context: null,
        apiUsage: null,
        rateLimits: [],
        costUsd: null,
        lastCompactTrigger: null,
        guideEnabled: prefs.rememberPrefs ? prefs.guideEnabled : false,
        autoGuideEnabled: false,
        rememberPrefs: prefs.rememberPrefs,
        pendingAnnotationId: null,
        turnsUntilAnnotation: 0,
      }));

      const freshHistory = makeHistory(sid, MAX_HISTORY);
      const startEntry = makeEntry({
        kind: 'session_start',
        timestampMs: now,
        sessionId: sid,
        context: { window: 0, tokens: undefined, percent: undefined },
        contextSource: 'session.usage',
        costUsd: null,
      });
      await update($, historyAtom, () => appendEntry(freshHistory, startEntry));

      void $.ui.open({ id: PANE, title: 'Context Optimizer' });
      $.ui.status('ctx:ok');
    } catch {
      // Protect next(event): a status call failure must not stall the pipeline.
      try { $.ui.status('ctx:err'); } catch { /* ignore observability-only failure */ }
    } finally {
      recordTiming('session.start', Date.now() - t0);
    }
    await syncEval($).catch(() => {});
    return next(event);
  });

  // ES-018: these three reset atoms to their defaults without firing session.start.
  on('classic.SessionStart', { source: ['clear', 'resume', 'fork'] }, async ($, event, next) => {
    await syncEval($).catch(() => {});
    return next(event);
  });

  on('session.measure', async ($, event, next) => {
    const t0 = Date.now();
    try {
      const now = await $.clock.now();
      // Read sessionId before the update to avoid a post-update round-trip.
      const snap = await read($, paneAtom);
      const sid = snap.sessionId ?? '';

      const contextSnapshot = {
        tokens: event.context.tokens ?? null,
        window: event.context.window,
        percent: event.context.percent ?? null,
      };
      const costUsd = event.cost?.usd ?? null;
      const rateLimits = event.rateLimits.map(r => ({
        kind: r.kind,
        percentUsed: r.percentUsed,
        resetsAt: r.resetsAt ?? null,
      }));

      await update($, paneAtom, m => ({
        ...m,
        measurements: m.measurements + 1,
        context: contextSnapshot,
        rateLimits,
        costUsd,
      }));

      const entry = makeEntry({
        kind: 'measure',
        timestampMs: now,
        sessionId: sid,
        context: event.context,
        contextSource: 'session.measure',
        costUsd,
      });
      await update($, historyAtom, h => appendEntry(h, entry));

      $.ui.status(`ctx:${pct(contextSnapshot.percent)}`);
    } catch {
      try { $.ui.status('ctx:err'); } catch { /* ignore observability-only failure */ }
    } finally {
      recordTiming('session.measure', Date.now() - t0);
    }
    return next(event);
  });

  on('turn.complete', async ($, event, next) => {
    const t0 = Date.now();
    try {
      const now = await $.clock.now();
      const usage = await $.session.usage();
      // event.usage carries the turn's actual API token counts (sum of all model
      // calls in the turn). Absent on aborted/error turns.
      const rawUsage = event.usage ?? null;

      const contextSnapshot = {
        tokens: usage.context.tokens ?? null,
        window: usage.context.window,
        percent: usage.context.percent ?? null,
      };
      const costUsd = usage.cost?.usd ?? null;
      const rateLimits = usage.rateLimits.map(r => ({
        kind: r.kind,
        percentUsed: r.percentUsed,
        resetsAt: r.resetsAt ?? null,
      }));

      const apiUsage = rawUsage ? {
        input_tokens: rawUsage.input_tokens,
        output_tokens: rawUsage.output_tokens,
        cache_read_input_tokens: rawUsage.cache_read_input_tokens,
        cache_creation_input_tokens: rawUsage.cache_creation_input_tokens,
      } : null;

      const isSubagent = event.agentId !== undefined;

      // Read sessionId before the update — avoids a post-update read.
      const prevSnap = await read($, paneAtom);
      const sessionId = prevSnap.sessionId ?? '';

      await update($, paneAtom, m => ({
        ...m,
        // Only count main-session turns — subagent turns are captured in history
        // but not reflected in the user-facing turn counter.
        turns: isSubagent ? m.turns : m.turns + 1,
        context: contextSnapshot,
        rateLimits,
        costUsd,
        apiUsage,
      }));
      const entry = makeEntry({
        kind: 'turn',
        timestampMs: now,
        sessionId,
        context: usage.context,
        contextSource: 'session.usage',
        costUsd,
        turnUsage: rawUsage ? { ...rawUsage } : null,
        isSubagent,
        agentId: event.agentId,
      });
      await update($, historyAtom, h => appendEntry(h, entry));

      // ES-015: count main-session turns since the last compaction (annotation still pending).
      // turnsUntilAnnotation is written to evalAtom when the user annotates or dismisses.
      if (!isSubagent && prevSnap.pendingAnnotationId != null) {
        await update($, paneAtom, m => ({ ...m, turnsUntilAnnotation: m.turnsUntilAnnotation + 1 }));
      }

      $.ui.status(`ctx:${pct(contextSnapshot.percent)}`);
    } catch {
      try { $.ui.status('ctx:err'); } catch { /* ignore observability-only failure */ }
    } finally {
      recordTiming('turn.complete', Date.now() - t0);
    }
    return next(event);
  });

  on('session.end', async ($, event, next) => {
    // session.start does not fire after /clear (SDK: "never /clear").
    // We must reset here to avoid carrying stale state into the new session.
    // Also handles 'resume' — the mod is reloaded into a fresh context.
    const result = await next(event);
    if (event.reason !== 'clear' && event.reason !== 'resume') return result;

    const t0 = Date.now();
    try {
      const now = await $.clock.now();
      const newSid = await $.session.id();
      const model = await $.session.model();

      const prefs = await read($, prefsAtom).catch(() => ({ rememberPrefs: false, guideEnabled: false }));
      await update($, paneAtom, () => ({
        turns: 0,
        measurements: 0,
        compactionCount: 0,
        sessionId: newSid,
        model: model ?? null,
        context: null,
        apiUsage: null,
        rateLimits: [],
        costUsd: null,
        lastCompactTrigger: null,
        guideEnabled: prefs.rememberPrefs ? prefs.guideEnabled : false,
        autoGuideEnabled: false,
        rememberPrefs: prefs.rememberPrefs,
        pendingAnnotationId: null,
        turnsUntilAnnotation: 0,
      }));

      const freshHistory = makeHistory(newSid, MAX_HISTORY);
      const startEntry = makeEntry({
        kind: 'session_start',
        timestampMs: now,
        sessionId: newSid,
        context: { window: 0, tokens: undefined, percent: undefined },
        contextSource: 'session.usage',
        costUsd: null,
      });
      await update($, historyAtom, () => appendEntry(freshHistory, startEntry));

      // /clear closes all panes — reopen.
      void $.ui.open({ id: PANE, title: 'Context Optimizer' });
      $.ui.status('ctx:ok');
    } catch {
      try { $.ui.status('ctx:err'); } catch { /* ignore observability-only failure */ }
    } finally {
      recordTiming('session.end', Date.now() - t0);
    }
    return result;
  });

  on('session.compact', async ($, event, next) => {
    // --- ES-011: Guidance injection (extended from ES-010 prototype) ---
    // manual/plugin: controlled by guideEnabled.
    // auto: controlled by autoGuideEnabled (separate consent — ADR-004).
    // precompute: always excluded (no user-visible moment).
    // Fail-open: any error falls back to passing the original event unchanged.
    let guideEnabled = false;
    let autoGuideEnabled = false;
    try {
      const preSnap = await read($, paneAtom);
      guideEnabled = preSnap.guideEnabled;
      autoGuideEnabled = preSnap.autoGuideEnabled;
    } catch { /* ignore; both stay false */ }

    const shouldGuide =
      (guideEnabled && (event.trigger === 'manual' || event.trigger === 'plugin')) ||
      (autoGuideEnabled && event.trigger === 'auto');

    let eventToPass = event;
    if (shouldGuide) {
      try {
        eventToPass = { ...event, instructions: composeInstructions(event.instructions) };
      } catch { /* fail-open: use original event */ }
    }

    // Delegate to SDK (with potentially augmented instructions).
    const result = await next(eventToPass);

    // A skipped compaction did not happen: nothing to count, evaluate or annotate.
    if ('skip' in result) return result;

    // --- Post-compaction state update ---
    // wasGuided reflects actual injection success: true only when composeInstructions
    // succeeded and a new event object was passed to next(). If shouldGuide was true
    // but composition threw (fail-open), eventToPass === event and wasGuided is false.
    const wasGuided = eventToPass !== event;
    const t0 = Date.now();
    try {
      const now = await $.clock.now();
      const snap = await read($, paneAtom);

      await update($, paneAtom, m => ({
        ...m,
        compactionCount: m.compactionCount + 1,
        lastCompactTrigger: event.trigger,
        // Null out stale per-window data: tokens/percent and last-turn API usage
        // are now obsolete. context.window is preserved (model unchanged).
        // costUsd, rateLimits, turns, measurements are still valid.
        context: m.context !== null
          ? { window: m.context.window, tokens: null, percent: null }
          : null,
        apiUsage: null,
      }));

      const entry = makeEntry({
        kind: 'compact',
        timestampMs: now,
        sessionId: snap.sessionId ?? '',
        // After compaction, context tokens/percent are absent until next response.
        context: { window: snap.context?.window ?? 0, tokens: undefined, percent: undefined },
        contextSource: 'session.usage',
        costUsd: snap.costUsd,
        compactTrigger: event.trigger,
        wasGuided,
        turnsBeforeCompaction: snap.turns,
        contextPercentAtCompaction: snap.context?.percent ?? null,
      });
      await update($, historyAtom, h => appendEntry(recordCompaction(h), entry));

      // ES-014: append eval entry and mark annotation pending.
      const compactionIndex = nextCompactionIndex(
        await read($, evalAtom), snap.sessionId ?? '', snap.compactionCount,
      );
      const compactionId = `${snap.sessionId ?? ''}:${compactionIndex}`;
      const evalEntry: EvalEntry = {
        compactionId,
        wasGuided,
        trigger: event.trigger,
        timestampMs: now,
        turnsAtCompaction: snap.turns,
        turnsUntilAnnotation: null,
        userAnnotation: 'skipped',
      };
      await update($, evalAtom, log => {
        const all = [...log.entries, evalEntry];
        const entries = all.length > log.maxEntries ? all.slice(all.length - log.maxEntries) : all;
        return { ...log, entries };
      });
      await update($, paneAtom, m => ({ ...m, pendingAnnotationId: compactionId, turnsUntilAnnotation: 0 }));
      await syncEval($).catch(() => {});

      $.ui.status(`ctx:${wasGuided ? 'guided-' : ''}compacted(${event.trigger})`);
    } catch {
      try { $.ui.status('ctx:err'); } catch { /* ignore observability-only failure */ }
    } finally {
      recordTiming('session.compact', Date.now() - t0);
    }
    return result;
  });

  // --- Pane rendering ---

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, event) => {
    const t0 = Date.now();
    // Resolve components first — needed in both success and error paths.
    const { Box, Text, Button } = $.ui.resolve(event);
    try {
      const snap = await read($, paneAtom);
      const history = await read($, historyAtom);
      // ES-017: fail-open read — empty log if atom is unavailable.
      const evalLog = await read($, evalAtom).catch(() => ({ entries: [], maxEntries: 200 }));
      const evalSummary = computeEvalSummary(evalLog);
      const ctx = snap.context;
      const api = snap.apiUsage;
      const advisory = evaluate(history, snap.rateLimits);
      const perf = getAllStats();
      const perfKeys = Object.keys(perf);

      const fillPct = ctx?.percent ?? null;
      const trend = contextTrend(history);
      const warnings = advisory.recommendations.filter(r => r.category === 'warning').length;
      const observations = advisory.recommendations.length - warnings;

      // ES-010/011/012: toggle handlers — fire-and-forget (onPress is void).
      const toggleGuide = () => {
        const newVal = !snap.guideEnabled;
        void update($, paneAtom, m => ({ ...m, guideEnabled: newVal }));
        if (snap.rememberPrefs) {
          void update($, prefsAtom, p => ({ ...p, guideEnabled: newVal }));
        }
      };

      const toggleRemember = () => {
        const newVal = !snap.rememberPrefs;
        void update($, paneAtom, m => ({ ...m, rememberPrefs: newVal }));
        void update($, prefsAtom, () => ({
          rememberPrefs: newVal,
          guideEnabled: snap.guideEnabled,
        }));
      };
      const toggleAutoGuide = () => {
        void update($, paneAtom, m => ({ ...m, autoGuideEnabled: !m.autoGuideEnabled }));
      };

      return (
        <Box flexDirection="column" gap={1} paddingX={1}>

          {/* Branded header */}
          <Box flexDirection="column">
            <Text><Text color='claude'>◆</Text>  Context Optimizer</Text>
            <Text dimColor>{'─'.repeat(24)}</Text>
          </Box>

          {/* Level 1 — Session Overview */}
          <Box flexDirection="column">
            <Text bold>Session Overview</Text>
            <Text>
              {'  '}
              <Text color={fillColor(fillPct)}>{fillBar(fillPct)}  {pct(fillPct)}</Text>
              <Text dimColor>  ({shortTok(ctx?.tokens ?? null)}/{shortTok(ctx?.window ?? null)} tok)</Text>
            </Text>
            <Text>  trend:  <Text color={trendColor(trend)}>{trend}</Text></Text>
            <Text>
              {'  state:  '}
              {advisory.recommendations.length === 0 ? (
                <Text color='success'>no active recommendations</Text>
              ) : (
                <>
                  {warnings > 0 && <Text color='warning'>⚠ {warnings} warning{warnings > 1 ? 's' : ''}</Text>}
                  {warnings > 0 && observations > 0 && <Text>{'  '}</Text>}
                  {observations > 0 && <Text color='claude'>ℹ {observations} observation{observations > 1 ? 's' : ''}</Text>}
                </>
              )}
            </Text>
          </Box>

          {/* Level 2 — Advisor Insights */}
          <Box flexDirection="column">
            <Text bold>Advisor</Text>
            {advisory.recommendations.length > 0 ? (
              advisory.recommendations.map(r => {
                const iconColor = r.category === 'warning' ? 'warning' : r.category === 'action' ? 'success' : 'claude';
                const icon = r.category === 'warning' ? '⚠' : r.category === 'action' ? '→' : 'ℹ';
                const confTag = r.confidence !== 'high' ? ` [${r.confidence[0]?.toUpperCase()}]` : '';
                const ev = r.evidence?.[0];
                const evText = ev !== undefined ? evidenceLine(ev) : null;
                return (
                  <Box flexDirection="column">
                    <Text>{'  '}<Text color={iconColor}>{icon}</Text>{confTag} {r.label}</Text>
                    <Text dimColor>      {r.explanation}</Text>
                    {evText !== null && (
                      <Text dimColor>      {evText}</Text>
                    )}
                  </Box>
                );
              })
            ) : (
              <Text dimColor>  No active recommendations — thresholds not reached.</Text>
            )}
          </Box>

          {/* Level 3 — Diagnostics */}
          <Box flexDirection="column">
            <Text bold>Cache (last turn)</Text>
            {api ? (
              <>
                <Text>  cache read:  {na(api.cache_read_input_tokens)}</Text>
                <Text>  cache write: {na(api.cache_creation_input_tokens)}</Text>
                <Text>  uncached in: {na(api.input_tokens)}</Text>
                <Text>  output:      {na(api.output_tokens)}</Text>
              </>
            ) : (
              <Text dimColor>  N/A — awaiting first turn with breakdown</Text>
            )}
          </Box>

          <Box flexDirection="column">
            <Text bold>Rate limits</Text>
            {snap.rateLimits.length > 0 ? (
              snap.rateLimits.map(r => (
                <Text>  {r.kind}: <Text color={r.percentUsed >= 90 ? 'warning' : r.percentUsed >= 75 ? 'claude' : undefined}>{r.percentUsed}%</Text>{r.resetsAt ? ` (resets ${r.resetsAt.slice(0, 10)})` : ''}</Text>
              ))
            ) : (
              <Text dimColor>  N/A — no rate limit data</Text>
            )}
          </Box>

          <Box flexDirection="column">
            <Text bold>Cost</Text>
            <Text>  {snap.costUsd !== null ? `$${snap.costUsd.toFixed(4)}` : 'N/A'}</Text>
          </Box>

          <Box flexDirection="column">
            <Text bold>Session</Text>
            <Text>  id:    {snap.sessionId?.slice(0, 12) ?? 'N/A'}</Text>
            <Text>  model: {snap.model ?? 'N/A'}</Text>
            <Text>  turns: {snap.turns}  measures: {snap.measurements}</Text>
            {snap.compactionCount > 0 && (
              <Text dimColor>  compactions: {snap.compactionCount}{snap.lastCompactTrigger ? ` (last: ${snap.lastCompactTrigger})` : ''}</Text>
            )}
            <Text dimColor>  history: {history.entries.length}/{history.maxEntries} entries</Text>
          </Box>

          {/* ES-010/011/012: Compaction Guidance toggles (manual + auto) + remember preference */}
          <Box flexDirection="column">
            <Text bold>Compaction Guidance <Text dimColor>(prototype)</Text></Text>
            <Box flexDirection="row">
              <Button
                key="guide-toggle"
                onPress={toggleGuide}
                variant={snap.guideEnabled ? 'primary' : undefined}
              >
                {snap.guideEnabled ? '● Active' : '○ Disabled'}
              </Button>
              <Text dimColor>
                {'  '}{snap.guideEnabled
                  ? 'Augments /compact with preservation hints'
                  : 'Enable to guide /compact summaries'}
              </Text>
            </Box>
            <Box flexDirection="row">
              <Button
                onPress={toggleAutoGuide}
                variant={snap.autoGuideEnabled ? 'primary' : undefined}
              >
                {snap.autoGuideEnabled ? '● Auto active' : '○ Auto disabled'}
              </Button>
              <Text dimColor>
                {'  '}{snap.autoGuideEnabled
                  ? 'Also guides auto-compactions (ADR-004)'
                  : 'Enable to guide engine-triggered compactions'}
              </Text>
            </Box>
            <Box flexDirection="row">
              <Button
                onPress={toggleRemember}
                variant={snap.rememberPrefs ? 'primary' : undefined}
              >
                {snap.rememberPrefs ? '◉ Remember' : '○ Remember'}
              </Button>
              <Text dimColor>
                {'  '}{snap.rememberPrefs
                  ? 'Preference saved — restored on next session'
                  : 'Preference resets each session'}
              </Text>
            </Box>
          </Box>

          {/* ES-014: Annotation widget — shown when a compaction just occurred */}
          {snap.pendingAnnotationId != null && (
            <Box flexDirection="column">
              <Text bold>Last compaction</Text>
              <Box flexDirection="row">
                <Text dimColor>  Summary useful?  </Text>
                <Button key="annotate-positive" onPress={() => {
                  const id = snap.pendingAnnotationId!;
                  const turns = snap.turnsUntilAnnotation;
                  void update($, evalAtom, log => ({
                    ...log,
                    entries: log.entries.map(e =>
                      e.compactionId === id ? { ...e, userAnnotation: 'positive' as const, turnsUntilAnnotation: turns } : e
                    ),
                  })).then(() => syncEval($)).catch(() => {});
                  void update($, paneAtom, m => ({ ...m, pendingAnnotationId: null })).catch(() => {});
                }}>👍</Button>
                <Text>  </Text>
                <Button key="annotate-negative" onPress={() => {
                  const id = snap.pendingAnnotationId!;
                  const turns = snap.turnsUntilAnnotation;
                  void update($, evalAtom, log => ({
                    ...log,
                    entries: log.entries.map(e =>
                      e.compactionId === id ? { ...e, userAnnotation: 'negative' as const, turnsUntilAnnotation: turns } : e
                    ),
                  })).then(() => syncEval($)).catch(() => {});
                  void update($, paneAtom, m => ({ ...m, pendingAnnotationId: null })).catch(() => {});
                }}>👎</Button>
                <Text>  </Text>
                <Button key="annotate-dismiss" onPress={() => {
                  const id = snap.pendingAnnotationId!;
                  void update($, evalAtom, log => ({
                    ...log,
                    entries: log.entries.map(e =>
                      e.compactionId === id ? { ...e, userAnnotation: 'dismissed' as const } : e
                    ),
                  })).then(() => syncEval($)).catch(() => {});
                  void update($, paneAtom, m => ({ ...m, pendingAnnotationId: null })).catch(() => {});
                }}>—</Button>
              </Box>
            </Box>
          )}

          {/* ES-017: Evaluation Data — aggregate evalAtom stats per group */}
          {evalSummary.totalEntries > 0 && (
            <Box flexDirection="column">
              <Text bold>
                {'Evaluation Data '}
                <Text dimColor>
                  ({evalSummary.totalEntries} entr{evalSummary.totalEntries === 1 ? 'y' : 'ies'}
                  {evalSummary.precomputeExcluded > 0 ? `, ${evalSummary.precomputeExcluded} precompute excl.` : ''})
                </Text>
              </Text>
              {/* Group A */}
              <Text>
                {'  '}
                <Text dimColor>Unguided (A)</Text>
                {'  total:'}{evalSummary.groupA.total}
                {'  annotated:'}{evalSummary.groupA.annotated}
                {'  skipped:'}{evalSummary.groupA.skipped}
              </Text>
              {evalSummary.groupA.total > 0 && (
                <>
                  <Text dimColor>
                    {'    response: '}
                    {evalSummary.groupA.responseRate !== null
                      ? `${evalSummary.groupA.annotated}/${evalSummary.groupA.total}=${Math.round(evalSummary.groupA.responseRate * 100)}%`
                      : '—'}
                    {'   satisfaction: '}
                    {evalSummary.groupA.satisfactionRate !== null
                      ? `${evalSummary.groupA.positive}/${evalSummary.groupA.annotated}=${Math.round(evalSummary.groupA.satisfactionRate * 100)}%`
                      : '—'}
                  </Text>
                  <Text dimColor>
                    {'    pos:'}{evalSummary.groupA.positive}
                    {'  neg:'}{evalSummary.groupA.negative}
                    {'  dis:'}{evalSummary.groupA.dismissed}
                  </Text>
                </>
              )}
              {/* Group B */}
              <Text>
                {'  '}
                <Text dimColor>Guided (B)</Text>
                {'    total:'}{evalSummary.groupB.total}
                {'  annotated:'}{evalSummary.groupB.annotated}
                {'  skipped:'}{evalSummary.groupB.skipped}
              </Text>
              {evalSummary.groupB.total > 0 && (
                <>
                  <Text dimColor>
                    {'    response: '}
                    {evalSummary.groupB.responseRate !== null
                      ? `${evalSummary.groupB.annotated}/${evalSummary.groupB.total}=${Math.round(evalSummary.groupB.responseRate * 100)}%`
                      : '—'}
                    {'   satisfaction: '}
                    {evalSummary.groupB.satisfactionRate !== null
                      ? `${evalSummary.groupB.positive}/${evalSummary.groupB.annotated}=${Math.round(evalSummary.groupB.satisfactionRate * 100)}%`
                      : '—'}
                  </Text>
                  <Text dimColor>
                    {'    pos:'}{evalSummary.groupB.positive}
                    {'  neg:'}{evalSummary.groupB.negative}
                    {'  dis:'}{evalSummary.groupB.dismissed}
                  </Text>
                </>
              )}
              {/* ES-018: explicit export to a new local file (ADR-006) */}
              <Box flexDirection="row">
                <Button key="export-eval" onPress={() => exportEval($)}>Export JSON</Button>
                <Text dimColor>{'  Saves a local file, nothing is sent'}</Text>
              </Box>
            </Box>
          )}

          {perfKeys.length > 0 && (
            <Box flexDirection="column">
              <Text bold>Overhead (p50 / p95 ms)</Text>
              {perfKeys.map(key => {
                const s = perf[key]!;
                return (
                  <Text dimColor>  {key}: {s.p50Ms.toFixed(1)} / {s.p95Ms.toFixed(1)} (n={s.count})</Text>
                );
              })}
            </Box>
          )}

        </Box>
      );
    } catch {
      return <Box><Text dimColor>Context Optimizer — render error</Text></Box>;
    } finally {
      recordTiming('ui.render', Date.now() - t0);
    }
  });
};
