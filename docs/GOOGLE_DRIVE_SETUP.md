# Google Drive Sync Setup (Free, ~5 minutes)

Polyglot Live syncs your conversation transcripts, summaries, and audio recordings to a **visible `My Drive / Polyglot Live/` folder** using the non-restricted **`drive.file`** scope (so the app can only see files it creates—nothing else in your Drive).

With Google AI Pro (5 TB), you can store tens of thousands of hours of meetings with no monthly database server, no auto-pause, and \$0 download fees.

## Drive Folder Structure
```text
My Drive/
└── Polyglot Live/
    ├── conversations/   # <conversation-id>.json (metadata, script, summaries)
    └── recordings/      # <conversation-id>.wav / .m4a / .mp3 (uploaded automatically)
```
Transcripts and summaries sync automatically across all devices. Large audio files are **downloaded on demand** when you tap **Download from Drive**, **Export audio**, or **Improve script from audio**.

---

## Step 1: Create a Google Cloud Project & Enable Drive API
1. Open [Google Cloud Console](https://console.cloud.google.com/).
2. Create a new project (for example, `Polyglot Live Sync`).
3. Go to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.

## Step 2: Configure the OAuth Consent Screen
1. Go to **APIs & Services → OAuth consent screen**.
2. Choose **External** (works with personal `@gmail.com` accounts) and click **Create**.
3. Fill in:
   - App name: `Polyglot Live`
   - User support email & Developer contact email: your Gmail address.
4. On the **Scopes** step, add:
   - `https://www.googleapis.com/auth/drive.file`
5. Add your Gmail address under **Test users**.
6. **Important (avoid 7-day sign-in expiry):** Under **Publishing status**, click **Publish App** to switch from *Testing* to **In production**. Because `drive.file` is a non-sensitive scope for personal use, you do **not** need Google verification—just click **Advanced → Go to Polyglot Live (unsafe)** once on your own account during sign-in.

## Step 3: Create OAuth Client IDs
Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:

### A. For iPhone / iPad (iOS)
1. Application type: **iOS**
2. Name: `Polyglot Live iOS`
3. Bundle ID: `com.polyglotlive.ios` *(must match your Xcode Bundle Identifier)*
4. Copy the **Client ID** (`...apps.googleusercontent.com`). *(No Client Secret is needed on iOS.)*
5. In Polyglot Live iOS → **Connection settings → Google Drive Sync**:
   - Paste the iOS **Client ID**.
   - Tap **Sign in with Google** (opens native iOS sign-in sheet via `ASWebAuthenticationSession`).

### B. For Windows Desktop (and macOS Desktop)
1. Application type: **Desktop app**
2. Name: `Polyglot Live Desktop`
3. Copy the **Client ID** (`...apps.googleusercontent.com`) and **Client Secret** (`GOCSPX-...`).
4. In Polyglot Live Desktop → **Connection settings → Google Drive Sync**:
   - Paste **Client ID** and **Client Secret**.
   - Click **Sign in with Google** and approve access.

## Security Notes
- On **iOS**, your Google Drive tokens are stored encrypted in the iOS Keychain (or non-extractable WebCrypto AES-GCM in web mode).
- On **Windows**, your OAuth Client Secret and refresh token are encrypted with Windows DPAPI (`safeStorage`).
- Tapping **Disconnect** removes the stored Google Drive token from that device without deleting your files in Google Drive.
