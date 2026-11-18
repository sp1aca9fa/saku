# Stage C: Decision layer (Decision clarity, Honesty)

Read for this stage: 07-accounts-tax.md, 15-plugins.md, 08-ux-language.md, 01-vision-targets.md (benchmarks), 03-assets.md (Tier 1 and its data gate), 04-data-pipeline.md (FX for tax), 05-strategy-model.md (costs), 09-analytics.md (cost model before stage C1), 12-architecture-stack.md (admin settings), 13-testing.md (golden cases), `docs/strategy-library.md` ("Tax and FX").

## C1. Accounts and tax engine
- Generic tax engine and the `TaxRegime` contract (contract built); the Japan regime and the template regime (template built) as public plug-ins; per-user tax accounts (built); quota tracker with warnings and blocks; tax lots; `TaxFxSource` (built); loss offsets and carryforward; dividend withholding; owner-computed golden cases. The owner verifies the Japan rules before the Japan regime and its golden cases are built (07, C35); the rest of C1 does not wait.

## C2. Decisions and benchmarks
- Tier 1 data gate; benchmark set as an admin setting (setting built; the owner's compositions defined); decision cards; full metric set; tax-free vs taxable comparison; defaults (08); broker cost settings (built: fees, FX spread, slippage; the owner's broker's values).

Stage C builds the computation, storage and CLI output; their pages come in D1.

> **Completion check:** when Stage C is believed done, read the full `REQUIREMENTS.md`, confirm every Stage C item and relevant requirement, list gaps, then run the stage review.

