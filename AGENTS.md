# AGENTS.md — Polyglot Live iOS

Workspace instructions for Antigravity and coding agents working in this repository.

## Project Summary
- **Polyglot Live iOS** (`com.polyglotlive.ios`): Capacitor 7 (Swift Package Manager) + Swift + Web/PWA iOS port targeting **iPhone 13, 14, 15, 16, and 17** (`IPHONEOS_DEPLOYMENT_TARGET = 15.0`).
- Built for **personal use** with full feature parity to the desktop Polyglot Live Electron app.

## Build & Signing Constraints
- The user has moved development and device installation from Windows to a **MacBook with Xcode**.
- Signing uses a **free Apple ID (Personal Team)** — **no paid Apple Developer Program (\$99/year)**.
- When configuring Xcode signing for a Personal Team, `PRODUCT_BUNDLE_IDENTIFIER` (`com.polyglotlive.ios`) may need to be changed to a unique personal identifier (e.g., `com.truongkhang.polyglotlive`).
- Free Personal Team installs expire every **7 days**; re-run from Xcode (USB or Wi-Fi) without deleting the app to preserve Keychain keys and IndexedDB history.

## Repository Layout
- `www/` — Web UI (`index.html`, `css/styles.css`, `manifest.webmanifest`, `sw.js`, `mark.svg`) and core logic (`js/core.js`, `vad.js`, `speech.js`, `audio-dsp.js`, `audio-worklet.js`, `audio-capture.js`, `history.js`, `security.js`, `native-bridge.js`, `renderer.js`).
- `ios/App/` — Xcode project (`App.xcodeproj`), local SPM wrapper (`CapApp-SPM/Package.swift`), `MainViewController.swift`, `PolyglotNativePlugin.swift`, `Info.plist`, storyboards, and app icon.
- `test/` — Automated unit, workflow, packaging, and CDP viewport tests (`.mjs`).
- `scripts/` — `check.mjs` (syntax/JSON check) and `run-windows-node.ps1` (Windows helper).
- `docs/HANDOFF.md` — Full cross-OS session handoff, current verification state, and macOS/iPhone checklist.
- `docs/INSTALL_WINDOWS_TO_IPHONE.md` — Legacy Windows sideloading & PWA fallback guide.
- `.github/workflows/build-ios-ipa.yml` — GitHub Actions macOS workflow producing unsigned `PolyglotLive-unsigned.ipa`.

## Core Commands (macOS)
- Install Capacitor 7 & sync web assets (required before opening/building `ios/App/App.xcodeproj`, since `ios/App/CapApp-SPM/Package.swift` references `../../../node_modules/@capacitor/ios`):
  ```bash
  npm install --no-save @capacitor/core@7 @capacitor/cli@7 @capacitor/ios@7
  npx cap sync ios
  ```
- Run syntax and JSON checks:
  ```bash
  npm run check
  ```
- Run automated tests (full unit, drive-sync, workflow, packaging, eval, and viewport suites):
  ```bash
  npm test
  ```
- Run strict zero-regression eval (`maxDrop = 0`):
  ```bash
  npm run eval:strict
  ```
- Windows PowerShell PR helper:
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 start feat/my-change
  powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify
  powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 push
  ```

## Feature & PR Workflow (Mandatory)
For every new feature, bug fix, refactor, or improvement:
1. **Branch from up-to-date `main`** — never commit features directly to `main`. Use clear branch prefixes: `feat/<slug>`, `fix/<slug>`, `perf/<slug>`, `eval/<slug>`, `chore/<slug>`.
2. **Implement & add/update tests** — maintain 100% parity with the Desktop Electron app (`polyglot-live`) where applicable.
3. **Verify locally with strict eval against `origin/main`'s baseline** — run `scripts/pr-workflow.ps1 verify` (or `scripts/pr-workflow.sh verify`), which runs syntax/JSON checks, `scripts/ci-hygiene.mjs`, and `eval/run-eval.mjs --strict --baseline <origin/main baseline> --verify-pr-baseline eval/baseline.json`. All CI Gate suites must pass and **no eval score may get worse** (`delta >= 0.00`).
4. **Ratchet baseline only upward** — if capability scores genuinely improved (never by memorizing or gaming `unseen_hygiene_holdout`), run `node eval/run-eval.mjs --update-baseline` and re-verify `--strict`.
5. **Push branch & open a PR targeting `main`** — `scripts/pr-workflow.ps1 push` / `scripts/pr-workflow.sh push` auto-opens the PR via `gh` (or prints the Compare URL if `gh` is unavailable). Use `.github/pull_request_template.md`.
6. **Wait for green CIs before merging** — `Code & Unit Checks`, `Eval Gate (No Regressions)`, and `Build Unsigned iOS IPA (iPhone 13-17)` must all pass with zero eval regressions. Human review is optional; merge once CIs are green.

## Security Rules
- **Never** commit, log, print, or persist plaintext API keys (Gemini, Groq, Deepgram, Soniox).
- Keep encrypted on-device key storage intact:
  - Native iOS: iOS Keychain via `PolyglotNativePlugin.swift` (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
  - Web/PWA: Non-extractable WebCrypto AES-GCM-256 key in IndexedDB (`www/js/security.js`).
