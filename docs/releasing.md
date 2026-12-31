# Releasing

Pushing a `v*` tag runs `.github/workflows/release.yml`. It builds the Mac installer, sends the iPhone and iPad app to TestFlight, and then publishes a GitHub release. The release appears only when both apps are through, so a failed upload never leaves half a release behind.

[Pantry](https://github.com/pantry-pm/pantry) does the signing, the TestFlight upload, and the release. The notes come from the commit messages since the previous tag, and "What to Test" lists the features and fixes among the commits scoped `mobile` or `companion`.

## Before the first TestFlight build

In [App Store Connect](https://appstoreconnect.apple.com), create an app for the bundle ID `com.stacksjs.harness`. `pantry app-store:provision --platform ios --bundle-id com.stacksjs.harness` reports which of the bundle ID, certificate and profile are missing, and makes them when you add `--apply`.

The keys live encrypted in `.env.production`, which is committed. Add each one with `./buddy env:set NAME --stdin --file .env.production`, which reads the value from standard input so it never lands in your shell history:

| Name | What it is |
|---|---|
| `APPLE_IOS_CERTIFICATE_BASE64` | An Apple Distribution certificate with its private key (`.p12`), as base64 |
| `APPLE_IOS_CERTIFICATE_PASSWORD` | The password of that `.p12` file |
| `APPLE_IOS_PROVISIONING_PROFILE_BASE64` | An App Store profile for `com.stacksjs.harness` made with that certificate, as base64 |
| `APP_STORE_CONNECT_API_KEY_ID` | The ID of an App Store Connect API key with the App Manager role |
| `APP_STORE_CONNECT_ISSUER_ID` | The issuer ID above the list of keys in App Store Connect |
| `APP_STORE_CONNECT_PRIVATE_KEY` | The contents of that key's `.p8` file |

`DOTENV_PRIVATE_KEY_PRODUCTION` in `.env.keys` opens that file. Git ignores `.env.keys`, so keep a copy somewhere safe, and give GitHub the same value once:

```bash
grep '^DOTENV_PRIVATE_KEY_PRODUCTION=' .env.keys | cut -d= -f2- | tr -d '"' | gh secret set DOTENV_PRIVATE_KEY_PRODUCTION -R stacksjs/harness
```

The repository variable `TESTFLIGHT_INTERNAL_TESTERS` is optional: email addresses, separated by commas, to add to the Internal Testers group.

`scripts/release-keys.ts` reads the keys at the start of the TestFlight job. It names whatever is missing and stops before anything is built. A deploy never writes these keys to a server (`deployOnlyEnv` in `config/cloud.ts`).

## Each release

1. Set `version` in `package.json` and commit it as `chore: release v<version>`.
2. Tag that commit `v<version>` and push the commit and the tag. The workflow refuses a tag that does not match `package.json`.

The build number is the workflow's run number. If a job fails, rerun it from GitHub: the number stays the same, and a build Apple already has is not uploaded twice.

Without a Developer ID certificate the Mac app is not notarized, and a Mac asks before opening it the first time. `scripts/package-macos.ts` names the variables that change that.
