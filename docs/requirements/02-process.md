# 02. Process

## Rolling-wave planning
- **Stable:** vision, pillars, integrity rules.
- **Detailed:** the current and next stage.
- **Loose:** later stages, specified at the stage review before they start.

## Stage reviews
At the end of every stage: demo, retrospective (what worked, what didn't, what was learned), target review if due, completion check against `REQUIREMENTS.md`, then detailed planning of the next stage. Recorded in `docs/stage-reviews.md`.

## Backlog rule
New ideas during a stage go to `docs/backlog.md`, evaluated at the next stage review against the pillars. Uncertain ideas get a small, time-boxed experiment first.

## Decision log
Every change of direction is recorded in `14-decisions-log.md`.

## AI-maintained components
Components the owner names are reviewed, and some improved or extended, by Claude on a schedule or on command, each under a contract in `docs/ai-maintained.md` (mode, cadence, machine checks, what Claude may do alone, what needs the owner, what never changes, log, output, reviewer). Ideas are logged before they are tested; every test counts as a trial; rule and formula changes apply only at the yearly target review, except bug fixes. The app itself makes no AI calls.

## External reviews
Before development and at major stage reviews, the owner runs fresh review sessions with only the documents (no memory, no prior chat), one lens each: pre-mortem, red team, data pipeline, statistics, beginner UX, feasibility for one beginner developer. A human developer review is welcome.

