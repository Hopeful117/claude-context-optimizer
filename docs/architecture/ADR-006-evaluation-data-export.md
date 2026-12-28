# ADR-006 — Evaluation Data Persistence and User-Triggered Export

- Status: **Accepted** (approved by Ludo, 2026-12-28)
- Date: 2026-12-28
- Supersedes: —
- Related: ADR-001 (integration boundary), ADR-002 (privacy), ADR-005 §5–§7 (evaluation data policy), ES-016 §6.2 Option C, ES-018

---

## Context

ADR-005 §5 states that the evaluation dataset "can be inspected, exported, and re-analyzed at any point". Inspection exists since ES-017, as aggregates only. Export does not.

The data also does not last. ADR-005 and ES-016 §6.3 assume `evalAtom` persists in `$.store`. The code never calls `$.store`: `evalAtom` is an `atom()`, which `read` and `update` keep in `$.state`. The [mods documentation](https://code.claude.com/docs/en/plugins/mods/interface.md#keep-state) states that `$.state` lasts until the session ends or the user runs `/clear`, `/resume` or `/branch`. An export of `evalAtom` alone would therefore hold the current session only, usually 1 to 3 compactions, when ADR-005 needs at least 5 annotated events per group.

ES-016 deferred the export (Option C) until an ADR covers its data flow, because the data leaves the plugin boundary. This is that ADR. It decides where the dataset is kept, what leaves, where it goes, when, and what happens on failure.

---

## Decision

### 1. Source: a log persisted in `$.store`

Each evaluation entry, and each later annotation, is also written to `$.store` under the key `eval-log`, with the same fields and the same 200-entry cap as `evalAtom`. The export and the "Evaluation Data" section read this log. `evalAtom` remains the reactive copy that redraws the pane, and is reloaded from the store when a session starts or is reset.

Writes use `{ ifVersion }` with a bounded retry, because two sessions can write at once. `$.store` is a local JSON file under `~/.claude/plugins/store/`, removed after `cleanupPeriodDays` without use. This adds no collected field.

Versioned `$.store` calls and `ifVersion` on `$.fs.write` require Claude Code 2.1.333 or later. On an older version the log stays session-only and the export reports a failure.

A stored value in a format this version does not know is never overwritten.

Entries lost before this change cannot be recovered.

### 2. Trigger: an explicit press, every time

One press of an export button in the pane produces one export. There is no automatic, scheduled or on-exit export, and no remembered consent.

### 3. Destination: a new local file

The export is written with `$.fs.write` to:

```
<home>/context-optimizer-exports/eval-<UTC timestamp>.json
```

- `<home>` is `HOME`, or `USERPROFILE` when `HOME` is unset. If neither is set, the export fails and reports it. It never falls back to the working directory, where the file could be committed by accident.
- The write uses `{ ifVersion: 0 }`, so it only ever creates a file and never overwrites one.
- "Local" means the machine that runs the session. In a cloud session, that is the container.

### 4. Content: an allowlist

The file is built field by field. A field added to `EvalEntry` later is not exported until this ADR is amended.

| Exported field | Source | Transformation |
|---|---|---|
| `session` | `compactionId` prefix | Replaced by `s1`, `s2`, … in order of first appearance |
| `compactionIndex` | `compactionId` suffix | Integer, or null if unreadable |
| `wasGuided` | same | None |
| `trigger` | same | One of `manual`, `plugin`, `auto`, `precompute`; anything else becomes `unknown` |
| `timestampMs` | same | None |
| `turnsAtCompaction` | same | None |
| `turnsUntilAnnotation` | same | None |
| `userAnnotation` | same | None |

The envelope holds `schema` (`context-optimizer/eval-export-1`), `exportedAtMs`, `sourceShape` (`eval-2`), `entryCount` and `maxEntries`.

**The raw session ID is not exported.** It would let a reader match the file to a local transcript, and the analysis only needs to group entries by session. The labels are local to one file: `s1` in two exports is not necessarily the same session. Use `timestampMs` to match entries across files.

`precompute` entries are exported, not filtered. ADR-005 excludes them at analysis time, and the file should stay a faithful copy.

### 5. No network

The export path makes no `$.http`, `$.mcp`, `$.process` or model call. The clipboard is not used either (see Alternatives).

### 6. Fail-open

Any export failure (store read, missing home, refused write) is caught in the press handler and reported in one short message. It never changes the log, never blocks the pane, and never touches the event pipeline.

### 7. Retention

The plugin never reads, updates or deletes an exported file. Once written, it belongs to the user. An export does not clear the log. If a `$.store` write fails, `evalAtom` still holds the entry for the current session.

---

## Consequences

- ADR-005 and ES-016 need a correction note on where the data lives.
- The plugin gains its first file-system write. It is limited to one directory and one function.
- ADR-002 holds: the file contains integers, booleans, enums and timestamps, with no conversation content. Timestamps do reveal when the user worked, so sharing the file remains the user's decision.
- Datasets larger than 200 entries can be kept by exporting periodically, then merging on `timestampMs`.
- A change to the exported fields requires a new `schema` value and an amendment here.

---

## Alternatives Considered

**Exporting `evalAtom` without persisting it.** Rejected. Each file would cover one session, and an unexported session would be lost.

**Clipboard (`$.ui.copy`).** Rejected for this version. Clipboard managers and synchronized clipboards can send the content to other devices, which weakens the "no network" guarantee. The API can also answer `no-clipboard` or `unanswered` in a desktop surface, and the desktop app is this plugin's main target.

**File in the session's working directory.** Rejected. It pollutes the user's repository and risks an accidental commit.

**Exporting `compactionId` unchanged.** Rejected. It contains the raw session ID, which the analysis does not need.

**CSV.** Rejected for now. JSON keeps types and nulls intact and converts to CSV easily.

**Exporting `historyAtom` as well.** Out of scope. ES-016 §5.2 found no reliable join between the two atoms.
