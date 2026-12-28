# ES-018 — Engineering Report

- Story: `docs/stories/ES-018-eval-data-export.md`
- Date: 2026-12-28
- Version: v1.0.6
- Status: **Pending Review**. `claude plugin test .` has not been run on this branch.

---

## Summary

The evaluation log now survives session end, `/clear`, `/resume` and `/branch`, and an "Export JSON" button writes it to a new local file. Before this story, the log was lost with each session, contrary to what ADR-005 assumed.

## What changed

| File | Change |
|---|---|
| `src/eval/eval-store.ts` | Parse, merge and synchronize the log with `$.store`; next compaction index |
| `src/export/eval-export.ts` | Allowlisted export, file name, fail-open export run |
| `hooks/register.tsx` | Synchronize at session start, reset, compaction and annotation; export button |
| `src/eval/eval-store.test.ts`, `src/export/eval-export.test.ts` | Unit tests |
| `hooks/eval-export.runtime.test.ts` | Tests that drive the real plugin through the SDK test kit |

## Design notes

- One operation, `syncEvalLog`, merges the session's log with the stored one in both directions. An entry whose write failed is saved by the next synchronization.
- On the same entry, an annotation wins over `skipped`. Two entries that share an ID at different times are both kept.
- The pane reads `evalAtom`, refreshed from the store, so "Evaluation Data" now covers all sessions.

## Verification

| Check | Result |
|---|---|
| `claude plugin validate .` | Passed with warnings (no plugin icon, no install line in the README) |
| TypeScript, against the published SDK declarations | No error in the new files. The remaining errors are in code this story does not touch |
| Unit tests, run in Node with a substitute for the SDK test module | pass 218, fail 0 |
| Real `register.tsx`, run in Node with a hand-made engine | Persistence, reset, export and failure scenarios passed |
| `claude plugin test .` | **Not run**: hooks modules are disabled in the cloud environment used |
| Claude Desktop | **Not run** |

The Node runs are not a substitute for the official runner. `hooks/eval-export.runtime.test.ts` has only been type-checked.

## Manual runtime validation

| ID | Behavior |
|---|---|
| MRV-ES018-1 | Entries and annotations are still shown after restarting Claude Code and after `/clear` |
| MRV-ES018-2 | "Export JSON" creates a file in `~/context-optimizer-exports/` and shows its path |
| MRV-ES018-3 | The file contains no session ID |

## Known limits

- Requires Claude Code 2.1.333 or later for persistence and export.
- Entries lost before this version cannot be recovered.
- The ES-012 "Remember" preference is still session-only. It needs its own story.
