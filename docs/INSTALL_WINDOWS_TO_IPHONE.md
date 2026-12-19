# Installing Polyglot Live from Windows onto iPhone 13, 14, 15, 16 & 17

You do **not** need a Mac or local Xcode installation to build and install **Polyglot Live** on your iPhone. This repository includes:

1. A **GitHub Actions macOS build workflow** (`.github/workflows/build-ios-ipa.yml`) that compiles the native Capacitor 7 + Swift iOS app and outputs a ready-to-sign `PolyglotLive-unsigned.ipa` file.
2. Two **Windows sideloading options** (**Sideloadly** and **AltStore / SideStore**) to sign and install `PolyglotLive-unsigned.ipa` onto any iPhone 13–17 directly from Windows.
3. A **zero-compile HTTPS PWA option** (`www/`) that runs directly in iOS Safari / Home Screen with encrypted IndexedDB storage and zero 7-day re-signing.

---

## Device Compatibility Matrix (iPhone 13–17)

`ios/App/App.xcodeproj` targets **`IPHONEOS_DEPLOYMENT_TARGET = 15.0`** (`arm64`), with Dynamic Island and Notch safe-area handling across all screen dimensions:

| Device Family | Cable to Windows PC | Safe Area / Notch | Minimum iOS | Developer Mode Toggle Required? |
|---|---|---|---|---|
| **iPhone 13** (mini, 13, 13 Pro, 13 Pro Max) | USB-A/USB-C to **Lightning** | Top Notch | iOS 15+ | Only if updated to iOS 16 or newer |
| **iPhone 14** (14, 14 Plus, 14 Pro, 14 Pro Max) | USB-A/USB-C to **Lightning** | Notch / Dynamic Island (Pro) | iOS 16+ | **Yes** (iOS 16+) |
| **iPhone 15** (15, 15 Plus, 15 Pro, 15 Pro Max) | USB-A/USB-C to **USB-C** | Dynamic Island | iOS 17+ | **Yes** |
| **iPhone 16** (16, 16 Plus, 16 Pro, 16 Pro Max) | USB-A/USB-C to **USB-C** | Dynamic Island | iOS 18+ | **Yes** |
| **iPhone 17** (17, 17 Air, 17 Pro, 17 Pro Max) | USB-A/USB-C to **USB-C** | Dynamic Island | iOS 19 / 26+ | **Yes** |

---

## Step 1: Build & Download `PolyglotLive-unsigned.ipa` (No Mac Needed)

1. Push this repository to your own GitHub account (private or public repository).
2. On GitHub, open the **Actions** tab.
3. Select **Build Polyglot Live iOS IPA** in the left sidebar.
   - It runs automatically on every `push` to `main`/`master` and on `pull_request`, or you can click **Run workflow** (`workflow_dispatch`) to trigger a build manually at any time.
4. Wait for the `build-unsigned-ipa` job (`macos-latest`) to finish (typically 2–4 minutes).
5. Scroll down to **Artifacts** on the workflow run summary and download **`PolyglotLive-unsigned-ipa`**.
6. Extract the downloaded `.zip` on Windows to obtain **`PolyglotLive-unsigned.ipa`**.

---

## Step 2: Install the `.ipa` from Windows (Choose Method A or B)

### Method A: Sideloadly on Windows (Recommended — Fastest USB or Wi-Fi Install)

1. **Install Windows prerequisites**:
   - Download and install **Sideloadly** (64-bit Windows) from `https://sideloadly.io/`.
   - If prompted by Sideloadly on first launch, allow it to install Apple's local Anisette/mobile device support (or install Apple's non-Microsoft-Store **iTunes** and **iCloud for Windows** installers).
2. **Connect your iPhone**:
   - Plug your iPhone 13/14 (Lightning) or iPhone 15/16/17 (USB-C) into your Windows PC.
   - Unlock the iPhone and tap **Trust This Computer** if prompted, then enter your passcode.
3. **Sign & install the IPA**:
   - Open **Sideloadly**.
   - Confirm your iPhone appears in the **iDevice** dropdown.
   - Drag and drop **`PolyglotLive-unsigned.ipa`** onto the **IPA** box.
   - Enter your **Apple ID** email (a free Apple ID works—apps stay signed for 7 days and can be refreshed over USB or Wi-Fi; a paid Apple Developer account `$99/year` signs for 1 full year).
   - Click **Start**, then enter your Apple ID password and 2-factor authentication code when prompted.
   - Wait for `Done.` — **Polyglot Live** will appear on your iPhone Home Screen.
4. **Trust the developer certificate on iPhone**:
   - Open **Settings -> General -> VPN & Device Management**.
   - Under **Developer App**, tap your Apple ID email -> tap **Trust "\<your Apple ID\>"** -> **Trust**.
5. **Enable Developer Mode (Required on iOS 16+ / iPhone 14–17 and updated iPhone 13)**:
   - Open **Settings -> Privacy & Security -> Developer Mode**.
   - Toggle **Developer Mode** **ON** -> tap **Restart**.
   - After your iPhone reboots, unlock it and tap **Turn On** on the confirmation prompt, then enter your passcode.
6. **Automatic Wi-Fi Refresh (Optional)**:
   - In Sideloadly, enable **Wi-Fi Sideloading** (and enable **Sync with this iPhone over Wi-Fi** in iTunes) so Sideloadly automatically re-signs Polyglot Live before the 7-day window expires whenever your iPhone and Windows PC are on the same Wi-Fi network.

---

### Method B: AltStore / SideStore on Windows (Wi-Fi Auto-Refresh Every 7 Days)

1. **Install Apple Desktop Dependencies (Non-Microsoft-Store Versions)**:
   - Install **iTunes** (classic Windows `.exe` from Apple, **not** the Microsoft Store version) and **iCloud for Windows** (classic Windows `.exe` from Apple, **not** the Microsoft Store version).
   - Sign in to iCloud for Windows and enable **Sync with this iPhone over Wi-Fi** in iTunes.
2. **Install AltServer on Windows**:
   - Download **AltServer for Windows** from `https://altstore.io/` (or follow `https://sidestore.io/` if you want **SideStore**, which refreshes apps directly on-device over Wi-Fi without needing Windows awake).
   - Launch AltServer (it runs in the Windows system tray).
3. **Install AltStore onto your iPhone**:
   - Connect your iPhone 13–17 to Windows via USB and tap **Trust**.
   - Click the AltServer icon in the Windows system tray -> **Install AltStore -> \<Your iPhone\>**.
   - Enter your Apple ID and password (free Apple ID is fine).
   - On your iPhone:
     - Trust the certificate in **Settings -> General -> VPN & Device Management**.
     - Enable **Settings -> Privacy & Security -> Developer Mode** (iOS 16+) and reboot.
4. **Install `PolyglotLive-unsigned.ipa`**:
   - Copy `PolyglotLive-unsigned.ipa` to your iPhone (via iCloud Drive, USB File Sharing, or a local Windows share into the iOS **Files** app).
   - Open **AltStore** (or **SideStore**) on your iPhone -> **My Apps** tab -> tap **`+`** -> select **`PolyglotLive-unsigned.ipa`**.
   - AltStore/SideStore signs and installs **Polyglot Live** and refreshes it automatically every 7 days over Wi-Fi.

---

## Method C: Zero-Compile HTTPS PWA Fallback (No IPA / No 7-Day Expiry)

If you prefer **zero sideloading** and **zero 7-day certificate renewals**, you can run Polyglot Live directly as an iOS Progressive Web App (`www/manifest.webmanifest` + `www/sw.js`):

1. **Host the `www/` directory over HTTPS** (choose either option):
   - **GitHub Pages (Cloud HTTPS)**: Enable GitHub Pages in repository Settings (deploying `www/`), then open `https://<your-username>.github.io/<repo-name>/` on your iPhone.
   - **Tailscale Serve (Private Windows-to-iPhone HTTPS)**:
     1. Serve `www/` locally on Windows (for example, `uv run python -m http.server 8080 --directory www`).
     2. Expose it over Tailscale HTTPS: `tailscale serve --bg 8080`.
     3. Open your private `https://<machine>.<tailnet>.ts.net/` URL on your iPhone.
2. **Add to Home Screen in Safari**:
   - Open the HTTPS URL in **Safari** on your iPhone 13–17 (must be Safari, not Chrome/in-app browser, for iOS Home Screen install).
   - Tap the **Share** button (`↑`) -> **Add to Home Screen** -> **Add**.
   - Launch **Polyglot Live** from the Home Screen icon (full-screen `standalone` display with safe-area support).
3. **PWA vs Native `.ipa` Behavior Notes**:
   - **Encrypted Key Storage**: Without native iOS Keychain, the PWA encrypts API keys using **WebCrypto AES-GCM (256-bit)** with a non-extractable `CryptoKey` stored in IndexedDB (`polyglot-live-db`), so plaintext keys are never persisted.
   - **Microphone Permissions**: Safari prompts for microphone permission when you tap **Start listening** over HTTPS (`Allow`). Note that iOS Safari uses standard browser Web Audio capture (`getUserMedia`) rather than native `AVAudioSession` `.measurement` mode.
   - **WebSockets**: Browser mode authenticates Gemini Live via `?key=` and Deepgram via the `['token', key]` WebSocket subprotocol; the native `.ipa` uses `URLSessionWebSocketTask` with full HTTP headers (`x-goog-api-key` and `Authorization: Token ...`).
   - **Exports**: Uses the iOS Web Share sheet (`navigator.share({ files })`) or downloads directly to the iOS **Files** app.

---

## First Launch & Microphone Setup on iPhone 13–17

1. Launch **Polyglot Live** — it starts safely in **idle** mode (never activates the microphone automatically).
2. Tap the **Settings** button (gear icon / top bar):
   - Paste your **Gemini API key** (plus optional **Groq** or **Deepgram** keys, or tap **Get free key ↗**).
   - Keep **Remember keys** enabled for encrypted on-device storage (**iOS Keychain** with `AfterFirstUnlockThisDeviceOnly` in the native app, or **WebCrypto AES-GCM** in the PWA).
   - Tap **Save & test** to verify connectivity.
3. Tap **Start listening**:
   - When iOS asks *“Polyglot Live” Would Like to Access the Microphone*, tap **Allow**.
   - In the native `.ipa`, `PolyglotNative` configures `AVAudioSession` with `.playAndRecord`, mode `.measurement`, and `[.defaultToSpeaker, .allowBluetooth, .mixWithOthers]` so distant speakers, AirPods/Bluetooth headsets, and room voices are captured without aggressive iOS voice-processing suppression.
   - If a phone call or Siri interrupts audio, Polyglot Live automatically pauses, flushes pending speech cleanly, and resumes safely when you tap **Resume**.

---

## Troubleshooting

- **“Untrusted Developer” popup on launch**: Go to **Settings -> General -> VPN & Device Management**, tap your Apple ID, and tap **Trust**.
- **“Developer Mode Required” popup (iPhone 14–17 / iOS 16+)**: Go to **Settings -> Privacy & Security -> Developer Mode**, turn it ON, and reboot. *(Note: The Developer Mode option only appears in Settings after at least one sideloaded app is installed on the iPhone.)*
- **Free Apple ID 3-app limit**: Free Apple IDs allow up to 3 active sideloaded apps and 10 App IDs per 7 days. Remove unused sideloaded apps or use **Method C (PWA)** if you are at the 3-app limit.
- **No audio / microphone denied**: Open iOS **Settings -> Apps -> Polyglot Live** (or **Settings -> Polyglot Live**) and ensure **Microphone** is enabled. In Safari PWA mode, tap **`aA` / Website Settings -> Microphone -> Allow**.
- **Dynamic Island / Notch or Home Indicator overlap**: Rotate or test **Presentation view**; all layouts respect `env(safe-area-inset-top|bottom|left|right)` with `viewport-fit=cover`.
