## Summary
<!-- Concise summary of what this PR changes and why. -->

## Scope / Type
- [ ] `feat` — new feature
- [ ] `fix` — bug fix
- [ ] `perf` — performance or latency improvement
- [ ] `eval` — evaluation suite / baseline update
- [ ] `chore` — CI, tooling, docs, or refactor

## Verification Checklist
- [ ] Branched from up-to-date `main` (not committed directly to `main`)
- [ ] `npm run check` (syntax & JSON checks) passes
- [ ] `node scripts/ci-hygiene.mjs` passes (no secrets, local reports, or private recordings)
- [ ] Strict eval passes against `origin/main` baseline (`maxDrop = 0`, zero regressions)
- [ ] Desktop & iOS parity checked (or N/A explained below)
- [ ] `unseen_hygiene_holdout` was NOT memorized or gamed; `eval/baseline.json` only moved upward (if changed)

## Eval Notes
<!-- Optional: paste key metric deltas or live `--live` results here. CI will also post the automated scorecard comment below. -->
