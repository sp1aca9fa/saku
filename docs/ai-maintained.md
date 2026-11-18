# AI-maintained components

Some parts of Saku are reviewed and improved by Claude on a schedule or on command, not only when a task asks for it (requirements 02, "AI-maintained components"). The app itself still makes no AI calls: plain server jobs compute, and Claude reads their output in a Claude Code session.

The pattern follows model risk management practice (ongoing monitoring, outcomes analysis, periodic review, a change log, effective challenge) and champion/challenger testing: a new version runs beside the current one and replaces it only on evidence it did not help create.

## The contract (one per component, below)

| Field | Says |
|---|---|
| Purpose | What the component does and why it is maintained by Claude |
| Mode | **Watch** (check consistency, report), **Improve** (propose changes), **Generate** (create new items, such as strategies) |
| Cadence | Schedule and manual command (`/maintain <component>`) |
| Machine checks | Checks run by plain code on every run, no AI; their failures start a review |
| Inputs | What Claude reads (reports, logs, records), never raw market data in public files |
| May do alone | What Claude does without asking, with limits (counts per month) |
| Needs the owner | What goes to `actions.md`, in plain words |
| Never | Lines that no round crosses (the integrity rules, and the component's own) |
| Log | Where each round's ideas, tests and results go (append-only; a failed idea is kept) |
| Output | A one-page round summary in `private/ops/rounds/`; decisions in `actions.md` |
| Review | Which agent checks the round against this contract |

Rules for every component:
- **Idea before test.** Every idea is logged with its reason before it is tested; the log is append-only and hash-chained like forward records.
- **Every test counts.** Each tested variant (failed ones too) is a trial in the component's trial count.
- **No change to fit known results.** A change is never aimed at one strategy's outcome or one known event; it is stated in general terms and applied to everything.
- **Changes on a rhythm.** Generate-mode output follows its own limits; Improve-mode changes to rules or formulas apply only at the yearly target review, except a bug fix (the code not matching its documented formula), which is fixed at once as a normal change. The robustness score is also revised before its validation has passed and after a failed known-answer test or predictive check (requirements 09 "Score validation").
- **Owner approves rules, not details.** The owner approves each contract in plain words once; an independent reviewer agent checks each round against it.

## Components

### 1. Exploratory strategies (Generate; stage B4)
- **Purpose:** find strategies beyond the research library, using variations of registered strategies and new ideas with a stated reason.
- **Cadence:** server sweep weekly (no AI); Claude round monthly and on command.
- **Machine checks:** the sweep tries mechanical variations of every registered strategy (neighboring parameters, another signal fund, another held fund from the universe, a leverage step, a filter added or removed, another evaluation frequency) and writes a compact report: per variant, results across separate periods and crises, deflated Sharpe at the exploration trial count.
- **May do alone:** log ideas, test them, register at most 3 exploratory strategies per month (labeled "hypothesis, not evidence"), mark one retired when its forward record says so (never deleted).
- **Needs the owner:** raising the monthly limit; a new kind of variation that needs an engine feature.
- **Never:** pick a variant whose edge comes from one period or one event; count only the winners; move a strategy into the research library (that needs a cited study).
- **Open, decided when B4 is built:** how Claude reads the server's report before the MCP server (E1) exists; the retirement rule.

### 2. Robustness score (Watch, Improve; from B3)
- **Purpose:** keep the score honest: points deducted where due, none given where not.
- **Cadence:** machine checks on every computation; Claude review monthly and on command; changes at the yearly target review once validation has passed (before that, and after a failed check, as requirements 09 "Score validation").
- **Machine checks:** the known-answer tests (09); invariants proposed at the first review (for example: more leverage with the same rules never raises crisis survival; more trials never raise statistical confidence; small shifts of the start date move the score only a little).
- **Claude review:** look for scores that disagree with what the strategy did (high score, deep crisis loss); components that never move; once 12 months of forward data exist, whether the score at registration predicted forward results (outcomes analysis).
- **May do alone:** report, add a proposal to the next review's list, fix a bug.
- **Needs the owner:** each formula change at the review, in plain words with its effect on every strategy shown before and after.
- **Never:** change the formula to move a named strategy; reuse the held-out period; drop the old version (both stay, the change logged with its reason).

Other components are added by the owner's decision (decisions log).
