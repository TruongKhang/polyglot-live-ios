# Polyglot Live Evaluation Guide

The evaluation suite scores every major subsystem of Polyglot Live (`0–100`) and fails if any dimension drops below its floor or regresses against `eval/baseline.json`. On iOS, `.github/workflows/eval.yml` runs this gate automatically on every push and pull request.

## 8 Weighted Dimensions

| # | Dimension | Weight | What it verifies |
| --- | --- | ---: | --- |
| 1 | `audio_dsp_farfield` | 15% | Real `Scrum 261223` far-field & 3-speaker WAV gates: room boost, low-SNR `-10 dB`, 6-tap reverb, near→far handoff, silence/HVAC/click rejection, 350ms reply, burst limiter, harmonic fidelity |
| 2 | `stt_hygiene` | 15% | 28 real-world cases from `Scrum_261223_-script.txt` (Japanese, Thai, Russian, Vietnamese, Spanish, Italian, Turkish, Devanagari, French, music/tags) + negative controls + micro-blip filter |
| 3 | `live_pipeline` | 15% | LocalAgreement-2 & negation reset, cross-chunk bleed guard, Korean connective splitting, `429`/`404` model failover, retry ordering, live language swap |
| 4 | `offline_refinement` | 15% | 75s WAV splitting, real `Scrum 261223` WAV handling, `MMSS` numeric drift repair & clamping, truncated JSON recovery, 2-stage ASR + contextual translation, same-language skip |
| 5 | `summarization` | 10% | Brief/Standard/Detailed levels, map-reduce chunking, immediate `TimeoutError` fallback (`gemini-3.8-flash` → `gemini-3.5-flash-lite`), friendly timeout errors |
| 6 | `history_storage_export` | 10% | Multi-level summary caching, `originalSegments` backup & restore, search indexing, `txt`/`srt`/`json` export, eviction cascading audio delete, path-traversal guard |
| 7 | `drive_sync_security` | 10% | Settings sanitization, PKCE + iOS redirect URI, `EncryptedKeyStore` AES-GCM zero-plaintext & Keychain delegation, Google Drive sync & resumable upload |
| 8 | `ui_packaging_suite` | 10% | HTML DOM contract, CSP, syntax/JSON check, full test suite including headless Chrome CDP UI workflow, all 12 iPhone 13–17 viewports, and Xcode project integrity |

## Commands (Windows PowerShell)

```powershell
# Full deterministic evaluation (0 API calls, checks against eval/baseline.json)
.\scripts\run-eval.ps1

# Fast check (skips subprocess full test suite)
.\scripts\run-eval.ps1 --fast

# Real-audio AI evaluation using Gemini on the Scrum 261223 fixtures
$env:GEMINI_API_KEY="YOUR_KEY"
.\scripts\run-eval.ps1 --live

# Evaluate a custom audio file or Desktop's 7-track Korean corpus
.\scripts\run-eval.ps1 --live --audio "C:\path\to\meeting.wav" --source en --target vi
.\scripts\run-eval.ps1 --live --corpus "C:\Users\VSN-LT-009\Documents\projects\polyglot-live\qa\korean-audio\manifest.json"

# Intentionally update eval/baseline.json after verified improvements
.\scripts\run-eval.ps1 --update-baseline
```

> **Note:** `--live` strictly reads `process.env.GEMINI_API_KEY` and never reads saved keys from Keychain or `settings.json`. If Windows blocks `.ps1` scripts, run with `powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1`.

## Reports
Every run writes (git-ignored):
- `eval/latest-report.json`
- `eval/latest-report.md`
