# Polyglot Live Evaluation Guide

Polyglot Live separates **correctness** from **real capability** so scores stay honest and never saturate at a misleading `100.0`. On iOS, `.github/workflows/eval.yml` runs this check automatically on every push and pull request.

## Architecture (2 Layers + Optional Live AI)

### Part 1 — CI Regression Gate (`PASS / FAIL`)
All 8 deterministic invariant suites must stay **PASS** on every commit (including headless Chrome CDP UI workflow, all 12 iPhone 13–17 viewports, `EncryptedKeyStore` AES-GCM/Keychain checks, and Xcode project integrity).

### Part 2 — Offline Capability Benchmark (`0–100`, continuous headroom)
- **`acoustic_headroom` (50%):** Continuous physical DSP scoring on real `Scrum 261223` WAVs + hard stress tests (`-15 dB` ultra-far-field, `250 ms` handoff recovery, `200 ms` quiet reply, `120 BPM` beat immunity, 3-speaker balance, burst limiter headroom, harmonic fidelity).
- **`unseen_hygiene_holdout` (50%):** 24 adversarial holdout cases NOT used to tune `www/js/core.js` filters.
  - **Rule:** Never hand-patch regexes just to memorize holdout cases — keep this score honest to track real generalization!

### Part 3 — Live Real-Audio AI Capability (`--live`, `GEMINI_API_KEY`)
Evaluates real audio with real Gemini (zero mocks):
- **Live Streaming AI (`--live-mode stream|both`):** Live CER, Purity, TTFT ms, Translation Lag ms, Prefix Churn, Cohesion.
- **Offline Refinement AI (`--live-mode offline|both`):** Offline CER (+ uplift vs Live in `both`), Purity, Diarization Turn-Boundary F1, Timestamp MAE, continuous Intro False-Speech Seconds, RTF.
- **Translation Quality AI:** chrF 4-gram F1 + Key-Term Recall (40%) + Gemini Rubric Judge (60%).
- **Summary Quality (3-Level):** Scaling/structure (20%) + Gold Fact-Checklist Recall (50%) + Grounding/no-hallucination (30%).

## Commands (Windows PowerShell)

```powershell
# CI Gate + Offline Capability Benchmark (0 API calls)
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1

# Strict zero-regression check (maxDrop = 0)
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --strict

# Compare PR against an explicit baseline and verify baseline ratchet integrity
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --strict --baseline path\to\main-baseline.json --verify-pr-baseline eval/baseline.json

# Fast check (skip subprocess full test suite)
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --fast

# Live Real-Audio AI eval on portable Scrum 261223 fixtures
$env:GEMINI_API_KEY="YOUR_KEY"
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --live

# Full Live Streaming + Offline Uplift eval
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --live --live-mode both

# Evaluate a custom local recording
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --live --audio "C:\path\to\meeting.wav" --source en --target vi

# Update eval/baseline.json after verified improvements
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --update-baseline
```

Optional: create a gitignored `eval/local-tracks.json` listing private local recordings to include automatically in `--live` runs.

> **PR CI Policy:** Pull requests targeting `main` run `eval/run-eval.mjs --strict --baseline <origin/main baseline> --verify-pr-baseline eval/baseline.json`. All 8 CI Gate suites must pass, no capability score may drop (`maxDrop = 0`), and `eval/baseline.json` can only ratchet upward (never lowered, never exceeding measured scores). See [CONTRIBUTING.md](../CONTRIBUTING.md) for the full branch → verify → PR → merge workflow.

> **Security:** `--live` strictly reads `process.env.GEMINI_API_KEY` and never reads saved keys from Keychain or `settings.json`.
