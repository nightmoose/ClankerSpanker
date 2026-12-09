# ClankerSpanker: TestFlight readiness (iPhone app)

Checked against this repo at `origin/main` `38d4024` (Dec 4, 2026) and the App Store Connect API (read only) on Dec 9, 2026.
Scope: the iPhone/iPad target `ClankerSpanker` (bundle `com.nightmoose.clankerspanker`), for **internal TestFlight** first.
Nothing in this list has been uploaded, and no App Store Connect record or bundle ID was created.

| # | Item | Status | What was checked | What's left |
|---|------|--------|------------------|-------------|
| 1 | Signing | Needs setup | `ios/ClankerSpanker/Config/Signing.xcconfig` sets `DEVELOPMENT_TEAM =` (empty) and includes an optional, git-ignored `Config/Local.xcconfig`. `CODE_SIGN_STYLE: Automatic` in `project.yml`. Release entitlements use `aps-environment: production` (push). | On the Mac mini, put the NightMoose team ID in `ios/ClankerSpanker/Config/Local.xcconfig` (never commit it). The push capability on the App ID must be enabled for a distribution profile. No archive has been made yet. |
| 2 | Bundle ID | Registered | App Store Connect API: `com.nightmoose.clankerspanker` exists as a registered bundle ID (universal). | Nothing to register. |
| 3 | App Store Connect app record | **Missing; needs Alex's go** | App Store Connect API: none of the 9 app records uses a `clankerspanker` bundle ID. | Creating the app record needs Alex's explicit approval. |
| 4 | Icon | OK | `Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png` is 1024x1024, RGB, with no alpha channel. | Only a visual check of how it looks at small sizes. |
| 5 | Privacy manifest | **Missing** | No `PrivacyInfo.xcprivacy` anywhere in the repo. The iOS sources use `UserDefaults` (for example `Models/HostEndpoint.swift`, `ViewModels/AppState.swift`), which is a required-reason API. | Add `PrivacyInfo.xcprivacy` to the phone target: `NSPrivacyAccessedAPICategoryUserDefaults` with reason `CA92.1`, `NSPrivacyTracking` false, and collected-data types that match the privacy answers (see item 7). |
| 6 | Export compliance | **Missing** | `Info.plist` has no `ITSAppUsesNonExemptEncryption`. The app talks to the user's own host over the LAN/Tailscale, and the iOS sources have no CryptoKit/CommonCrypto use (push goes through Apple's APNs). | Add `ITSAppUsesNonExemptEncryption = false` to the phone `Info.plist` if Alex agrees that only exempt (OS-provided) encryption is used. Without it, every TestFlight build asks the export question by hand. |
| 7 | Privacy policy URL | **Missing** | `https://clankerspanker.tech/privacy/` returns 404. The repo has no privacy page (`site/` holds only docs and download pages). | Write and publish a privacy policy page (for example on clankerspanker.tech), then put its URL in App Store Connect. Internal TestFlight does not strictly need it, but external TestFlight and the App Store do. |
| 8 | Tests | Partial | 6 Swift test files, 42 `func test` methods, in `ios/ClankerSpanker/Tests/`, all in the `ClankerSpankerMacTests` target, which is hosted by the **Mac** app. There is no iPhone UI test target. CI (`.github/workflows/ci.yml`) runs the host typecheck/build, desktop smoke and house style, not the Swift tests. | Run the Mac-hosted Swift tests on the Mac mini. Build the phone scheme `ClankerSpankerPhone` for the simulator and walk through it end to end (onboarding, connect to host, sessions, bots list, camera/photo attach) with screenshots before any upload. |
| 9 | Secrets / config | Review | Team ID is not committed (good). The host's APNs `.p8` lives outside git (`docs/APNS.md`). A full-history gitleaks scan (139 commits) found 8 hits: 3 are PEM header strings in the `apns.test.ts` test, 1 is in vendored `xterm.min.js`, 1 is in a deleted test file, and 3 are public OAuth client IDs/secrets that ship inside the Gemini CLI/`agy` and Claude Code themselves (`host/src/bot/gemini-cli-auth.ts`, `host/src/usage.ts`). The repo is **public**. | No iOS-app secrets found. Alex may want to decide whether the copied CLI OAuth client values in the public host code are acceptable. They are not part of the iOS app. |
| 10 | Version / build | OK | `MARKETING_VERSION 0.6.10`, `CURRENT_PROJECT_VERSION 28` in `project.yml`. | Pick the next build number at upload time. |
| 11 | Transport (ATS) | Review | The phone `Info.plist` sets `NSAllowsArbitraryLoads: true` on purpose, so cleartext HTTP to a Tailscale `100.x` host works (see the comment in the plist). | TestFlight allows this, but App Review may ask why. Keep the comment as the justification, ready for review notes. |

## Suggested order for internal TestFlight (each step that touches Apple accounts needs Alex's go)
1. Add the privacy manifest and the export-compliance key (repo change, draft PR).
2. Signing: local team ID on the Mac mini, archive the phone scheme.
3. Create the App Store Connect app record (Alex's go).
4. Upload to internal TestFlight (Alex's go), then test end to end on a real iPhone.
5. Privacy policy page before any external testing.
