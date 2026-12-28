# MRV — Claude Desktop checklist

The 15 pending validations (MRV-006 to 010, MRV-ES015-1 to 5, MRV-ES017-1 to 5) are covered by
`hooks/register.runtime.test.ts`, which drives the real `hooks/register.tsx` with the
`claude-code/testing` kit. **None of them is confirmed in Claude Desktop yet.** The kit fires the
events itself, so it cannot show that Desktop fires them, paints the pane, or keeps the data.

## To do in Claude Desktop (about 10 minutes)

Record the date, the Claude Code version and the result of each step.

| # | Do | Expect | Confirms |
|---|---|---|---|
| 1 | Open a new session with the plugin | Pane opens; no "Evaluation Data" section | MRV-ES017-1 |
| 2 | Run 2 turns, then `/compact` | `compactions: 1 (last: manual)`; "Summary useful?" appears; "Evaluation Data (1 entry)", Unguided (A) `total:1` | MRV-006, 008, ES017-2 |
| 3 | Run one turn that uses a subagent | `turns:` goes up by 1, not 2 | MRV-007 (turn filter only) |
| 4 | Press 👍 | Widget disappears; `response: 1/1=100%   satisfaction: 1/1=100%` | MRV-008, ES017-3 |
| 5 | Enable guidance, `/compact`, press — | Guided (B) `total:1`, `dis:1` | MRV-ES015-1, ES017-2, ES017-3 |
| 6 | `/compact` twice without annotating, then press 👎 | Guided (B) `total:3  annotated:2  skipped:1`, `neg:1` | MRV-ES015-2, ES015-3 |
| 7 | Run `/clear` | Note whether "Evaluation Data" is still there | Persistence, see below |
| 8 | Enable "Remember", quit Desktop, start a new session | Note whether the guidance preference and "Evaluation Data" are still there | Persistence, see below |

## Not observable by hand

| Item | Why | Evidence available |
|---|---|---|
| MRV-007 and 009 (counter value) | The pane does not display `turnsUntilAnnotation` | Automated test |
| MRV-010, MRV-ES017-5 | A state read or write failure cannot be provoked from Desktop | Automated test |
| MRV-ES015-4, ES015-5 | Needs state left by an older version | Automated test |
| MRV-ES017-4 | A `precompute` compaction cannot be triggered on demand | Automated test |

## Open question: does the evaluation log survive a session?

The stories and ADR-005 assume that atoms are saved in `$.store`. The code uses `atom()` / `update()`,
which go to `$.state`, and the
[mods documentation](https://code.claude.com/docs/en/plugins/mods/interface.md#keep-state) says that
`$.state` lasts until the session ends or the user runs `/clear`, `/resume` or `/branch`.
If steps 7 and 8 confirm it, the evaluation log cannot reach 5 annotated events per group across
sessions, and "Remember" (ES-012) does not remember. Fixing it means saving to `$.store`, which is a
design change to approve separately.

> **Since ES-018 (v1.0.6):** the evaluation log is also kept in `$.store`, so "Evaluation Data" should survive `/clear` and a restart. The "Remember" preference is unchanged.
