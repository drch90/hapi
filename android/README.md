# HAPI Android

Native Android client (Kotlin + Jetpack Compose) for the HAPI hub. Fully
independent from the web app; shares the
[client contract](../docs/api/client-contract/index.md) and the web-generated
golden fixtures (`shared/fixtures/`).

End users: install HAPI from [Google Play](https://play.google.com/store/apps/details?id=run.hapi.companion).
This README covers development builds.

- **applicationId**: `run.hapi.companion` · **minSdk** 26 · **target/compileSdk** 36
- **Toolchain**: Gradle 8.14.2 (wrapper) · AGP 8.11.1 · Kotlin 2.1.21 · Compose BOM 2025.05.00 · JDK 17+ (CI uses 21)

## Current capabilities

The app provides sessions/chat, approvals and questions, new sessions,
attachments, files/Git, Scratchlist, standard dictation, usage/storage,
settings and encrypted-relay or direct-FCM notifications. Model and permission
controls follow agent/session capabilities; usage/storage require the owner
namespace. Settings → Usage shows session totals and CLI account quotas reported
by online runners. See the [native app guide](../docs/guide/native-apps.md) for platform
differences, pairing and features currently available through the web.

- **Sessions:** list long-press and chat overflow share Copy session reference,
  Mark unread, project/global pin, archive, rename, reopen/delete and New in same
  directory. Metadata search supports multiple terms and wildcards; filters cover
  machine, active/unread state and local calendar dates. Machine/active preferences
  persist on the device per hub/namespace; read state syncs across clients in that
  hub/namespace. Mark all read includes visible session records outside the current
  filters. Resume/reopen can return another session ID; navigation and drafts
  follow the returned ID. Rename offers AI title generation when the hub
  advertises it; session export supports JSON/Markdown with save/share actions.
- **Session groups:** global pins precede In progress (thinking, background
  work or pending requests), Active, then workspace history. Workspace identity
  includes the machine and the worktree's base path. Project pins stay first
  in their workspace; recency follows the latest user input, with creation time
  as fallback. Other history groups start collapsed. Tap a header to
  expand/collapse it; choices survive chat navigation and refresh. Search
  temporarily expands matching groups without changing those choices. The
  **+** beside a workspace header opens New session with that workspace's
  machine and base directory preselected, including while the group is
  collapsed or search is active. Workspaces with only active/in-progress
  conversations retain their creation header while their rows appear above.
- **Composer:** `@` finds other conversations with content and inserts atomic
  reference chips; drafts/copy/paste serialize full Markdown session links. Chat
  links open native conversations. Optimistic send, queue/steer, attachments,
  slash suggestions and dictation remain available. Type `$` to search the
  current session's skills and insert a skill without sending the draft. The
  clock schedules text
  for 5/30/60/240 minutes later or a local date/time within seven days, using the
  hub's durable queue. Scheduled sends cannot include attachments or steering.
- **Agent status:** above the composer, a Web-style colored dot and label follow
  live session state: offline, permission required, thinking, background-task
  count, then online, in that priority order. Pending requests and running work
  pulse; status and context usage wrap on narrow screens or at large font sizes.
- **Context usage:** beside the agent status, the compact Web-style label opens
  cache/used/remaining token details. It follows the latest parent-thread usage
  (excluding subagents), with warnings at 70%/90%. Reported limits take priority,
  then Pi's provider-qualified live/cached catalog, then Web's conservative
  Claude/Codex/Pi/Cursor budgets. Unknown limits show used tokens only; no usage
  report means no indicator. See the [usage calculation rules](../docs/api/client-contract/messages.md#context-usage).
- **Unknown deliveries:** Cancel dismisses a held unknown send on this device
  when the hub still reports it busy, matching Web. The dismissal survives
  refresh/restart; a later delivery acknowledgement appears in the transcript,
  while an explicit requeue makes the pending row visible again. Confirmed
  remote deletions reconcile by both server and local message identities, and
  stale responses or snapshot writes cannot restore a confirmed deleted pending
  row. Local dismissal applies only to this device and does not confirm that
  delivery stopped. Edit fills the composer only after confirmed cancellation;
  an unknown result preserves the draft. See [pending-message actions](../docs/guide/native-apps.md#android-pending-messages).
- **Conversation navigation:** the outline lists invoked/failed user messages
  from loaded history, supports loading older messages and highlights a selected
  message without following the tail. Supported history boundaries also offer
  Fork and Rewind, and completed question-and-answer turns can be shared as an
  image alongside the existing multi-message image sharing.
- **Workspace:** the home menu browses an online machine's configured workspace
  roots, with breadcrumbs, hidden folders and Create here. New in same directory
  preselects the machine and worktree base path (session path fallback).
- **Session files:** long-press a file/folder in Browse, Changes or Search, or
  tap/hold the path bar, to copy its path or add it to the current message.
  Adding returns to the owning chat, preserves its draft and focuses the
  composer. Browse/Search open the complete file; Markdown defaults to Preview
  with a Source toggle, including modified files and `.markdown`/`.mdown`/`.mkd`
  extensions. Changes entries open their staged/unstaged diff. Files can be
  downloaded through the system save picker; Browse and Search support sorting,
  and file menus can also copy the absolute workspace path.
- **Chat file links:** Explicit Markdown file citations open the native preview. Relative
  paths and absolute paths inside the session's working directory are supported,
  including percent-encoded spaces/Unicode and a path used as the link label.
  Home-relative paths resolve when the home directory can be inferred from the
  session path. Line suffixes are preserved as the viewer's line hint. Absolute
  paths outside the current session workspace remain inert.
- **Session configuration:** Codex collaboration/Fast modes, Copilot agent modes
  and capability-dependent permission/model/effort controls. Dynamic catalogs
  cover Pi (provider-qualified), OpenCode, Cursor, Grok, Copilot and Agy;
  Claude/Gemini have presets. New dynamic controls wait for server confirmation.
  Discovery errors can be retried from the sheet.
- **Antigravity:** creation and session settings group the machine's native
  model variants and offer only their supported reasoning efforts. Model changes
  preserve a compatible effort or clear it in the same request. Request Review,
  Auto, Plan and Always Proceed are available at creation and in chat. Steering
  follows native readiness; slash commands come from the runner. Streamed reply
  snapshots update one response, and native context snapshots replace occupancy,
  including after compaction or clearing.
- **Incoming shares:** Android Share → HAPI accepts single/multiple files,
  captions, text and links. Choose a session on the current or another paired
  hub; stopped sessions require explicit restore before upload. Content is
  added to the existing composer for manual sending. Private, no-backup
  staging survives pairing and process recreation until handoff, with a
  24-hour pending-content lifetime. Once imported, attachments follow the
  ordinary composer lifecycle (they are not persisted as attachment drafts).
- **Dictation:** provider discovery on chat entry picks the first
  `standard`-capable provider. The microphone stays hidden until one is
  available. First use requests `RECORD_AUDIO`; `MediaRecorder` records
  m4a/AAC, multipart transcription inserts text into the draft without sending.
  `DictationController` is tested with recorder/API fakes.
- **Background actions:** FCM permission Allow/Deny and inline Reply enqueue
  WorkManager jobs. Workers resolve paired hubs using stored credentials,
  without requiring a foreground `HubGraph`. Firebase-free builds skip push.

## Building

Native chat scrolling architecture and acceptance checklist:
[Native transcript scrolling](../docs/native-chat-scrolling.md).

The commands below are for CI or a dedicated Android build machine. On the HAPI
service host, do not run Android unit tests, including the SDK-free protocol
suite, or other Gradle compilation/lint, APK assembly or emulator checks. Do not
install or recreate a local Android SDK/JDK/Gradle test environment. Use static
source/diff inspection on that host; see the
[service-host verification policy](../AGENTS.md#verification-and-completion).

Requires an Android SDK for `:app`/`:core:data` (set `ANDROID_HOME` or
`android/local.properties` with `sdk.dir=...`). `:core:protocol` alone needs
only a JDK.

```sh
cd android
./gradlew :app:compileDebugKotlin :app:compileDebugUnitTestKotlin :app:compileDebugAndroidTestKotlin --continue --console=plain
./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest :app:lintDebug --continue --console=plain
./gradlew :app:assembleDebug :app:assembleDebugAndroidTest --console=plain
./gradlew :app:installDebug                  # connected device
./gradlew :app:connectedDebugAndroidTest     # emulator/device instrumentation
```

On a dedicated build machine without an Android SDK, run the protocol suite by
configuring only the needed projects:

```sh
./gradlew --no-configuration-cache --configure-on-demand :core:protocol:test
```

This fork retains only **Android APK**
([`android.yml`](../.github/workflows/android.yml)), using Ubuntu 24.04 and JDK 21.
Pushes to `android-session-parity` build only when Android source/build files
or shared conformance fixtures change. Documentation-only and non-native
pushes do not start Android builds. Workflow/signing-helper configuration
edits run a lightweight scope check and skip Gradle when those inputs are
unchanged. Manual dispatch explicitly requests a rebuild. Superseded runs
are cancelled; there are no PR, scheduled, release, bot or other-platform jobs.

The build job validates the fixed signing key, compiles the app, unit tests
and instrumentation tests, then runs protocol/data/app unit tests and lint.
Only successful preflight proceeds to debug APK assembly. Before upload,
the workflow checks the APK's signature, application ID, version code and
HTTP hub policy in the packaged manifest. Build variants must retain the
main manifest's cleartext allowance without a network-security override.
There is no emulator job or instrumentation APK artifact; successful CI does
not verify device behavior.

On the HAPI service host, perform static source/diff checks and use one remote
preflight for the reviewed change set; do not run Gradle locally. Use the same
remote fallback on other machines without enough disk or a native toolchain.
Collect failures and fix them together before the next run. Avoid dispatching
another build when a push has already triggered one.

To start a build manually, open **Actions → Android APK → Run workflow** in
GitHub and leave the workflow branch as `main`. Manual runs always build the
current `android-session-parity` source, pinning the checkout SHA across jobs.
Keep the workflow on both branches so the default branch exposes the button.

Download `hapi-android-debug-<source-commit-sha>` from a successful run and
extract `app-debug.apk`. The artifact also contains `signing.json` with the
source SHA, package, version code, APK hash and public certificate hash.
Unit/lint results are in `android-unit-lint-reports`; artifacts are kept for
seven days. Historical checks are recorded in the [verification snapshot](#verification).

### Fixed APK signing

Set the repository Actions secret **`HAPI_ANDROID_DEBUG_KEYSTORE_BASE64`** to
the base64 encoding of the fixed PKCS12 debug keystore. It must use the standard
alias `androiddebugkey` and store/key password `android`. Keep the same secret
for subsequent builds. The expected public certificate SHA-256 is committed in
[`android-debug-certificate.sha256`](../.github/android-debug-certificate.sha256);
the private keystore is never committed, cached or uploaded as an artifact.
CI restores the key into the runner's temporary directory and passes its path
as `HAPI_ANDROID_DEBUG_KEYSTORE`; Gradle explicitly uses that PKCS12 file for
debug signing. The lightweight scope job also runs Python signing-helper
checks, which need no Android SDK or Gradle. The build job compiles
`tools/HapiApkVerifier.java` against the SDK's bundled `apksigner.jar` before
APK assembly. It validates the APK signature and certificate through the
Android signing library API, without parsing the CLI's display text.

On the machine holding that key, encode it with `base64 -w0 /path/to/debug.keystore`
and paste the value into **Settings → Secrets and variables → Actions → New
repository secret**. Do not paste it into issues, logs or chat. Missing keys,
invalid aliases and certificate mismatches fail before Gradle starts.

The APK keeps `run.hapi.companion` and uses the existing workflow's increasing
`github.run_number` as `versionCode`. From the first APK built with this fixed
key onward, newer APKs can update it in place and retain app data. Older APKs
signed by an ephemeral CI key may require a one-time reinstall; their signatures
are not recovered. Play-installed builds use a different signing identity.

### Protocol conformance fixtures

`:core:protocol` is the porting target for `web/src/chat/` and is verified
against golden fixtures generated from the web implementation.
The test task already passes the fixtures location as a system property:

```kotlin
// core/protocol/build.gradle.kts
tasks.test {
    systemProperty("hapi.fixtures.dir", rootDir.parentFile.resolve("shared/fixtures").absolutePath)
}
```

Fixture-driven tests read `System.getProperty("hapi.fixtures.dir")` from the
checked-in golden fixture set. CI re-runs this suite whenever `android/**`
or `shared/fixtures/**` change.

Fixtures pin protocol/state semantics, not identical web/native presentation.
When changing fixture inputs or generation, run `bun run gen:fixtures` at the
repo root and include generated changes; never hand-edit fixtures. See the
[fixture guidance](../shared/fixtures/README.md).

## Pairing

HAPI is self-hosted: the app talks to a hub **you** run. Pairing = giving the
app a hub URL plus that hub's access token; the app verifies the hub
(`GET /health`, requiring the supported protocol version exactly), exchanges
the token for a JWT
(`POST /api/auth`), stores the credentials in `EncryptedSharedPreferences`
(keyed per hub — multiple hubs can be paired, one active at a time), and
lands on the session UI. Three entry points:

1. **QR scan** — the hub prints two QR codes when started with `--relay`
   (also under web Settings → Companion pairing). The in-app scanner accepts
   both: the companion deeplink (`hapicompanion://bind?hub=…&code=…`) and the
   web direct-access URL (`…?hub=…&token=…`).
2. **Deep link** — scanning the companion QR with the system camera opens the
   app directly with a confirm screen (`hapicompanion://bind` intent filter).
3. **Manual entry** — hub URL + access token, for hubs started without
   `--relay`.

### Pairing against a development hub

```sh
# Start a hub with the built-in HTTPS relay (prints the access token + QR codes).
hapi hub --relay

# Use the printed https:// URL. For a source-tree `bun run dev` hub, put an
# HTTPS reverse proxy or tunnel in front of localhost:3006 first.
adb shell am start -a android.intent.action.VIEW \
  -d "hapicompanion://bind?hub=https%3A%2F%2Fhub.example.com&code=<accessToken>"  # optional: exercises the deep link
```

This fork accepts both HTTP and HTTPS hub URLs in manual entry, deep links,
QR codes and restored hub state, including LAN addresses. The manifest allows
cleartext traffic for HTTP hubs.
Sign-out (home → Hubs and settings → Sign out) deletes the stored credentials
for that hub and drops it from the roster.

Temporary authentication refresh failures (network/5xx) keep paired
credentials. A rejected access token or a second 401 after a successful
refresh requires re-pairing. See the [auth contract](../docs/api/client-contract/auth.md#silent-re-auth-401-handling).

### Passkeys

After pairing with the access token, **Settings → Passkeys** registers a
passkey for the active hub through Credential Manager
(`androidx.credentials` + `credentials-play-services-auth`). On another
device, **Sign in with a passkey** on the pairing screen takes one system
passkey sheet and no Hub address (see [single-ceremony sign-in](#single-ceremony-passkey-sign-in)):
the hub returns a JWT plus a `passkeySession`, which is stored in
`EncryptedSharedPreferences` instead of an access token and exchanged by the
normal silent re-auth loop (`POST /api/auth {"passkeySession": …}`; a 401
there signs the device out with a "sign in again" notice). App passkeys use
the fixed RP ID `auth.hapi.run`; the app refuses registration options for any
other RP ID, and passkeys created through the web authentication page also sign
in to the app. Registration validates the connected Hub, operation/channel and
user handle before opening Credential Manager. Set the Hub’s `HAPI_PUBLIC_URL`
to its canonical HTTPS origin.
See the [native passkey contract](../docs/api/client-contract/auth.md#passkeys-native).

Ceremonies only work when two things match the APK's **signing
certificate**:

1. `https://auth.hapi.run/.well-known/assetlinks.json`
   (`web/passkey-site/.well-known/assetlinks.json`) lists package
   `run.hapi.companion` with the certificate's SHA-256 fingerprint
   (colon-separated hex). Otherwise Credential Manager rejects the `auth.hapi.run`
   request before the hub is involved.
2. The hub accepts the origin `android:apk-key-hash:<hash>`, where `<hash>` is
   the same SHA-256 digest as **base64url without padding**. Official hashes
   live in `OFFICIAL_ANDROID_PASSKEY_ORIGINS` (`hub/src/web/routes/passkey.ts`);
   other builds need `HAPI_PASSKEY_NATIVE_ORIGINS=android:apk-key-hash:<hash>`
   on the hub.

To compute both values for a keystore (debug: `~/.android/debug.keystore`,
alias `androiddebugkey`, password `android`; `./gradlew :app:signingReport`
prints the same SHA-256):

```sh
keytool -list -v -keystore ~/.android/debug.keystore -alias androiddebugkey \
  -storepass android | grep 'SHA256:'
# SHA256: AB:CD:…  → assetlinks.json sha256_cert_fingerprints
echo 'AB:CD:…' | tr -d ':' | xxd -r -p | base64 | tr '+/' '-_' | tr -d '='
# → android:apk-key-hash:<output>
```

Play-distributed builds are re-signed by **Play App Signing**: use the *app
signing key* certificate SHA-256 from Play Console → Test and release → App
integrity, not the upload key. That fingerprint goes into `assetlinks.json`
and its base64url form into `OFFICIAL_ANDROID_PASSKEY_ORIGINS`. Debug builds
and self-signed release builds each have their own certificate, so a passkey
ceremony from a debug build only works if its fingerprint is also published
in an `assetlinks.json` served from the RP ID — for local testing, that means
a fork with its own shared RP constant, static authentication site, and matching
app build. Only the auth.hapi.run maintainers can change the official file;
per-Hub RP overrides are not supported.

## Background notifications without Firebase

In **Settings → General → Background notifications**, enable reception for the current
hub and grant Android notification permission. A foreground service keeps the
existing global SSE connection eligible for background reconnects, without
Google Play services or a Firebase configuration. HTTP LAN hubs are supported;
the phone must still be able to reach the hub. No hub upgrade is needed.

The persistent notification shows connection status and offers **Open app** and
**Stop receiving**. Task completion, pending approval and input-request alerts
open the originating paired hub/session. They have no inline approval or reply
actions. The open foreground conversation suppresses its own alerts; lock-screen
previews hide content. While local reception is enabled, FCM presentation is
suppressed to avoid duplicate notifications.

The persistent notification also shows the last server-data receipt time,
including SSE heartbeats (normally every 30 seconds). A connected label alone
does not prove that data is still arriving: if the timestamp stops advancing
while the app is backgrounded, check the transport/background execution before
investigating notification presentation.

The enabled preference survives app restarts, but a stopped process is not
restarted by a boot receiver or sticky service. Open the app again to resume.
Battery restrictions, Doze, force-stop and unreachable networks can interrupt
or delay reception. No permanent wake lock is held. API 34+ declares the
`specialUse` foreground-service type for this explicitly enabled ongoing
connection; the time-limited `dataSync` type is not used.

Reconnection reconciles outstanding approvals/questions and retracts resolved
alerts. Completion notifications are recovered only when the existing SSE
replay can supply them; the app does not scan old conversation history.
Deduplication is per hub, bounded to 2,048 identifiers and seven days, and stores
no message bodies. Settings and dedup records are excluded from backup/transfer.

The APK workflow compiles instrumentation sources but does not run a device or emulator.
Physical-device acceptance should include LAN connection, background/lock screen, network loss/recovery,
hub switching, permission denial and reopening the app after stopping it.

## Firebase / push

**Official Firebase builds:** pair an updated hub and allow
notifications. The official Firebase client configuration is bundled in the
app. Hubs without a private `FCM_SERVICE_ACCOUNT_PATH` use the official push
relay automatically; users do not create Firebase projects or configure
service-account keys. Google Play services and FCM connectivity are needed.
The push relay also works with hubs accessed through Tailscale or other HTTPS
setups; it is independent of `hapi hub --relay`.

**Private builds:** create a Firebase project for your application ID,
download `google-services.json` into `android/app/`, and configure the hub's
`FCM_SERVICE_ACCOUNT_PATH` for that same project. Existing configured hubs
keep direct delivery under the default `HAPI_ANDROID_PUSH=auto`. Use
`relay`, `fcm`, or `off` to select explicitly. `HAPI_PUSH_RELAY_URL` overrides
the shared Android/iOS relay URL. One hub cannot mix private-project builds
and official-project builds.

**Builds without Firebase:** the Google services plugin stays conditional.
Without `app/google-services.json`, Firebase does not initialize and FCM
paths no-op; local background notifications above remain available. Ordinary
PR builds require no credentials. Official builds use
a separate mandatory configuration check (below).

**Encrypted relay:** the app registers its FCM token, install ID and random
32-byte `pushKey` with every paired hub. The ID/key are persisted together in
Keystore-encrypted preferences excluded from cloud backup and device
transfer. First upgrade replaces the old DataStore identity through the
hub's token deduplication; later token rotations reuse the ID/key. On start,
pairing, token rotation and worker retries, registrations refresh
automatically. Sign-out unregisters before wiping that hub's credentials.

Relay messages carry only `hapi_v`/`hapi_e`. AES-256-GCM decryption uses the
same golden vector as iOS; notification content is unavailable to the relay
and Google. Failed decrypts are dropped. Direct private FCM retains its
existing unwrapped data payload. Rendering, foreground-chat suppression,
Allow/Deny and Reply workers use the same decoded `PushPayload` in both paths.
`input-request` notifications instead preview the first question, remaining
question count and session name, using the HIGH-importance `input_requests`
channel. They offer no Allow/Deny or message Reply: tap to open the session and
answer in the question form.
The notification contract still does not name the sending hub: action
workers try the active hub first, then other paired hubs on session miss;
tapping opens the session against the active hub.

See [native companion contract](../docs/api/native-companion-contract.md)
for wire details and [relay deployment](../relay/README.md) for maintainer setup.

### Official APK/AAB builds

The [upstream Android Official Build workflow](https://github.com/tiann/hapi/blob/main/.github/workflows/android-release.yml)
is not retained in this fork. The fork's Android APK workflow produces debug
APKs and does not inject Firebase configuration, publish releases or upload to
Google Play. Official APK/AAB builds require a separate dedicated build machine
and the [release signing](#release-signing) configuration below.

`-PhapiOfficialBuild=true -PhapiFirebaseProjectId=<project>` requires a
matching Firebase project/package and release signing configuration.
Missing or mismatched settings fail the build instead of shipping a package
without working push. `hapiVersionCode` overrides `versionCode`; the fork's
APK workflow uses its increasing run number. Without an override, the version
comes from the git commit count (`git rev-list --count HEAD`), so official builds need full
history (the workflow checks out with `fetch-depth: 0`; shallow clones are
rejected) and must come from `main`. Builds without git fall back to `1`.
`hapiVersionName` overrides the default `versionName`. The Firebase service-account private key belongs
only on the relay and must never enter Android build artifacts.

Roll out relay support/credentials first, then the hub, then the app. Verify
real background, lock-screen and cold-process notifications using a hub with
no Firebase settings; test Allow/Deny/Reply and an iOS push before publishing.

## Release signing

Builds do not require signing secrets. `:app:bundleRelease` produces an **unsigned** AAB unless an
upload key is configured via gradle properties (user-global
`~/.gradle/gradle.properties`), environment variables (CI secrets), or
`android/local.properties` (gitignored; same property names — the
conventional machine-local home, loaded explicitly since it is not part
of gradle's own property chain):

| gradle property | env | meaning |
|---|---|---|
| `hapiUploadKeystore` | `HAPI_UPLOAD_KEYSTORE` | keystore path (`~` ok) |
| `hapiUploadKeystorePassword` | `HAPI_UPLOAD_KEYSTORE_PASSWORD` | store password |
| `hapiUploadKeyAlias` | `HAPI_UPLOAD_KEY_ALIAS` | default `upload` |
| `hapiUploadKeyPassword` | `HAPI_UPLOAD_KEY_PASSWORD` | default: store password |

This is an **upload key** for Play App Signing (Google holds the actual
distribution key, so a lost upload key is resettable in Play Console).
Generate one with:

```bash
keytool -genkeypair -v -keystore ~/.hapi/upload.keystore -alias upload \
  -keyalg RSA -keysize 2048 -validity 10950
```

Keystores never live in the repo (`*.keystore` / `*.jks` are gitignored).

## Modules

| Module | Type | Responsibility |
|---|---|---|
| `:core:protocol` | **pure Kotlin/JVM** (no Android) | Hub wire types, chat pipeline, message pagination, versioned patches, agent/mode catalogs, git parsers, pairing links, and golden-fixture conformance tests. |
| `:core:data` | Android library | OkHttp API/SSE transport, per-hub authentication, secure credentials, StateFlow stores and disk snapshots, encrypted push registration/decoding, and background notification actions. |
| `:app` | Android application | Compose screens for pairing, sessions/chat, approvals, new sessions, files, Scratchlist, dictation, usage/storage, and settings; navigation, localization, FCM service, and WorkManager wiring. |

Dependency direction: `:app` → `:core:data` → `:core:protocol`.

## Internationalization

The app ships English (default), Simplified Chinese (`values-zh-rCN`),
Russian (`values-ru`) and Japanese (`values-ja`). App UI strings live in
`app/src/main/res/`; all four `strings.xml` files carry the **same key set** (lint
`MissingTranslation` is the gate).

**Adding a string**

1. Add it to `app/src/main/res/values/strings.xml` with a feature-prefixed
   key matching the existing convention (`chat_`, `sessions_`, `files_`,
   `scratchlist_`, `pairing_`, `settings_`, `new_session_`, `notif_`,
   `tool_` for tool-card titles). Dynamic values use positional format args
   (`%1$s`, `%2$d`); count-dependent copy uses explicit `_one`/`_many` keys
   (the deliberate house style — no `<plurals>`).
2. Add matching translations to `values-zh-rCN/strings.xml` and
   `values-ru/strings.xml` and `values-ja/strings.xml`. **Chinese terminology source of
   truth is the web corpus** `web/src/lib/locales/zh-CN.ts` — reuse its
   product terms (会话 session, 机器 machine, 权限模式 permission mode,
   工作树 worktree, 草稿夹 scratchlist, 语音输入 dictation, 用量 usage,
   智能体/代理 agent). Technical identifiers (model ids, flavor names like
   Claude/Codex, permission-mode catalog labels, CLI flags) stay
   untranslated, matching the web's choices.
3. Reference it: composables via `stringResource(R.string...)`. ViewModels
   stay string-free — transient notices are **semantic sealed types**
   (`ChatNotice`, `ScratchlistNotice`, `PairingError`, `DictationErrorKind`)
   resolved at the UI layer; where a ViewModel genuinely composes display
   text it takes a small Strings seam (`FilesStrings`, `FileViewerStrings`,
   `NewSessionStrings`) whose defaults are the English values (JVM tests
   construct without arguments) and whose production instance is
   resource-resolved in the Navigation holders. Server-provided error text
   passes through verbatim.

**Language switching**

`Settings → App language` offers Follow system (default) / English /
简体中文. The choice persists in `LanguagePrefs` (DataStore) and applies
immediately via `AppCompatDelegate.setApplicationLocales`:

- `MainActivity` extends `AppCompatActivity` (theme parent
  `Theme.AppCompat.DayNight.NoActionBar`) so per-app locales work back to
  API 26; on API 33+ the framework `LocaleManager` takes over (the app also
  declares `android:localeConfig` for the system App-languages screen).
- The manifest opts into appcompat's `autoStoreLocales`
  (`AppLocalesMetadataHolderService` meta-data), which re-applies the stored
  choice synchronously on cold start.
- Surfaces that resolve strings from the **application** context — FCM
  notifications, WorkManager result updates, notification-action receivers —
  wrap their context with `localizedForAppLanguage(AppGraph.appLanguage)`
  (`di/LocaleContexts.kt`), since per-app locales only retarget activity
  contexts below API 33.

Out of scope on purpose: `:core:protocol` presentation strings
(`getEventPresentation`, tool-group activity titles) stay English — the web
does not translate them either, and terminology parity with the web wins.

## Chat file and media cards

Chat media cards use the existing authenticated generated-media endpoint, including
HTTP LAN hubs. Images open a full-screen viewer with pinch zoom, pan, zoom/reset
buttons, and previous/next navigation across images in the loaded conversation.
User image attachments use the same viewer; ordinary attachment chips show filename
and size. SVG and animated image decoders are enabled on the hub image loader.

Audio, video and ordinary files download only after a tap. Transfers stream to a
private temporary file rather than buffering the full response in memory, and can
be cancelled or retried. Audio/video have native playback controls; videos also
support full screen. Playback pauses on background and releases when its card
leaves composition. Unsupported codecs can still be saved and opened in another app.
The Save action uses Android's document picker without broad storage permission.
Temporary files are removed on card disposal; abandoned files expire after 24 hours
and are cleaned when another download starts. No changes to the Hub API are required.

## Tool previews

Ordinary chat tools show a compact status and elapsed time. Start/end timestamps
and total time appear with the expanded content. Tap a tool or tool group to open
a native Navigation Compose page; Back returns one level, Close returns to the chat.
Tool groups and agent processes display their call bodies directly, including
nested calls, in one lazy list. Groups start at their latest tool and never follow
streaming updates automatically. The **Latest tool** toolbar action scrolls
explicitly. Approval controls are available in the conversation and live detail
pages; retained stale snapshots remain read-only.

Plan proposals (`ExitPlanMode` / `exit_plan_mode`) start fully expanded in the
conversation, rendering the complete `input.plan` Markdown before approval
controls. Tapping the header folds the card. Plan documents are prewarmed in the
chat Markdown cache and do not use the ordinary tool-output paging budget; raw
input/result remains under Source.
Shared Codex proposals also show **Implement plan** and **Continue planning**
when the active session's `agentState.codexPlanProposalId` matches the tool-call
id. Implementation uses the dedicated plan endpoint, not permission approval;
continue hides that proposal’s action menu locally and focuses the composer,
preserving its draft and plan mode without sending a message. The plan document
remains readable, and a new proposal gets a fresh menu. The menu stays visible
when the document is folded; pending/error state survives row recycling.
Withdrawn, historical and child proposals remain read-only (an outstanding
operation/error can still be shown).

Details recognize namespaced command/script/patch calls, unwrap common
nested result envelopes, and keep command exit/status metadata visible. File
reads use source-language highlighting; web/agent prose uses Markdown. **Source**
reveals the original input/result, including fields omitted from the preview.
Mixed text/media results stay JSON instead of dropping non-text blocks.

Question details show recorded selections, custom answers and notes with
Markdown questions/options. Codex choice questions with `isOther: true` add
**None of the above** and focus optional notes when selected; empty notes are
valid. Translations never change the submitted `None of the above` wire value.
Pi/MCP forms without `isOther` keep their existing choices. Recorded other
answers and notes are also shown in question details.
`request_user_input` also restores answers from
historical results; live permission answers take precedence. Answered cards
avoid duplicate results, but retain errors and the full input/result/answers
under **Source**. Pending questions are answered in the conversation.

Tool inputs/outputs display one part at a time, up to 20,000 Unicode graphemes
or 400 source lines. Previous/Next replace the mounted part; visited parts do
not accumulate. Large diffs/Markdown use paged source. JSON formatting and
output preparation run off the UI thread. File mutation details also offer
**View current file**, distinct from the recorded tool input/result.

Inspectors share the conversation's pipeline and SSE subscription. Opening one
freezes tail following, cancels hidden history loading and recording, and hides
the keyboard. Returning retains the transcript anchor. Trimmed selections remain
readable as labeled snapshots; an epoch reset closes obsolete inspectors.

## Long messages and reading layout

User prompts remain inline through 8,000 graphemes and 120 source lines. Larger
prompts show a 2,000-grapheme / 24-line preview and **View full message** opens a
reader with one 4,000-grapheme / 80-line part mounted. Pagination preserves
whitespace, CRLF, emoji and combining sequences exactly; character counts refer
to Unicode graphemes, not UTF-16 offsets.

**Copy full content** uses the clipboard up to 64 Ki UTF-16 code units. Larger
content, or a failed clipboard operation, offers UTF-8 file export through
FileProvider and Android's sharesheet; Binder receives a URI, not the text.
Exports older than 24 hours are cleaned on the next export.

Reading metrics match iOS `HapiTypography` (`ui/theme/HapiTypography.kt`):
body/composer/user text 16sp/24sp with zero tracking, strict CJK line breaking
and leading trimmed above the first and below the last line; code/diff/terminal
14sp/20sp in bundled JetBrains Mono NL (SIL OFL, no ligatures); inline code 14sp
on a glyph-hugging chip; captions 12sp/16sp; headings 24/20/18/17sp semibold.
Markdown blocks are 12dp apart, 24dp before a heading and 8dp after one; list
items 8dp. Transcript rows use iOS `TranscriptRowRole` gaps (8dp between tools
or between user prompts, 24dp before and 16dp after a user turn, otherwise
12dp). Content and composer share a centered 720dp reading column with 16dp
minimum side margins. Bubble widths use actual container constraints,
including split-screen; Android font scaling remains enabled.

Math supports `$...$` and `\(...\)` inline formulas, plus double-dollar and
`\[...\]` formulas. Single-dollar pairs must stay on one line with no whitespace
just inside the delimiters and no digit immediately after the closer, keeping
amounts such as `$200/mo and $80` literal. Paragraphs containing inline formulas
use the bundled offline KaTeX renderer and retain emphasis, code styling and
native link actions; ordinary paragraphs keep the Compose text renderer.

Chat surfaces stay neutral gray: the static schemes carry hue-free surface
ladders, and `NeutralChatSurfaces` reapplies them over Material You so the
wallpaper only tints accents inside a conversation (presets and OLED pass
through). Transcript icons are Material Symbols Rounded vector drawables
(`res/drawable/ic_sym_*`, Apache-2.0), never emoji or text glyphs. Inline
actions (approvals, plan actions) share `ChatActionButton`: 48dp minimum,
10dp corners, one filled primary per row.

### Visual specimens

`app/src/test/.../specimens/` renders deterministic, non-networked specimens
(Markdown, reasoning, tool cards, approvals, composer states) under Robolectric
native graphics in light/dark/OLED. Ordinary unit-test runs only compose them;
capture images with:

```sh
./gradlew :app:recordRoborazziDebug --tests 'app.hapi.companion.specimens.*'
# → app/build/outputs/roborazzi/specimens/*.png
```

They are review aids for visual changes, not committed goldens or store
screenshots. Roborazzi is pinned to 1.60.0: later releases ship Kotlin 2.3
metadata this Kotlin 2.1 build cannot read.

## Connection status and home filters

The chat subtitle reserves its height. **Reconnecting · Tap to retry** appears
after four continuous foreground seconds of outage; retry/backoff transitions
do not restart that grace period. Transport state is separate from message
events. Default-network/interface/route changes wake reconnect immediately,
preserving replay cursors; background retries defer until foreground. A local
hub route does not need Android's internet-validation capability.

Home centers the Sessions title between a **Hubs and settings** icon and a
**Search** and **Sort & filter** icons, keeping the new-session FAB. The hub menu is the only entry
for switching/adding hubs, the workspace browser, app settings and sign-out; the active hub is checked.
The icon carries a dot for any applied filter or a non-default order and opens
one Material 3 sheet: under **Filter**, single "label · value" rows for **Machines** (two or
more machines; a menu with per-machine session counts), **Activity dates**
(opens the range picker) and **Show** all / active only / archived only, plus an
**Unread only** switch; under **Sort**, **Sort by** last message (default) or
date created and an **Active first** switch (on by default: connected sessions
lead the pinned and recent sections, below manual pins), both persisted
app-wide in `hapi_prefs`. Home keeps global pins, in-progress and active sessions
above workspace history, grouped by project folder and machine. Worktrees share
their repository folder; project pins stay inside it. History starts folded
unless it has a project pin, and manual expansion choices survive restoration.
Search temporarily expands the groups and orders matches by relevance. Turn off
**Group by project folder** for a flat pinned/recent list. The layout preference
persists across launches. **Reset** and **Done** sit in the sheet header. Status and unread
filters keep the open session listed; search ranks by relevance with the base
order as tie-break, as on web. Machine choices come from all sessions, including historical
machines; names/IDs determine ordering, never counts. Duplicate names include
IDs; unnamed and unknown machines are labeled. **Reset** clears the filters (not
the order); machine and active-only selections persist per hub/namespace; search, archived-only,
unread-only and dates stay within the current home state. Invalid machine selections clear automatically.
The share picker reuses the list model with the base order.

A session with an unresolved model error shows it in the list and as a banner
in chat. **Dismiss** acknowledges it; on an active, idle Cursor session **Bridge
& retry** resends the last message for an eligible error.

Each row's agent icon carries the web presence badge (one mark per state):
solid green pulsing while working, solid blue pulsing when only background
tasks run, a green ring when connected and waiting, and a power mark when
stopped or archived. A running [attached job](../docs/guide/session-jobs.md)
counts as working even when the agent is idle or disconnected, keeps the session
under **Active only** unless the session is archived, and adds a line under the meta line:
`label · remaining or percent · elapsed` with a thin bar (determinate only for
an honest fraction), amber with `no heartbeat` after 15 minutes. Job patches are
versioned like web's: a lagged heartbeat cannot resurrect a cleared job.
The home holder follows the active connection instance, releasing the previous
store when switching hubs. Android retains global pins, in-progress and active
sections above collapsible workspace history. Project pins stay first within their
workspace; disabling Active first keeps active rows in their workspaces. Search
expands matching groups without overwriting collapse preferences.

Pairing and Settings both link to the [privacy policy](https://hapi.run/docs/privacy).
These controls and notices ship in English, Simplified Chinese, Russian and Japanese.

## Verification

### CI snapshot (2026-10-10)

Verified commit: [`bc6353df`](https://github.com/drch90/hapi/commit/bc6353df75be480395d8421e020e580d5fefec76),
including session groups, file/folder path actions, return-to-composer handling
and Markdown preview/source selection.
[Android run](https://github.com/drch90/hapi/actions/runs/38047835348):

| Check | Result |
|---|---|
| Protocol/data/app unit tests | 831 passed: protocol 283, data 264, app 284. |
| Debug APK, instrumentation APK and lint | Passed; [debug APK artifact](https://github.com/drch90/hapi/actions/runs/38047835348/artifacts/11668606242) uploaded for the commit above. |
| API 29 / Android 10 | General suite: 51 passed, 1 skipped. Background-notification phase: 1 passed. |
| API 33 / Android 13 | General suite: 50 passed, 1 failed, 1 skipped. Background phase did not run after the failure. |
| API 36 / Android 16 | General suite: 50 passed, 1 failed, 1 skipped. Background phase did not run after the failure. |

All four new instrumentation tests passed on all three API levels: workspace
group ordering/collapse, file/folder long-press paths, Changes/Search path
actions, and modified Markdown preview/source switching at 320dp width.
Unit coverage also passed for preserving/restoring composer drafts, deferring
the focus request until chat return, worktree/machine grouping, collapse
preferences during refresh/search, and the additional Markdown extensions.

Both failures were in the existing
`LocalNotificationsTest.settingsStartAndStopForegroundReceptionWithoutFirebase`:
API 33 timed out waiting for missing-credentials reception to reach
`PairingRequired` (`enabled=true, status=Stopped`); API 36 timed out waiting for
the foreground-service notification to disappear after stopping reception
(`enabled=false, status=Stopped`). The notification test and reception code
were unchanged by these feature commits, and the missing-credentials timeout
also occurred in the preceding snapshot. This run was **not all green**.
The skipped test on each API level was the opt-in frame profiler.

### CI snapshot (2026-10-08)

Verified code commit: [`4e2422cd`](https://github.com/drch90/hapi/commit/4e2422cdd72f8c1c78dd38450a6a0979e9e4be89),
including context usage and unknown-delivery dismissal/deletion reconciliation.
[Android run](https://github.com/drch90/hapi/actions/runs/37730858444):

| Check | Result |
|---|---|
| Protocol/data/app unit tests | 820 passed: protocol 283, data 264, app 273. |
| Debug APK, instrumentation APK and lint | Passed; debug APK uploaded for the commit above. |
| API 29 / Android 10 | General and background-notification instrumentation passed. |
| API 33 / Android 13 | General and background-notification instrumentation passed. |
| API 36 / Android 16 | General suite: 46 passed, 1 failed, 1 skipped. Background phase did not run after the failure. |

The API 36 failure was
`LocalNotificationsTest.settingsStartAndStopForegroundReceptionWithoutFirebase`:
waiting for missing-credentials reception to reach `PairingRequired` timed out
with `enabled=true, status=Stopped`. This run was **not all green**. The skipped
test was the opt-in frame profiler. The separate
[Test workflow](https://github.com/drch90/hapi/actions/runs/37730858429) passed all
three jobs (test, integration and Windows Codex MCP).

New regression coverage checks dismissal persistence, remote cancellation by
both message identities, stale REST/SSE responses, serialized snapshot writes,
requeue/delivery acknowledgements and preserving drafts during unknown edits.
Context-usage coverage includes parent/child usage selection, reported/catalog
limits, fallback budgets, English/Chinese and large font scaling.

### Earlier manual and emulator checks (2026-09-12)

These observations apply to the earlier builds tested on that date.

Protocol/data/app JVM suites: 722 tests passed. Debug APK, instrumentation APK
and lint passed. Pixel 6 (Android 17/API 37): installed and visually checked the
home toolbar, hub/settings menu, applying/clearing filters, English/Chinese
switching and code-copy feedback. Code headers keep an 18dp action icon inside
a 48dp touch target, at the trailing edge even with short language labels.

API 36 ARM64 emulator (macOS Hypervisor.Framework): 8 targeted instrumentation
tests passed, including 5 new toolbar/code-layout regressions (320dp width,
English/Chinese, 2× font scaling), exact clipboard/file export and question
details. The full 30-test run was **not all green**: 3 transcript group-anchor
checks and the tool-browser initial-position check also fail with the pre-fix
APK. One question-details timeout passed on targeted rerun; the opt-in frame
probe was skipped. API 37 instrumentation is blocked by the current Espresso
dependency calling the removed `InputManager.getInstance()` method.

Earlier API 29 checks passed 19 chat/reader regressions. No 60/120 Hz device
frame-time, memory, or predictive-back measurements are claimed by these checks.

Unread state uses the hub’s [revision read-state contract](../docs/api/client-contract/read-state.md).
List selection and metadata updates never acknowledge reading. The resumed chat
acknowledges only its rendered tail, with a durable outbox scoped by hub and namespace.

### Single-ceremony Passkey sign-in

Sign-in runs exactly one Credential Manager ceremony. The app builds its own
challenge, base64url (no padding) of the UTF-8 JSON
`{"v":2,"operation":"login","channel":"native","iat":<epoch ms>,"nonce":<43-char base64url of 32 random bytes>}`,
and requests `{challenge, rpId: "auth.hapi.run", userVerification: "required", timeout: 120000}`
with no `allowCredentials` or extensions (`NativePasskeys.nativeLoginOptions`).
`NativePasskeys.loginHub` reads the Hub from the selected credential's v2 user
handle; the app then probes `GET /health` there and posts the assertion to
`POST /api/passkey/login/verify`. The Hub accepts a native challenge only
within [now − 5 min, now + 1 min] and only once; there is no login options
endpoint. The user handle only locates the Hub; the Hub's signature check is
the authentication.

**Enter Hub address manually** passes an expected Hub: the app probes it before
opening the sheet, and the credential must belong to it (equal origin, or the
SHA-256 origin hash for long addresses). A passkey for another Hub fails before
its assertion is posted anywhere. The handle fits 46 ASCII authority bytes; longer
addresses produce an opaque handle, so sign-in without an address reports
"Hub address required" and opens manual entry (a second ceremony in that rare
case). Credentials registered before v2 handles need re-registration. No
central server is involved; the credential must be available through the
local/synced provider.
