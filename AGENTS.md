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
- Run automated tests (77 tests across unit, workflow, packaging, and viewport suites):
  ```bash
  npm test
  ```

## Security Rules
- **Never** commit, log, print, or persist plaintext API keys (Gemini, Groq, Deepgram, Soniox).
- Keep encrypted on-device key storage intact:
  - Native iOS: iOS Keychain via `PolyglotNativePlugin.swift` (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
  - Web/PWA: Non-extractable WebCrypto AES-GCM-256 key in IndexedDB (`www/js/security.js`).
