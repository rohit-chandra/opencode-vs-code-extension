# Changelog

OpenHub Voice versions are released on their own, as `voice-vX.Y.Z`. OpenHub's own changes are in the [main changelog](https://github.com/rohit-chandra/openhub/blob/main/CHANGELOG.md).

## v0.1.1 - 2026-12-19

### Fixed
- OpenHub 0.31.0 kept asking to install OpenHub Voice after it was installed. 0.1.0 started only when OpenHub called one of its commands, and OpenHub looked for those commands before calling them, which VS Code lists only once the add-on has started.

### Changed
- Starts with VS Code (and right after an install, without a reload) and tells OpenHub it is there. Starting only registers its commands: the microphone, the speech engine and the network are still used only when you dictate or download a model.

## v0.1.0 - 2026-12-18

### Added
- First version: microphone capture and on-device speech-to-text for OpenHub's dictation, installed only when you choose it in OpenHub.
- Three downloadable models, each checked by size and SHA-256: Nemotron Speech Streaming (English, default), Nemotron 3.5 ASR Streaming (about 80 languages) and Moonshine Tiny (light English fallback). Downloads resume after a break and can be cancelled.
- Dictation with your own key: one request per stretch of speech to the OpenAI-compatible endpoint you set in OpenHub.
- Optional hotwords (project and branch names), automatic switch to the light model when the computer is too slow, and stops by itself after 60 seconds without words or 10 minutes in total.
- One package per platform: Windows x64 and Arm64, macOS Intel and Apple silicon, Linux x64 and Arm64.
- Command **OpenHub Voice: Remove all speech models**.

### Not tested yet
- Recording from a real microphone, on any system; anything on Windows or macOS. Recognition, downloads and BYOK were tested on Linux x64 with sound files in place of a microphone.
