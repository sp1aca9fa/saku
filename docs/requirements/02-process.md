# 02. Process

## Rolling-wave planning
- **Stable:** vision, pillars, integrity rules.
- **Detailed:** the stages in development (the index's Status table; stages B and C during stage A, decisions log 2026-11-01) and the next one.
- **Loose:** later stages, specified at the stage review before they start.

## Stage reviews
At the end of every stage (each F item in stage F), after the stage file's completion check against `REQUIREMENTS.md` (each gap it lists is fixed first or recorded in the review with its plan): demo (a walk-through of what the stage built; CLI output and reports before D1), retrospective (what worked, what didn't, what was learned), target review if due, then detailed planning of the next stage. Recorded in `docs/stage-reviews.md`.

## Backlog rule
New ideas during a stage go to `docs/backlog.md`, evaluated at the next stage review against the pillars; a reviewer's idea that fits the current stage is built instead (standing rule 2026-10-29, `docs/agents.md`). Uncertain ideas get a small, time-boxed experiment first, on synthetic or stored data, recorded in the idea's backlog entry.

## Decision log
Every requirement change and change of direction gets an entry in `14-decisions-log.md` (append-only: a past entry found wrong is corrected by a new entry).

## AI-maintained components
Components the owner names are reviewed, and some improved or extended, by Claude on a schedule or on command, each under a contract in `docs/ai-maintained.md` (purpose, mode, cadence, machine checks, inputs, what Claude may do alone, what needs the owner, what never changes, log, output, reviewer), approved by the owner in plain words once. Ideas are logged before they are tested; every test counts as a trial; Improve-mode rule and formula changes apply only at the yearly target review, except a bug fix (the code not matching its documented formula), fixed at once; the robustness score is revised outside that rhythm before its validation has passed and after a failed known-answer test or predictive check (09 "Score validation"). The app itself makes no AI calls.

## External reviews
Before development and at the review at the end of each lettered stage (A-E; an F item when the owner asks), the owner runs fresh review sessions with only the documents (no memory, no prior chat), one lens each: pre-mortem, red team, data pipeline, statistics, beginner UX, feasibility for one beginner developer. A human developer review is welcome.

