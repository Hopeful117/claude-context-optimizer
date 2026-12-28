# ES-018 — Implementation Plan

- Story: `docs/stories/ES-018-eval-data-export.md`
- Date: 2026-12-28
- Status: **Gate 2 — Awaiting Human Approval**

---

| File | Change |
|---|---|
| `src/eval/eval-store.ts` and its test | New: read, append, annotate and cap the stored log |
| `src/export/eval-export.ts` | New: `buildEvalExport`, `exportFileName`, `runEvalExport` |
| `src/export/eval-export.test.ts` | New: unit tests |
| `hooks/register.tsx` | Persist in the compaction and annotation handlers, reload at session start and reset, export handler and button |
| `.claude-plugin/plugin.json`, `AGENTS.md`, `docs/roadmap.md`, `docs/architecture/README.md` | Version 1.0.6 and documentation |

## D0 — Persistence

- Functions take injected `get` and `set` calls. A write reads the log, applies the change, and writes with `ifVersion`, with at most 3 attempts.
- `session.start` and the existing `session.end` reset path reload `evalAtom` from the store. The `/branch` reset is covered through `classic.SessionStart`, as the documentation recommends.
- The compaction index is one more than the highest stored index for that session, which fixes F2.
- In `session.compact`, the store write happens after `next()`, inside the existing guarded block.

## D1 — Pure functions

- `buildEvalExport(log, nowMs)` returns the ADR-006 envelope and entries, built field by field.
- `exportFileName(nowMs)` returns `eval-YYYYMMDDTHHMMSSmmmZ.json`, without characters that Windows forbids.

## D2 — `runEvalExport(deps)`

`deps` provides `readLog`, `home`, `now` and `writeNew`. The function returns `{ ok: true, path, count }` or `{ ok: false, reason }` and never throws. Injecting the calls makes every failure testable without the SDK.

## D3 — Pane

The handler passes `$` calls to `runEvalExport`, then shows the path or the failure with `$.ui.toast`, itself guarded. The log is read again at press time, so the file does not depend on the last render. No shape changes.

PR #26 also edits the `session.compact` handler and the buttons. This work starts from `main` and is reconciled with it once it merges.

## D4 — Tests

1. Allowlist: an extra field on an entry never reaches the output.
2. The raw session ID is absent from the serialized text, and labels are stable within a file.
3. Order, `precompute` entries, null values, unreadable `compactionId` and unknown triggers.
4. Empty log and 200-entry log.
5. File name format.
6. Persistence: append, annotate, cap, version conflict, store failure, reload, index after a restart.
7. Failures: read error, missing home, write error, and file already present.

## D5 — Verification

- `claude plugin test .` and a TypeScript check on a machine where mods load.
- Manual, in Claude Desktop: entries survive a restart and `/clear`, the button appears with data, the file is created, the message is visible.
