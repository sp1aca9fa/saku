# Stage D: Daily operation (Accessibility)

Read for this stage: 08-ux-language.md, 05-strategy-model.md, 11-alerts.md, 12-architecture-stack.md, 07-accounts-tax.md (quota view).

## D1. Web UI
- Sign-in (password + TOTP, 2 devices), Settings > Admin (accounts, install settings, source roles, server status, activity), demo account, language toggle, onboarding, guidance (language coverage gate on).
- Strategy list, detail, comparison, builder (visual + YAML), drafts and registration, starter templates.
- Backtest and robustness views with decision cards; charts with indicators, switch markers, bar replay.
- Positions (trade log), rebalance calculator (whole shares, residual cash), tax-advantaged quota view, discipline journal UI, download my data.
- Dashboard, data-health page (status, checks, revisions), chain verification status.
- Also D1, as set in the area files: the position-mismatch alert (11); value warnings (stand-in, behind, single-source, FX) on every page that shows the value, and a yellow day's warning and reason on every screen (04); Settings for the primary and secondary language (08) and for each user's alert channels (11); the Lightweight Charts attribution notice and link (12); every stored password hash at the current scrypt cost before sign-in goes public (12); clock offset on the admin page (12). Stage D also turns the deposit rate from an admin setting into a public series (01, 04).

## D2. Paper trading and health
- Paper portfolios with costs, tax and DCA contribution plans (つみたて-style periodic plans).
- Forward vs backtest expected range; decay detection; strategy health alert.

> **Completion check:** when Stage D is believed done, read the full `REQUIREMENTS.md`, confirm every Stage D item and relevant requirement, list gaps, then run the stage review.

