# Session Handoff: Windows -> macOS Antigravity

This document transfers full context from the Windows planning/implementation session so you can pick up immediately in **Antigravity on macOS**.

## 1. Goal & User Preferences
- **Goal:** Build, verify, and install **Polyglot Live iOS** for personal use on **iPhone 13, 14, 15, 16, and 17** (`IPHONEOS_DEPLOYMENT_TARGET = 15.0`) with full feature parity to the desktop Polyglot Live Electron app.
- **Platform switch:** The app was implemented and unit/UI-tested on **Windows** (no local macOS/Xcode). The user has a **MacBook** and prefers developing, compiling, and installing directly with **Xcode** instead of Windows + Sideloadly.
- **Signing preference:** **Free Apple ID (Personal Team)** — do **not** require a paid \$99/year Apple Developer account, TestFlight, or App Store upload.
  - **7-day expiry refresh:** Re-click **Play (▶)** in Xcode (works over USB or Wi-Fi after initial pairing). Do not delete the app from the iPhone, so Keychain API keys and IndexedDB conversation history are preserved.
  - **Zero-expiry fallback:** `www/manifest.webmanifest` + `www/sw.js` already support running as an HTTPS Safari Home Screen PWA if the user ever wants zero 7-day re-signing.
- **Repository:** `git@github.com:TruongKhang/polyglot-live-ios.git` (branch `main`).

## 2. Implemented Feature Parity

### Speech-to-Text (6 Providers, Best Default Out of the Box)
- **`gemini-live` (default)** — Source-locked `gemini-transcribe-live-1` Verbatim ASR over `BidiGenerateContent` WebSocket paired with Gemini translation (`START_SENSITIVITY_LOW`, minimal setup retry, automatic fallback to `gemini` Audio VAD). Best accuracy and prevents foreign-language drift in locked-language meetings.
- `gemini-live-translate` — Optional experimental single-hop direct speech-to-translation over `BidiGenerateContent` WebSocket (`gemini-4-live-translate`). Auto-detects languages and may drift on quiet or noisy room audio; automatically cascades **`gemini-live-translate` → `gemini-live` → `gemini`** if unavailable.
- `gemini` — Single-pass Gemini Audio transcription.
- `groq` — `whisper-large-v3-turbo` with `no_speech_prob > 0.8` filtering.
- `deepgram` — Deepgram Nova-3.
- `soniox` — Optional unified real-time STT + translation (`wss://stt-rt.soniox.com/transcribe-websocket`, `stt-rt-v6`) with native code-switching and diarization.

### Real-Time Translation, UX & Stabilization
- Gemini SSE streaming translation (`streamGenerateContent?alt=sse`), defaulting to `gemini-3.5-flash-lite` (with `gemini-3.8-flash` default for polishing & summaries).
- `ModelHealthTracker` sticky failover across:
  1. `gemini-3.5-flash-lite`
  2. `gemini-3.1-flash-lite`
  3. `gemini-2.5-flash-lite`
  4. `gemini-3.6-flash`
- **`LocalAgreement-2` (`computeStablePrefix`)** prefix stabilization with 2-token holdback & negation-safe reset to reduce caption flicker.
- **Custom vocabulary / glossary** injected across Gemini Live setup, translation/polish/summary prompts, Groq, and Deepgram.
- **Editorial paragraph-first bilingual layout** (`committedText` / `liveText`), incremental tail translation, rolling `refineContext`, copy-paragraph controls, scroll-up auto-scroll pause with **`Jump to latest ↓`** pill, and single-reconnect `setLanguages`.
- Scrollable sidebar and clickable top-right `#connection-badge` pill shortcut to Connection settings (with `remember-keys` defaulted to `true` on fresh installs).

### Audio Processing Pipeline
- `voice-focus` (default), `far-field` (**Room / Far-field boost**), and `raw-dialogue` modes (with quick **Listening range** sidebar selector).
- Pure-JS **256-pt STFT Decision-Directed Wiener denoiser + Spectral-Flatness VAD** in `www/js/audio-worklet.js` (zero external dependencies, strict CSP).
- `far-field` mode adds **Voice-Aware Adaptive AGC** (up to +21.6 dB lift, noise-aware cap, silence gain capped `<= 1.0`) + **tanh soft limiter** (`-1.4 dBFS` knee) + Gemini Live `START_SENSITIVITY_HIGH` (`prefixPaddingMs: 350`, `silenceDurationMs: 750`).
- 4th-order Butterworth voice-band SNR VAD (`VadSegmenter`).
- Noise-floor soft gating (`PcmGateCore`), hardware sample-rate resampling to `16000` Hz, and non-speech/music hallucination filtering.
- iOS `AudioContext` gesture unlock + interruption/route-change recovery.
- Native `AVAudioSession` configured in Swift with `.playAndRecord`, `[.defaultToSpeaker, .allowBluetooth, .mixWithOthers]`, `.measurement` mode for near/studio modes, and `.videoRecording` mode + `setInputGain(1.0)` + `.omnidirectional` polar pattern selection for `far-field` mode.

### Conversation Workflow, Multi-Level Summaries, History, Export & Security
- Manual `Start listening` (no auto-start on launch).
- `Pause` / `Resume` (immediate auto-flush and translation on `Pause`).
- Live Spoken/Target language switching and `Swap` (single reconnect).
- `Presentation view` mode.
- `End` session → IndexedDB `HistoryStore` save (100-entry cap, searchable by title, summary, section notes, transcript, and language; delete) → **Multi-level Gemini Summary** (**Brief | Standard | Detailed**):
  - **160,000-char transcript budget** with compact single-language fallback and **2-stage hierarchical map-reduce chunking** (up to 12 chunks) so long conversations are never truncated.
  - Tailored budgets & prompts: **Brief** (`1536` tokens / `30s`), **Standard** (default, `4096` tokens / `45s`), **Detailed** (`8192` tokens / `75s`).
  - Structured multi-paragraph `overview`, chronological **Topic Breakdown** (`sections` with time-range pills & bullets), `keyPoints`, `actionItems`, and `openQuestions`.
  - **Per-level caching** in `summary.levels` (instant tab switching with 0 extra API calls), **Copy summary** (Markdown), **Regenerate**, default level selector in Connection settings, and legacy summary migration.
- `View full script` with bilingual paragraph grouping and copy controls.
- TXT / SRT / JSON export (native `UIActivityViewController` Share Sheet on iOS; Web Share / download in PWA).
- Zero-plaintext `EncryptedKeyStore`:
  - Native iOS: Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) via `PolyglotNativePlugin.swift`.
  - Web/PWA: non-extractable WebCrypto AES-GCM-256 key in IndexedDB (`www/js/security.js`).
- `Get free key ↗` links for supported providers.
- Safe-area responsive layout (`viewport-fit=cover`, `env(safe-area-inset-*)`) verified across iPhone 13–17 portrait and landscape dimensions.

## 3. Key Files Reference

| Path | Purpose |
|---|---|
| `www/index.html`, `www/css/styles.css` | UI layout, standard & `Presentation view` styles, safe-area rules |
| `www/js/core.js` | Paragraph grouping, `LocalAgreement-2`, custom vocabulary, `ModelHealthTracker`, Gemini SSE translation, multi-level Summary (`brief`/`standard`/`detailed` + map-reduce) |
| `www/js/speech.js` | All 6 STT providers (`gemini-live`, `gemini-live-translate`, `gemini`, `groq`, `deepgram`, `soniox`) & cascading fallback |
| `www/js/vad.js`, `www/js/audio-dsp.js`, `www/js/audio-worklet.js`, `www/js/audio-capture.js` | Voice-band SNR VAD, DSP filtering, STFT Wiener denoiser + spectral-flatness VAD, PCM noise-floor gate, resampling, iOS audio lifecycle |
| `www/js/history.js`, `www/js/security.js` | IndexedDB `HistoryStore` and `EncryptedKeyStore` |
| `www/js/native-bridge.js`, `www/js/renderer.js` | Capacitor/native bridge abstraction and UI controller |
| `www/manifest.webmanifest`, `www/sw.js`, `www/mark.svg` | PWA fallback support and branding |
| `ios/App/App/MainViewController.swift` | Registers `PolyglotNativePlugin` on Capacitor bridge |
| `ios/App/App/PolyglotNativePlugin.swift` | `AVAudioSession`, Keychain, `URLSessionWebSocketTask`, `UIActivityViewController`, `openExternal`, `setIdleTimerDisabled` |
| `ios/App/CapApp-SPM/Package.swift` | Local SPM wrapper referencing `../../../node_modules/@capacitor/ios` |
| `ios/App/App/Info.plist`, `ios/App/App.xcodeproj/project.pbxproj` | iOS 15+ config, mic permission string, `audio` background mode |
| `test/*.test.mjs` | Unit, audio, persistence/security, iOS packaging, UI workflow, and CDP viewport tests |
| `.github/workflows/build-ios-ipa.yml` | Cloud `macos-latest` build producing unsigned `PolyglotLive-unsigned.ipa` |

## 4. Verification Status (From Windows Session)
- **Passed on Windows:**
  - `check`: exit `0` (`19` JS/MJS files, `4` JSON files).
  - `test`: exit `0` — **77 passed, 0 failed, 0 skipped** across `core.test.mjs`, `audio.test.mjs`, `persistence-security.test.mjs`, `ios-packaging.test.mjs`, `ui-workflow.test.mjs`, and `ui-viewport.test.mjs` (12 iPhone 13–17 portrait/landscape viewports × 6 UI states including multi-level summary controls via headless Chrome CDP).
  - Independent Gate 2 parity review & challenger verification passed against the desktop reference app.
- **Not yet executed (requires macOS / real device):**
  - Real `xcodebuild` / Swift compilation against Capacitor 7 on macOS.
  - Note: Initial push to `main` triggered `.github/workflows/build-ios-ipa.yml` on GitHub Actions; check its run status if helpful.
  - Live iPhone 13–17 microphone, `AVAudioSession`, Bluetooth/AirPods routing, interruption handling, Keychain persistence across restarts, and Share Sheet export verification.

## 5. Next Steps on MacBook (Checklist)
1. **Check local macOS tooling:**
   ```bash
   xcode-select -p
   xcodebuild -version
   node -v   # Recommend Node.js 22+
   ```
2. **Install Capacitor 7 dependencies and sync iOS assets** (required before opening/building Xcode because `CapApp-SPM/Package.swift` resolves `../../../node_modules/@capacitor/ios`):
   ```bash
   npm install --no-save @capacitor/core@7 @capacitor/cli@7 @capacitor/ios@7
   npx cap sync ios
   ```
3. **Run local checks and verify native build:**
   ```bash
   npm run check && npm test
   ```
   Then run an iOS Simulator/generic-device `xcodebuild` check (or open Xcode) and fix any Swift, Capacitor 7 SPM, or `project.pbxproj` compile issues right away.
4. **Configure free Apple ID signing in Xcode:**
   - Open `ios/App/App.xcodeproj`.
   - **Xcode -> Settings -> Accounts** -> add your free **Apple ID**.
   - Select **App** project -> **App** target -> **Signing & Capabilities** -> enable **Automatically manage signing** -> choose your **Personal Team**.
   - If `com.polyglotlive.ios` is unavailable, update **Bundle Identifier** to a unique personal value (e.g., `com.truongkhang.polyglotlive`).
5. **Deploy to iPhone 13–17:**
   - Connect iPhone via USB (first time), trust the computer, select the iPhone in Xcode's device bar, and click **Play (▶)**.
   - On iPhone: **Settings -> General -> VPN & Device Management** -> trust your Apple ID.
   - On iOS 16+ (iPhone 14–17 and updated iPhone 13): **Settings -> Privacy & Security -> Developer Mode** -> turn **ON** -> **Restart** -> **Turn On**.
   - Optionally enable **Connect via network** in Xcode **Window -> Devices and Simulators** for wireless 7-day refreshes.
6. **Real-device smoke test checklist:**
   - Launches **idle** (microphone does **not** auto-start).
   - **Settings**: paste Gemini API key, **Save & test**, force-quit & relaunch to confirm Keychain persistence.
   - **Start listening**: iOS mic prompt appears and captures cleanly (test quiet speech, background noise/music in `voice-focus` vs `raw-dialogue`, and AirPods/Bluetooth if available).
   - **Pause / Resume**: auto-flushes pending text & translates immediately; test Siri/phone-call interruption recovery.
   - Live **Spoken/Target language switching** and **Swap**.
   - **Presentation view** (portrait & landscape safe-area / Dynamic Island / notch check).
   - **End** -> saved to History -> Gemini Summary generated -> switch **Brief | Standard | Detailed** tabs (verifying Topic Breakdown, Open Questions, cached instant switch, Copy summary, and Regenerate) -> **View full script**.
   - **History search** (title, summary, transcript, language) & **delete**.
   - **Export** (TXT / SRT / JSON) via iOS Share Sheet.
   - **Audio recording, playback, export, import & offline refinement:** verify `#summary-audio-bar` playback and Export audio on Summary (via iOS Share Sheet), test **Improve script from audio** to re-transcribe with full context and refresh summary, and test **Import audio** from History with an M4A/WAV file.
   - **Google Drive Sync (optional):** see `docs/GOOGLE_DRIVE_SETUP.md`; enter the iOS OAuth Client ID (`com.polyglotlive.ios`), tap **Sign in with Google** (`ASWebAuthenticationSession`), verify `My Drive / Polyglot Live/` folder creation, confirm transcripts sync automatically and audio downloads on demand.

## 6. Suggested First Prompt for MacBook Antigravity
> Read `docs/HANDOFF.md` and `AGENTS.md`. Help me verify the macOS toolchain, sync Capacitor 7, fix any Xcode/Swift build issues, and install Polyglot Live onto my iPhone using my free Apple ID (Personal Team).
