# ES-018 — Evaluation Data Persistence and Export

- Status: **Implemented — Pending Review** (Gates 1 and 2 approved 2026-12-28)
- Date: 2026-12-28
- Base: `main` (`8b30bc5` — ES-017, v1.0.5)
- Version target: `1.0.6`
- Governing ADR: ADR-006 (Accepted)

---

## Objective

Keep evaluation entries across sessions, then let the user export them to a local JSON file from the pane, so the ES-016 analysis can be reproduced outside the plugin. This is Option C, deferred by ES-016 until a data-flow ADR exists.

## In scope

0. Persist the evaluation log in `$.store`. Today it is lost when the session ends.
1. An "Export JSON" button in the "Evaluation Data" section.
2. A pure function that builds the export from an allowlist of fields.
3. A fail-open export function, tested with injected dependencies.
4. Unit tests and documentation reconciliation.

## Out of scope

- Import, automatic export, clipboard, CSV, or export of `historyAtom`.
- Any new collected field, or any change to atom shapes.
- Persistence of `prefsAtom`, which has the same defect (Repository Analysis F4).
- Verdict computation.

## Acceptance Criteria

| # | Criterion |
|---|---|
| AC-0 | Entries and annotations survive session end, `/clear` and `/resume`, and a store failure never blocks compaction |
| AC-1 | The button is shown only when the log has at least one entry |
| AC-2 | One press writes one new file at the ADR-006 location and never overwrites a file |
| AC-3 | The file holds only the ADR-006 fields; no raw session ID and no unknown field appears in it |
| AC-4 | All entries are exported in order, `precompute` included |
| AC-5 | The export makes no network, process, MCP, model or clipboard call |
| AC-6 | Each failure (read, home, write) is caught and reported, and leaves the log unchanged |
| AC-7 | TypeScript compiles without error and `claude plugin test .` passes |

## Workflow Documents

- Repository Analysis: `docs/stories/ES-018-repository-analysis.md`
- Implementation Plan: `docs/stories/ES-018-implementation-plan.md`
- Engineering Report: `docs/stories/ES-018-engineering-report.md`
