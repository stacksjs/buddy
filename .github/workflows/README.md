# GitHub Actions

This folder contains the following GitHub Actions:

- [CI][CI] - lints, type-checks the app, packages, tests, and scripts, runs every test suite, and sets up a new checkout from an empty database
- [Browser parity][Browser] - drives the real page in Chromium and WebKit, in light and dark mode
- [Conformance][Conformance] - each night, runs a real turn through the latest agent CLI
- [Mobile development builds][Mobile] compiles both development apps and checks that the Android APK opens a fixture workspace in an emulator.
- [Release][Release] - on a `v*` tag, generates the changelog and creates the GitHub release
- [Labeler][Labeler] - labels pull requests from `.github/labeler.yml`

[CI]: ./ci.yml
[Browser]: ./browser-parity.yml
[Conformance]: ./conformance.yml
[Mobile]: ./mobile-build.yml
[Release]: ./release.yml
[Labeler]: ./labeler.yml
