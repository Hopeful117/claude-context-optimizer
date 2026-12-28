# ES-018 — Evaluation Data Export

- Status: **Gates 1 and 2 — Awaiting Human Approval**
- Date: 2026-12-28
- Base: `main` (`8b30bc5` — ES-017, v1.0.5)
- Version target: `1.0.6`
- Governing ADR: ADR-006 (Proposed)

---

## Objective

Let the user export the raw `evalAtom` entries to a local JSON file from the pane, so the ES-016 analysis can be reproduced outside the plugin. This is Option C, deferred by ES-016 until a data-flow ADR exists.

## In scope

1. An "Export JSON" button in the "Evaluation Data" section.
2. A pure function that builds the export from an allowlist of fields.
3. A fail-open export function, tested with injected dependencies.
4. Unit tests and documentation reconciliation.

## Out of scope

- Import, automatic export, clipboard, CSV, or export of `historyAtom`.
- Any change to `evalAtom`, `paneAtom`, their shapes, or data collection.
- Verdict computation.

## Acceptance Criteria

| # | Criterion |
|---|---|
| AC-1 | The button is shown only when `evalAtom` has at least one entry |
| AC-2 | One press writes one new file at the ADR-006 location and never overwrites a file |
| AC-3 | The file holds only the ADR-006 fields; no raw session ID and no unknown field appears in it |
| AC-4 | All entries are exported in order, `precompute` included |
| AC-5 | The export makes no network, process, MCP, model or clipboard call |
| AC-6 | Each failure (read, home, write) is caught and reported, and leaves `evalAtom` unchanged |
| AC-7 | TypeScript compiles without error and `claude plugin test .` passes |

## Workflow Documents

- Repository Analysis: `docs/stories/ES-018-repository-analysis.md`
- Implementation Plan: `docs/stories/ES-018-implementation-plan.md`
