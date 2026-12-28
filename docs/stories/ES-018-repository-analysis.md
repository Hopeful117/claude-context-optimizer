# ES-018 — Repository Analysis

- Story: `docs/stories/ES-018-eval-data-export.md`
- Date: 2026-12-28
- Base commit: `8b30bc5` (v1.0.5)
- Status: **Gate 1 — Approved** (2026-12-28)

---

## 1. Current state

- `evalAtom` (`hooks/register.tsx`) has shape `eval-2` and a cap of 200 entries. Every field needed for the export exists, but the data is session-scoped, see F3.
- `ui.render` already reads `evalAtom` fail-open and shows the "Evaluation Data" section when it has entries. The button belongs there.
- `hooks/` and `src/` contain no `$.store` call.
- The plugin performs no file-system, process or network call today.
- Reported baseline: 194 tests pass (ES-017 engineering report). It was not re-run for this analysis, see §4.

## 2. SDK capabilities

Source: the published [type declarations](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts), read on 2026-12-28. They may be newer than the installed version.

| Need | API | Finding |
|---|---|---|
| Write a file | `$.fs.write(path, text, { ifVersion: 0 })` | Creates parent directories. With `ifVersion: 0`, writes only if the file is absent and answers `{ isSet, version }` |
| Find the home directory | `$.env.get("HOME")` | The name must be a string literal |
| Clipboard | `$.ui.copy({ text, surface })` | Can answer `no-surface`, `no-clipboard`, `unanswered` or `refused` |
| Button | `onPress` | Accepts an async handler |
| Feedback | `$.ui.toast(text)` | Short message, needs no new persisted state |

## 3. Findings

**F1 — `compactionId` contains the raw session ID.** It is `${sessionId}:${compactionIndex}`. ES-016 §8 describes all stored fields as "integers, booleans, or enums", which is not accurate for this one. ADR-006 §3 replaces it on export.

**F2 — `compactionId` may not be unique.** `session.start` resets `compactionCount` to 0. If a session restarts under the same ID, its next compaction reuses `:1`, and an annotation would update both entries because the update matches on `compactionId`. This comes from reading the code and was not reproduced. It becomes more likely once entries persist, so the plan derives the index from the stored log.

**F3 — `evalAtom` does not persist across sessions.** Atoms are kept in `$.state`, which the [mods documentation](https://code.claude.com/docs/en/plugins/mods/interface.md#keep-state) says is lost at session end, `/clear`, `/resume` and `/branch`. ADR-005 (Context), ES-016 §6.2 and §6.3 say the opposite. ES-016 §6.2 also says the store cannot be read externally, while the documentation describes it as a JSON file under `~/.claude/plugins/store/`. Established from the code and documentation, not yet observed in Claude Desktop.

**F4 — `prefsAtom` has the same defect.** The ES-012 "Remember" toggle would not survive a session. Outside this story.

## 4. Limits of this analysis

- `claude plugin test .` could not run in the cloud environment used here: hooks modules are disabled by policy. Tests must run on a machine where mods load. They were later run on one, see the engineering report.
- The DevLog Story Agent was called first and failed (`PROVIDER_INCOMPLETE_RESPONSE`). The conclusions rely on repository evidence and the SDK declarations only.
- The MRV items listed in ES-016 §7 remain unconfirmed, so exported data is not yet validated evidence.
