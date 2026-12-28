# ES-018 — Implementation Plan

- Story: `docs/stories/ES-018-eval-data-export.md`
- Date: 2026-12-28
- Status: **Gate 2 — Awaiting Human Approval**

---

| File | Change |
|---|---|
| `src/export/eval-export.ts` | New: `buildEvalExport`, `exportFileName`, `runEvalExport` |
| `src/export/eval-export.test.ts` | New: unit tests |
| `hooks/register.tsx` | One import, one press handler, one button |
| `.claude-plugin/plugin.json`, `AGENTS.md`, `docs/roadmap.md`, `docs/architecture/README.md` | Version 1.0.6 and documentation |

## D1 — Pure functions

- `buildEvalExport(log, nowMs)` returns the ADR-006 envelope and entries, built field by field.
- `exportFileName(nowMs)` returns `eval-YYYYMMDDTHHMMSSmmmZ.json`, without characters that Windows forbids.

## D2 — `runEvalExport(deps)`

`deps` provides `readLog`, `home`, `now` and `writeNew`. The function returns `{ ok: true, path, count }` or `{ ok: false, reason }` and never throws. Injecting the calls makes every failure testable without the SDK.

## D3 — Pane

The handler passes `$` calls to `runEvalExport`, then shows the path or the failure with `$.ui.toast`, itself guarded. The log is read again at press time, so the file does not depend on the last render. No atom or shape changes.

`hooks/register.tsx` is also being touched by the work on pending manual validations, so the change there stays minimal.

## D4 — Tests

1. Allowlist: an extra field on an entry never reaches the output.
2. The raw session ID is absent from the serialized text, and labels are stable within a file.
3. Order, `precompute` entries, null values, unreadable `compactionId` and unknown triggers.
4. Empty log and 200-entry log.
5. File name format.
6. Failures: read error, missing home, write error, and file already present.

## D5 — Verification

- `claude plugin test .` and a TypeScript check on a machine where mods load.
- Manual, in Claude Desktop: the button appears with data, the file is created, the message is visible.
