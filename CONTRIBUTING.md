# Contributing to Polyglot Live iOS

Every new feature, bug fix, performance improvement, or eval change follows a **Branch → Verify → PR → Strict CI → Merge** workflow so eval scores never regress.

## 1. Branch Naming
Always branch from up-to-date `main` (never commit directly to `main`):
- `feat/<short-slug>` — new feature
- `fix/<short-slug>` — bug fix
- `perf/<short-slug>` — speed, latency, or DSP improvement
- `eval/<short-slug>` — eval benchmark or baseline updates
- `chore/<short-slug>` — CI, tooling, docs, or refactors

## 2. Standard Workflow

### Windows PowerShell
```powershell
# 1. Start a fresh branch from origin/main
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 start feat/my-feature

# 2. Implement changes + tests (keep Desktop polyglot-live in parity)

# 3. Verify locally (syntax/JSON check + hygiene scan + strict eval vs origin/main)
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify

# 4. If capability scores genuinely improved, ratchet eval/baseline.json upward
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --update-baseline
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify

# 5. Commit, push branch, and auto-open the PR via gh (falls back to printing the Compare URL)
git add -A
git commit -m "feat: describe your change"
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 push -SkipVerify
```

### macOS / Linux
```bash
./scripts/pr-workflow.sh start feat/my-feature
# ... implement changes + tests ...
./scripts/pr-workflow.sh verify
# (optional if scores improved) node eval/run-eval.mjs --update-baseline && ./scripts/pr-workflow.sh verify
git add -A && git commit -m "feat: describe your change"
./scripts/pr-workflow.sh push --skip-verify
```

## 3. What CI Checks on Every PR
`.github/workflows/eval.yml` and `.github/workflows/build-ios-ipa.yml` run automatically:
1. **`Code & Unit Checks`** — `npm run check`, `node scripts/ci-hygiene.mjs` (blocks secrets, local reports, provisioning credentials), and `npm run test:unit`.
2. **`Eval Gate (No Regressions)`** — extracts `origin/main:eval/baseline.json`, runs:
   ```bash
   node eval/run-eval.mjs --strict --baseline /tmp/base-baseline.json --verify-pr-baseline eval/baseline.json
   ```
   - All 8 CI Regression Gate suites (including headless Chrome CDP UI workflow, all 12 iPhone 13–17 viewports, and Xcode project integrity) must **PASS**.
   - **Every** capability dimension and overall score must be **`>= origin/main`** (`maxDrop = 0`).
   - Modifying `eval/baseline.json` downward, loosening `maxDrop`, removing a dimension, or claiming a score higher than the measured PR score fails CI.
   - Posts/updates a sticky **Eval Scorecard** comment on the PR and uploads `latest-report.md` / `latest-report.json`.
3. **`Build Unsigned iOS IPA (iPhone 13-17)`** — archives an unsigned Release `.ipa` on `macos-latest`.

> **Honesty Rule:** Never memorize or hard-patch `unseen_hygiene_holdout` cases just to raise the score. Only genuine generalization improvements should raise `eval/baseline.json`.

## 4. One-Time GitHub Branch Protection Setup (`main`)
To have GitHub enforce passing CIs before any PR merges into `main`:
1. Open **https://github.com/TruongKhang/polyglot-live-ios/settings/branches** (or **Settings → Rules → Rulesets**).
2. Add a rule for branch `main`:
   - Enable **Require a pull request before merging** (set **Required approvals** to `0` if human review is optional, or `1` if mandatory).
   - Enable **Require status checks to pass before merging**, and select:
     - `Code & Unit Checks`
     - `Eval Gate (No Regressions)`
     - *(Optional)* `Build Unsigned iOS IPA (iPhone 13-17)`
   - Enable **Require branches to be up to date before merging** (recommended).
3. Click **Save changes**.
