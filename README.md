> **Moved to Monorepo:** Polyglot Live iOS is now maintained in **[TruongKhang/polyglot-live](https://github.com/TruongKhang/polyglot-live)** under [`apps/ios/`](https://github.com/TruongKhang/polyglot-live/tree/main/apps/ios). This repository is archived read-only for historical reference.

<div align="center">
  <img src="www/mark.svg" width="80" height="80" alt="Polyglot Live Logo" />

  <h1>Polyglot Live for iOS</h1>

  <p><strong>Real-time multilingual captions, native iPhone far-field audio capture, offline diarized refinement, and multi-level AI summaries — on iPhone 13–17.</strong></p>

  <p>
    <a href="https://github.com/TruongKhang/polyglot-live-ios/actions/workflows/eval.yml">
      <img src="https://github.com/TruongKhang/polyglot-live-ios/actions/workflows/eval.yml/badge.svg" alt="Eval CI Status" />
    </a>
    <a href="https://github.com/TruongKhang/polyglot-live-ios/actions/workflows/build-ios-ipa.yml">
      <img src="https://github.com/TruongKhang/polyglot-live-ios/actions/workflows/build-ios-ipa.yml/badge.svg" alt="Build Unsigned IPA" />
    </a>
    <img src="https://img.shields.io/badge/Platform-iPhone%2013--17%20%C2%B7%20iOS%2015%2B-111827" alt="iPhone 13-17 iOS 15+" />
    <img src="https://img.shields.io/badge/Languages-34%20Languages-2563eb" alt="34 Languages" />
    <a href="https://github.com/TruongKhang/polyglot-live">
      <img src="https://img.shields.io/badge/Companion-Windows%20Desktop-0f766e" alt="Polyglot Live Desktop" />
    </a>
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/License-BSL--1.1-f59e0b" alt="License: BSL-1.1" />
    </a>
  </p>

  <p>
    <a href="#why-polyglot-live-ios">Why Polyglot Live</a> ·
    <a href="#speech-to-text-providers">STT Providers</a> ·
    <a href="#install-options">Install Options</a> ·
    <a href="#ecosystem">Ecosystem</a> ·
    <a href="#engineering--quality-bar">Quality &amp; Eval</a> ·
    <a href="#license">License</a>
  </p>
</div>

---

**Polyglot Live for iOS** brings desktop-grade live multilingual captions and meeting intelligence straight to your iPhone — built with **Capacitor 7 + native Swift** and a zero-install **Safari PWA fallback**, with **zero middleman servers** and **full on-device privacy**.

Designed for face-to-face meetings, classrooms, travel, and conference rooms: across-the-table speakers, Bluetooth mics, noisy cafés, long conversations, and effortless post-meeting summaries.

---

## Why Polyglot Live iOS?

| Feature | What It Delivers |
| --- | --- |
| **Smooth Paragraph-First Live Translation** | Editorial bilingual paragraphs (not choppy word-by-word boxes), **`LocalAgreement-2`** prefix stabilization to stop caption flicker, rolling context refinement, and scroll-up freedom (**Jump to latest ↓**). |
| **Native iPhone Far-Field Capture** | Native Swift **`AVAudioSession`** (`.playAndRecord`, Bluetooth + speaker routing, `.videoRecording` + `setInputGain(1.0)` + `.omnidirectional` polar pattern in Far-Field mode) paired with a pure-JS **256-pt STFT Wiener denoiser**, spectral-flatness VAD, and **Voice-Aware Adaptive AGC** (up to **+21.6 dB** lift with `tanh` soft limiter). |
| **Source-Locked Hygiene (No Foreign-Language Bleed)** | Source-locked streaming ASR plus multi-layer anti-hallucination and non-speech/music filters keep meeting scripts clean in noisy rooms and silence. |
| **Offline 2-Stage Refinement from Saved Audio** | Records local WAV audio per session. Tap **Improve script from audio** for verbatim speaker-diarized transcription followed by full-context dialogue translation — plus 1-click **Restore original**. |
| **Multi-Level AI Summaries** | Instant cached switching between **Brief**, **Standard**, and **Detailed** summaries with hierarchical map-reduce chunking (up to **160,000 characters**), timestamped topic breakdowns, action items, open questions, and Markdown copy. |
| **iOS-Native Security, Export &amp; Sync** | Hardware-backed **iOS Keychain** (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) with non-extractable WebCrypto **AES-GCM-256** fallback in PWA mode, native **Share Sheet** (`UIActivityViewController`) export (TXT / SRT / JSON), and **`ASWebAuthenticationSession` PKCE Google Drive sync** shared with Windows Desktop. |

- Verified across **all 12 iPhone 13–17 portrait and landscape viewports** with safe-area notch/Dynamic Island support and a large-text **Presentation view**.

---

## Speech-to-Text Providers

Bring your own key (**BYOK**) — get started free with a single [Google AI Studio](https://aistudio.google.com/apikey) Gemini key, or pick any supported engine:

| Provider | Best For | Tier / Cost | Highlights |
| --- | --- | --- | --- |
| **Gemini Live Streaming** *(Default)* | Best accuracy &amp; source-locked meetings | Free tier · 1 key | Real-time `gemini-transcribe-live-1` WebSocket + Gemini SSE translation + sticky failover |
| **Gemini Live Translate** *(Experimental)* | Single-hop auto-detect speech-to-translation | Free tier · 1 key | `gemini-4-live-translate` direct audio-to-target translation; cascades cleanly on fallback |
| **Gemini Audio** | Pause-based single-call reliability | Free tier · 1 key | Adaptive local VAD + `gemini-3.6-flash` single-pass transcription &amp; translation |
| **Groq Whisper** | Fast open-weight Whisper transcription | Free daily tier | `whisper-large-v3-turbo` with local VAD and `no_speech_prob` filtering |
| **Deepgram Nova-3** | Sub-second streaming &amp; speaker labels | $200 free credit | Low-latency WebSocket streaming; select source language explicitly for Korean |
| **Soniox Real-Time** | Unified multilingual code-switching | Paid API | `stt-rt-v6` unified STT + translation with diarization |

---

## Install Options

Install on **iPhone 13, 14, 15, 16, or 17** (`iOS 15.0+`) — **no $99/year Apple Developer account required**:

1. **macOS + Xcode (Recommended):** Clone the repo, run `npm install --no-save @capacitor/core@7 @capacitor/cli@7 @capacitor/ios@7 && npx cap sync ios`, open `ios/App/App.xcodeproj`, select your free Personal Team, and press **Play (▶)**. See [docs/HANDOFF.md](docs/HANDOFF.md).
2. **Windows + Unsigned `.ipa` (Sideloadly / AltStore / SideStore):** Download `PolyglotLive-unsigned.ipa` built automatically by GitHub Actions (`.github/workflows/build-ios-ipa.yml`). See [docs/INSTALL_WINDOWS_TO_IPHONE.md](docs/INSTALL_WINDOWS_TO_IPHONE.md).
3. **Zero-Expiry Safari PWA:** Host `www/` over HTTPS and tap **Share → Add to Home Screen** — no 7-day re-signing needed.

---

## Ecosystem

| Platform | Repository | Highlights |
| --- | --- | --- |
| **iOS (iPhone 13–17)** | [TruongKhang/polyglot-live-ios](https://github.com/TruongKhang/polyglot-live-ios) | Capacitor 7 + Swift, Keychain, `AVAudioSession`, Share Sheet, PWA fallback |
| **Windows 10/11 Desktop** | [TruongKhang/polyglot-live](https://github.com/TruongKhang/polyglot-live) | Electron desktop app, NSIS installer, DPAPI key encryption, always-on-top &amp; Presentation view |

Both apps share 100% DSP, hygiene, offline-refinement, summarization, and evaluation parity — and sync conversations &amp; audio directly via your own **Google Drive**.

---

## Engineering &amp; Quality Bar

Every push and pull request is verified by a **2-layer automated evaluation suite** and **unsigned iOS IPA build**:

- **Part 1 — CI Regression Gate (`PASS / FAIL`):** 8 deterministic suites covering Far-Field DSP (6 real-room gates), STT Hygiene &amp; Anti-Hallucination (28 regression + 2 blip cases), Live Streaming Pipeline, Offline 2-Stage Refinement, Multi-Level Summarization, History/Audio/Export, Drive Sync &amp; Security, and headless Chrome CDP UI + all 12 iPhone viewports + Xcode project integrity.
- **Part 2 — Continuous Capability Benchmark (`0–100`):** Tracks honest headroom on hard stress tests (`acoustic_headroom`: `-15 dB` ultra-far-field, `250 ms` handoff, `200 ms` quiet replies, `120 BPM` beat immunity) and an untouched 24-case adversarial holdout (`unseen_hygiene_holdout`).
- **Part 3 — Optional Live Real-Audio AI Eval (`--live`):** Runs real Gemini end-to-end with CER, Diarization Turn-Boundary F1, Timestamp MAE, chrF 4-gram F1, and Gemini rubric/fact-checklist judges (reads `process.env.GEMINI_API_KEY` only).

```bash
npm run check          # JS syntax & JSON integrity
npm test               # Full unit, workflow, packaging, and 12-iPhone viewport suite
npm run eval           # 8-suite CI gate + continuous capability benchmark
```

Documentation:
- [Evaluation Guide](docs/EVAL_GUIDE.md)
- [macOS &amp; Xcode Setup / Handoff](docs/HANDOFF.md)
- [Windows-to-iPhone Sideload Guide](docs/INSTALL_WINDOWS_TO_IPHONE.md)

---

## Privacy &amp; Security

- **Direct connections:** Audio streams directly from your iPhone to your chosen STT provider; transcripts go directly to Google Gemini for translation and summarization.
- **Hardware-encrypted keys:** Stored in the iOS Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) natively, or encrypted with a non-extractable WebCrypto AES-GCM-256 key in IndexedDB in Safari/PWA mode.
- **User-owned cloud:** Optional Google Drive sync uses native `ASWebAuthenticationSession` OAuth 2.0 PKCE into a visible `Polyglot Live` folder in your own Drive.

---

## License

Licensed under the **[Business Source License 1.1 (`BUSL-1.1`)](LICENSE)** — free for **personal, individual non-commercial use** and non-production development, testing, and evaluation.

- **Commercial / B2B production use**, paid redistribution (including commercial app stores/marketplaces), or offering Polyglot Live as a hosted/commercial service requires a separate **[Commercial License](COMMERCIAL_LICENSE.md)**.
- **Open-source conversion:** Each release automatically converts to **Apache License 2.0 (`Apache-2.0`)** on **2030-12-25** (or 4 years from its first public distribution under BSL 1.1, whichever comes first).
