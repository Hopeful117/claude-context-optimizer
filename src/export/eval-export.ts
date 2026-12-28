import type { EvalLog, UserAnnotation } from '../../types';
import { EVAL_SHAPE } from '../eval/eval-store';

export const EXPORT_SCHEMA = 'context-optimizer/eval-export-1';
export const EXPORT_DIR = 'context-optimizer-exports';

const TRIGGERS = ['manual', 'plugin', 'auto', 'precompute'] as const;

export type ExportedEntry = {
  session: string;
  compactionIndex: number | null;
  wasGuided: boolean;
  trigger: (typeof TRIGGERS)[number] | 'unknown';
  timestampMs: number;
  turnsAtCompaction: number;
  turnsUntilAnnotation: number | null;
  userAnnotation: UserAnnotation;
};

export type EvalExport = {
  schema: typeof EXPORT_SCHEMA;
  exportedAtMs: number;
  sourceShape: typeof EVAL_SHAPE;
  entryCount: number;
  maxEntries: number;
  entries: ExportedEntry[];
};

/**
 * Builds the export field by field (ADR-006 §4 allowlist): a field added to EvalEntry
 * is not exported by accident. Raw session IDs become s1, s2… by first appearance.
 */
export function buildEvalExport(log: EvalLog, nowMs: number): EvalExport {
  const labels = new Map<string, string>();
  const entries = log.entries.map((e): ExportedEntry => {
    const cut = e.compactionId.lastIndexOf(':');
    const sessionId = cut === -1 ? e.compactionId : e.compactionId.slice(0, cut);
    const suffix = cut === -1 ? '' : e.compactionId.slice(cut + 1);
    const session = labels.get(sessionId) ?? `s${labels.size + 1}`;
    labels.set(sessionId, session);
    return {
      session,
      compactionIndex: /^\d+$/.test(suffix) ? Number(suffix) : null,
      wasGuided: e.wasGuided,
      trigger: TRIGGERS.find(t => t === e.trigger) ?? 'unknown',
      timestampMs: e.timestampMs,
      turnsAtCompaction: e.turnsAtCompaction,
      turnsUntilAnnotation: e.turnsUntilAnnotation,
      userAnnotation: e.userAnnotation,
    };
  });
  return {
    schema: EXPORT_SCHEMA,
    exportedAtMs: nowMs,
    sourceShape: EVAL_SHAPE,
    entryCount: entries.length,
    maxEntries: log.maxEntries,
    entries,
  };
}

/** eval-20261118T013000123Z.json — no character that Windows forbids. */
export function exportFileName(nowMs: number): string {
  return `eval-${new Date(nowMs).toISOString().replace(/[-:.]/g, '')}.json`;
}

export type ExportDeps = {
  readLog: () => Promise<EvalLog>;
  home: () => Promise<string | undefined>;
  now: () => Promise<number>;
  /** Creates the file; `isSet` is false when it already exists. */
  writeNew: (path: string, text: string) => Promise<{ isSet: boolean }>;
};

export type ExportResult =
  | { ok: true; path: string; count: number }
  | { ok: false; reason: string };

/** Runs one export. Never throws (ADR-006 §6). */
export async function runEvalExport(deps: ExportDeps): Promise<ExportResult> {
  let reason = 'evaluation data could not be read';
  try {
    const log = await deps.readLog();
    if (log.entries.length === 0) return { ok: false, reason: 'no evaluation data' };
    reason = 'home directory not found';
    const home = await deps.home();
    if (!home) return { ok: false, reason };
    reason = 'file could not be written';
    const now = await deps.now();
    const path = `${home.replace(/[\\/]+$/, '')}/${EXPORT_DIR}/${exportFileName(now)}`;
    const text = `${JSON.stringify(buildEvalExport(log, now), null, 2)}\n`;
    const { isSet } = await deps.writeNew(path, text);
    return isSet
      ? { ok: true, path, count: log.entries.length }
      : { ok: false, reason: 'file already exists' };
  } catch {
    return { ok: false, reason };
  }
}
